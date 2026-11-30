import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, expect, it, vi } from "vitest";
import { backfillGalleryThumbnails } from "../scripts/backfill-gallery-thumbnails.js";
import { createServer } from "../src/createServer.js";
import type { AppDatabase } from "../src/db/database.js";
import * as repo from "../src/db/repository.js";
import { storeAssetThumbnail } from "../src/routes/assetDelivery.js";
import type { AssetStorage } from "../src/services/assetStorage.js";
import { createSession } from "../src/services/authService.js";

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function setup() {
  const dataDir = await mkdtemp(path.join(tmpdir(), "gallery-edge-thumbs-"));
  dirs.push(dataDir);
  const app = await createServer({
    dataDir,
    bootstrapEmail: "admin",
    bootstrapPassword: "test-password",
    webOrigin: "http://localhost",
    sessionSecret: "test"
  });
  const { paintopiaDb: db, paintopiaStorage: storage } = app as unknown as {
    paintopiaDb: AppDatabase;
    paintopiaStorage: AssetStorage;
  };
  const admin = (await db.query<{ id: string }>("SELECT id FROM users WHERE email='admin'"))[0]!;
  const headers = { cookie: `paintopia_session=${await createSession(db, admin.id)}` };
  const image = await sharp({ create: { width: 1200, height: 800, channels: 3, background: "teal" } }).png().toBuffer();
  return { app, db, storage, admin, headers, image };
}

function edgeKey(url: string | null | undefined) {
  return url ? new URL(url, "https://paintopia.test").searchParams.get("key") : null;
}

it("pre-generates 640 and 320 thumbnails on submit, signs ready Feed URLs, skips head when ready, and does not block submit on thumbnail failure", async () => {
  vi.stubEnv("PAINTOPIA_MEDIA_EDGE_URL", "https://media.example.test");
  vi.stubEnv("PAINTOPIA_MEDIA_SIGNING_KEY", "fixture-signing-key");
  const { app, db, storage, admin, headers, image } = await setup();
  try {
    await storage.put("permanent/a1.png", image, "image/png");
    await repo.insertAsset(db, {
      id: "a1", userId: admin.id, jobId: null, originalPath: "permanent/a1.png", thumbPath: null,
      storageBackend: "local", mimeType: "image/png", sizeBytes: image.length, status: "ready",
      expiresAt: null, prompt: "ready gallery", paramsJson: "{}", createdAt: new Date()
    });

    const submit = await app.inject({ method: "POST", url: "/api/assets/a1/gallery", headers });
    expect(submit.statusCode).toBe(201);
    const created = submit.json();
    expect(created.thumbnailEdgeUrl).toMatch(/^\/edge\?/);
    expect(edgeKey(created.thumbnailEdgeUrl)).toBe(`thumbnails/gallery-${created.id}-clean.webp`);
    expect(created.thumbnailEdgeExpiresAt).toBeGreaterThan(Date.now() + 100_000);
    expect(await storage.head(`thumbnails/gallery-${created.id}-clean.webp`)).toBeDefined();
    expect(await storage.head(`thumbnails/gallery-${created.id}-clean-320.webp`)).toBeDefined();
    expect((await repo.findGallery(db, created.id))?.thumbReadyAt).toBeInstanceOf(Date);

    // Pre-generation failure must not block submission.
    await storage.put("permanent/a2.png", image, "image/png");
    await repo.insertAsset(db, {
      id: "a2", userId: admin.id, jobId: null, originalPath: "permanent/a2.png", thumbPath: null,
      storageBackend: "local", mimeType: "image/png", sizeBytes: image.length, status: "ready",
      expiresAt: null, prompt: "unready gallery", paramsJson: "{}", createdAt: new Date()
    });
    const originalPut = storage.put.bind(storage);
    const putSpy = vi.spyOn(storage, "put").mockImplementation(async (key, bytes, contentType) => {
      if (key.startsWith("thumbnails/gallery-")) throw new Error("R2 thumbnail write failed");
      return originalPut(key, bytes, contentType);
    });
    const submitFailedThumb = await app.inject({ method: "POST", url: "/api/assets/a2/gallery", headers });
    putSpy.mockRestore();
    expect(submitFailedThumb.statusCode).toBe(201);
    const unready = submitFailedThumb.json();
    expect(unready.thumbnailEdgeUrl).toBeNull();
    expect((await repo.findGallery(db, unready.id))?.thumbReadyAt).toBeNull();

    // Feed and /api/gallery return signed edge URL for ready item and null for unready item.
    for (const url of ["/api/media-feed/gallery", "/api/gallery"]) {
      const res = await app.inject({ url, headers });
      expect(res.statusCode).toBe(200);
      const items: Array<{ id: string; thumbnailEdgeUrl: string | null; thumbnailEdgeExpiresAt: number }> =
        url.includes("media-feed") ? res.json().items : res.json();
      const readyRow = items.find(item => item.id === created.id)!;
      const unreadyRow = items.find(item => item.id === unready.id)!;
      expect(edgeKey(readyRow.thumbnailEdgeUrl)).toBe(`thumbnails/gallery-${created.id}-clean.webp`);
      expect(readyRow.thumbnailEdgeExpiresAt).toBeGreaterThan(Date.now() + 100_000);
      expect(unreadyRow.thumbnailEdgeUrl).toBeNull();
    }

    // Ready gallery item serves both 640 and 320 without calling storage.head.
    const headSpy = vi.spyOn(storage, "head");
    expect((await app.inject({ url: `/api/gallery/${created.id}/thumbnail`, headers })).statusCode).toBe(200);
    expect((await app.inject({ url: `/api/gallery/${created.id}/thumbnail?size=320`, headers })).statusCode).toBe(200);
    expect(headSpy).not.toHaveBeenCalled();

    // Withdrawing cleans up both 640 and 320 thumbnails.
    expect((await app.inject({ method: "DELETE", url: "/api/assets/a1/gallery", headers })).statusCode).toBe(200);
    expect(await storage.head(`thumbnails/gallery-${created.id}-clean.webp`)).toBeUndefined();
    expect(await storage.head(`thumbnails/gallery-${created.id}-clean-320.webp`)).toBeUndefined();
  } finally {
    await app.close();
  }
});

it("lazily generates and marks unready gallery thumbnails, then skips head on repeat requests", async () => {
  vi.stubEnv("PAINTOPIA_MEDIA_EDGE_URL", "https://media.example.test");
  vi.stubEnv("PAINTOPIA_MEDIA_SIGNING_KEY", "fixture-signing-key");
  const { app, db, storage, admin, headers, image } = await setup();
  try {
    await storage.put("gallery/lazy-clean.png", image, "image/png");
    await repo.insertAsset(db, {
      id: "src", userId: admin.id, jobId: null, originalPath: "permanent/src.png", thumbPath: null,
      storageBackend: "local", mimeType: "image/png", sizeBytes: image.length, status: "ready",
      expiresAt: null, prompt: "lazy", paramsJson: "{}", createdAt: new Date()
    });
    await db.execute(
      "INSERT INTO gallery_items(id,asset_id,user_id,title,prompt,status,object_key,created_at) VALUES ('lazy','src',?,'lazy','lazy','approved','gallery/lazy-clean.png',1)",
      [admin.id]
    );

    const beforeFeed = await app.inject({ url: "/api/media-feed/gallery", headers });
    expect(beforeFeed.json().items[0].thumbnailEdgeUrl).toBeNull();

    const first = await app.inject({ url: "/api/gallery/lazy/thumbnail", headers });
    expect(first.statusCode).toBe(200);
    expect((await repo.findGallery(db, "lazy"))?.thumbReadyAt).toBeInstanceOf(Date);
    expect(await storage.head("thumbnails/gallery-lazy-clean.webp")).toBeDefined();
    expect(await storage.head("thumbnails/gallery-lazy-clean-320.webp")).toBeDefined();

    const afterFeed = await app.inject({ url: "/api/media-feed/gallery", headers });
    expect(edgeKey(afterFeed.json().items[0].thumbnailEdgeUrl)).toBe("thumbnails/gallery-lazy-clean.webp");

    const headSpy = vi.spyOn(storage, "head");
    const putSpy = vi.spyOn(storage, "put");
    expect((await app.inject({ url: "/api/gallery/lazy/thumbnail", headers })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/gallery/lazy/thumbnail?size=320", headers })).statusCode).toBe(200);
    expect(headSpy).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it("pre-generates missing thumbnails on approval without blocking when thumbnail write fails, and queues thumbnails on reject", async () => {
  vi.stubEnv("PAINTOPIA_MEDIA_EDGE_URL", "https://media.example.test");
  vi.stubEnv("PAINTOPIA_MEDIA_SIGNING_KEY", "fixture-signing-key");
  const { app, db, storage, admin, headers, image } = await setup();
  try {
    for (const id of ["g1", "g2", "g3"]) {
      await storage.put(`permanent/${id}.png`, image, "image/png");
      await storage.put(`pending/${admin.id}/${id}-clean.png`, image, "image/png");
      await repo.insertAsset(db, {
        id, userId: admin.id, jobId: null, originalPath: `permanent/${id}.png`, thumbPath: null,
        storageBackend: "local", mimeType: "image/png", sizeBytes: image.length, status: "ready",
        expiresAt: null, prompt: id, paramsJson: "{}", createdAt: new Date()
      });
      await db.execute(
        "INSERT INTO gallery_items(id,asset_id,user_id,title,prompt,status,object_key,created_at) VALUES (?,?,?, ?,?,'pending',?,1)",
        [id, id, admin.id, id, id, `pending/${admin.id}/${id}-clean.png`]
      );
    }

    const approved = await app.inject({
      method: "PATCH", url: "/api/admin/gallery-review/g1", headers,
      payload: { decision: "approve", tagIds: ["illustration"] }
    });
    expect(approved.statusCode).toBe(200);
    expect(edgeKey(approved.json().thumbnailEdgeUrl)).toBe("thumbnails/gallery-g1-clean.webp");
    expect(await storage.head("thumbnails/gallery-g1-clean.webp")).toBeDefined();
    expect(await storage.head("thumbnails/gallery-g1-clean-320.webp")).toBeDefined();

    // Approval must still succeed if thumbnail pre-generation throws.
    const originalPut = storage.put.bind(storage);
    const putSpy = vi.spyOn(storage, "put").mockImplementation(async (key, bytes, contentType) => {
      if (key.startsWith("thumbnails/gallery-g2-")) throw new Error("transient failure");
      return originalPut(key, bytes, contentType);
    });
    const approvedWithoutThumb = await app.inject({
      method: "PATCH", url: "/api/admin/gallery-review/g2", headers,
      payload: { decision: "approve", tagIds: ["illustration"] }
    });
    putSpy.mockRestore();
    expect(approvedWithoutThumb.statusCode).toBe(200);
    expect(approvedWithoutThumb.json().status).toBe("approved");
    expect(approvedWithoutThumb.json().thumbnailEdgeUrl).toBeNull();
    expect((await repo.findGallery(db, "g2"))?.thumbReadyAt).toBeNull();

    // Rejection clears thumb_ready_at and queues 640 & 320 thumbnail cleanup tasks.
    await db.execute("UPDATE gallery_items SET thumb_ready_at = ? WHERE id = 'g3'", [Date.now()]);
    const rejected = await app.inject({
      method: "PATCH", url: "/api/admin/gallery-review/g3", headers,
      payload: { decision: "reject", reason: "test" }
    });
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json().thumbnailEdgeUrl).toBeNull();
    expect((await repo.findGallery(db, "g3"))?.thumbReadyAt).toBeNull();
    const queued = await db.query<{ object_key: string }>(
      "SELECT object_key FROM asset_cleanup_tasks WHERE gallery_id = 'g3'"
    );
    expect(queued.map(row => row.object_key)).toEqual(expect.arrayContaining([
      "thumbnails/gallery-g3-clean.webp",
      "thumbnails/gallery-g3-clean-320.webp"
    ]));
  } finally {
    await app.close();
  }
});

it("eliminates storage.head for asset 320 thumbnails once marked ready and lazily marks legacy assets", async () => {
  const { app, db, storage, admin, headers, image } = await setup();
  try {
    // 1. Asset created via storeAssetThumbnail has thumbSmallReadyAt set immediately -> zero head calls.
    await storage.put("permanent/fresh.png", image, "image/png");
    const freshAsset: repo.AssetRecord = {
      id: "fresh", userId: admin.id, jobId: null, originalPath: "permanent/fresh.png", thumbPath: null,
      storageBackend: "local", mimeType: "image/png", sizeBytes: image.length, status: "ready",
      expiresAt: null, prompt: "fresh", paramsJson: "{}", createdAt: new Date()
    };
    await repo.insertAsset(db, freshAsset);
    await storeAssetThumbnail(db, storage, freshAsset, image);
    expect((await repo.findAsset(db, "fresh"))?.thumbSmallReadyAt).toBeInstanceOf(Date);

    const headSpy = vi.spyOn(storage, "head");
    const freshRes = await app.inject({ url: "/api/assets/fresh/thumbnail?size=320", headers });
    expect(freshRes.statusCode).toBe(200);
    expect(headSpy).not.toHaveBeenCalled();

    // 2. Legacy asset with thumbPath but thumbSmallReadyAt = NULL: first call heads + generates + marks; second skips head.
    const thumb640 = await sharp(image).resize(640, 640, { fit: "inside" }).webp().toBuffer();
    await storage.put("thumbnails/legacy.webp", thumb640, "image/webp");
    await repo.insertAsset(db, {
      id: "legacy", userId: admin.id, jobId: null, originalPath: "permanent/legacy.png",
      thumbPath: "thumbnails/legacy.webp", thumbSmallReadyAt: null,
      storageBackend: "local", mimeType: "image/png", sizeBytes: image.length, status: "ready",
      expiresAt: null, prompt: "legacy", paramsJson: "{}", createdAt: new Date()
    });
    headSpy.mockClear();
    const firstLegacy = await app.inject({ url: "/api/assets/legacy/thumbnail?size=320", headers });
    expect(firstLegacy.statusCode).toBe(200);
    expect(headSpy).toHaveBeenCalledTimes(1);
    expect((await repo.findAsset(db, "legacy"))?.thumbSmallReadyAt).toBeInstanceOf(Date);

    headSpy.mockClear();
    const secondLegacy = await app.inject({ url: "/api/assets/legacy/thumbnail?size=320", headers });
    expect(secondLegacy.statusCode).toBe(200);
    expect(headSpy).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it("backfills approved and pending gallery thumbnails idempotently outside transactions with concurrency <= 3", async () => {
  const { app, db, storage, admin, image } = await setup();
  try {
    const items = [
      { id: "g1", status: "approved", objectKey: "gallery/g1-clean.png", ready: false, hasFile: true },
      { id: "g2", status: "pending", objectKey: `pending/${admin.id}/g2-clean.png`, ready: false, hasFile: true },
      { id: "g3", status: "approved", objectKey: "gallery/g3-legacy.png", ready: false, hasFile: true },
      { id: "g4", status: "pending", objectKey: `pending/${admin.id}/g4-clean.png`, ready: false, hasFile: true },
      { id: "g5-broken", status: "approved", objectKey: "gallery/g5-broken-clean.png", ready: false, hasFile: false },
      { id: "g6-ready", status: "approved", objectKey: "gallery/g6-ready-clean.png", ready: true, hasFile: true },
      { id: "g7-rejected", status: "rejected", objectKey: null, ready: false, hasFile: false }
    ] as const;

    for (const item of items) {
      await repo.insertAsset(db, {
        id: item.id, userId: admin.id, jobId: null, originalPath: `permanent/${item.id}.png`, thumbPath: null,
        storageBackend: "local", mimeType: "image/png", sizeBytes: image.length, status: "ready",
        expiresAt: null, prompt: item.id, paramsJson: "{}", createdAt: new Date()
      });
      if (item.hasFile && item.objectKey) {
        await storage.put(item.objectKey, image, "image/png");
      }
      await db.execute(
        "INSERT INTO gallery_items(id,asset_id,user_id,title,prompt,status,object_key,thumb_ready_at,created_at) VALUES (?,?,?,?,?,?,?,?,1)",
        [item.id, item.id, admin.id, item.id, item.id, item.status, item.objectKey, item.ready ? 1000 : null]
      );
    }

    // Dry run must not write storage or DB.
    const executeSpy = vi.spyOn(db, "execute");
    const putSpy = vi.spyOn(storage, "put");
    const dry = await backfillGalleryThumbnails(db, storage, { concurrency: 3, dryRun: true });
    expect(dry).toEqual({ processed: 5, succeeded: 0, failed: 0, failedIds: [] });
    expect(executeSpy).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();
    executeSpy.mockRestore();
    putSpy.mockRestore();

    // Real run: verify concurrency cap <= 3 even when caller passes 6, and no storage.put inside DB transaction.
    let activeReads = 0;
    let maxActiveReads = 0;
    const origRead = storage.read.bind(storage);
    vi.spyOn(storage, "read").mockImplementation(async (key) => {
      activeReads++;
      maxActiveReads = Math.max(maxActiveReads, activeReads);
      try {
        await new Promise(resolve => setTimeout(resolve, 15));
        return await origRead(key);
      } finally {
        activeReads--;
      }
    });
    const origPut = storage.put.bind(storage);
    vi.spyOn(storage, "put").mockImplementation(async (key, bytes, contentType) => {
      expect(db.sqlite!.raw.inTransaction).toBe(false);
      return origPut(key, bytes, contentType);
    });

    const firstRun = await backfillGalleryThumbnails(db, storage, { concurrency: 6, dryRun: false });
    expect(firstRun).toEqual({ processed: 5, succeeded: 4, failed: 1, failedIds: ["g5-broken"] });
    expect(maxActiveReads).toBeLessThanOrEqual(3);

    for (const id of ["g1", "g2", "g3", "g4"]) {
      expect((await repo.findGallery(db, id))?.thumbReadyAt).toBeInstanceOf(Date);
      expect(await storage.head(`thumbnails/gallery-${id}-clean.webp`)).toBeDefined();
      expect(await storage.head(`thumbnails/gallery-${id}-clean-320.webp`)).toBeDefined();
    }
    // Legacy g3 was also migrated to clean copy.
    expect((await repo.findGallery(db, "g3"))?.objectKey).toBe("gallery/g3-clean.png");
    // Rejected item untouched.
    expect((await repo.findGallery(db, "g7-rejected"))?.thumbReadyAt).toBeNull();
    expect(await storage.head("thumbnails/gallery-g7-rejected-clean.webp")).toBeUndefined();

    // Repeat run is idempotent: skips already-ready items and only retries the failed item.
    const secondRun = await backfillGalleryThumbnails(db, storage, { concurrency: 2, dryRun: false });
    expect(secondRun).toEqual({ processed: 1, succeeded: 0, failed: 1, failedIds: ["g5-broken"] });

    // Once source is restored, rerun succeeds and a fourth run processes 0 items.
    await storage.put("gallery/g5-broken-clean.png", image, "image/png");
    const thirdRun = await backfillGalleryThumbnails(db, storage, { concurrency: 2, dryRun: false });
    expect(thirdRun).toEqual({ processed: 1, succeeded: 1, failed: 0, failedIds: [] });
    const fourthRun = await backfillGalleryThumbnails(db, storage, { concurrency: 2, dryRun: false });
    expect(fourthRun).toEqual({ processed: 0, succeeded: 0, failed: 0, failedIds: [] });
  } finally {
    await app.close();
  }
});

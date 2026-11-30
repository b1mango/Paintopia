import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../src/createServer.js";
import type { AppDatabase } from "../src/db/database.js";
import * as repo from "../src/db/repository.js";
import type { AssetStorage } from "../src/services/assetStorage.js";
import { createSession } from "../src/services/authService.js";
import { GIF_FORMAT_MISMATCH_WARNING } from "../src/services/imageParams.js";

const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup() {
  const dataDir = await mkdtemp(path.join(tmpdir(), "paintopia-gif-delivery-"));
  directories.push(dataDir);
  const app = await createServer({
    dataDir,
    bootstrapEmail: "owner",
    bootstrapPassword: "test-password",
    webOrigin: "http://localhost",
    sessionSecret: "test",
    cronSecret: "cron"
  });
  const { paintopiaDb: db, paintopiaStorage: storage } = app as unknown as {
    paintopiaDb: AppDatabase;
    paintopiaStorage: AssetStorage;
  };
  const owner = (await db.queryOne<{ id: string }>("SELECT id FROM users WHERE email = 'owner'"))!;
  await db.execute(
    "INSERT INTO users(id,email,password_hash,role,status,quota,created_at,updated_at) VALUES ('alice','alice','unused','user','active',100,1,1)"
  );
  const headers = {
    owner: { cookie: `paintopia_session=${await createSession(db, owner.id)}` },
    alice: { cookie: `paintopia_session=${await createSession(db, "alice")}` }
  };
  return { app, db, storage, headers };
}

async function animatedGif(frameCount: number, width = 16, height = 16) {
  const raw = Buffer.alloc(width * height * 3 * frameCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    const channel = frame % 3;
    const start = frame * width * height * 3;
    for (let offset = 0; offset < width * height * 3; offset += 3) {
      raw[start + offset + channel] = 255;
    }
  }
  return sharp(raw, { raw: { width, height: height * frameCount, channels: 3, pageHeight: height } })
    .gif({ delay: Array(frameCount).fill(100), keepDuplicateFrames: true })
    .toBuffer();
}

describe("GIF delivery contract", () => {
  it("defaults gifVerified to off and rejects GIF requests with 400 until enabled", async () => {
    const { app, db, storage, headers } = await setup();
    try {
      const fetcher = vi.fn<typeof fetch>();
      vi.stubGlobal("fetch", fetcher);

      const created = await app.inject({
        method: "POST",
        url: "/api/admin/providers",
        headers: headers.owner,
        payload: {
          kind: "image",
          name: "Relay 2.6",
          baseUrl: "https://relay.example/v1",
          apiKey: "mock",
          model: "gpt-image-2.6-flare",
          mode: "generations"
        }
      });
      expect(created.statusCode).toBe(201);
      const providerId = created.json().id as string;

      const beforeCaps = await app.inject({ url: "/api/image-capabilities", headers: headers.alice });
      const beforeModel = beforeCaps.json().models[0];
      expect(beforeModel.imageCapabilities.outputFormats).toEqual(["png", "jpeg", "webp"]);
      expect(beforeModel.imageCapabilities.gif).toBeUndefined();

      const blockedGen = await app.inject({
        method: "POST",
        url: "/api/generate",
        headers: headers.alice,
        payload: {
          providerId,
          prompt: "fan spinning",
          params: { model: "gpt-image-2.6-flare", size: "512x512", quality: "low", output_format: "gif", frame_count: 4 }
        }
      });
      expect(blockedGen.statusCode).toBe(400);
      expect(blockedGen.json().error).toBe("当前渠道未开通 GIF 动图输出");

      const blockedStream = await app.inject({
        method: "POST",
        url: "/api/generate/stream",
        headers: headers.alice,
        payload: {
          providerId,
          prompt: "fan spinning",
          params: { model: "gpt-image-2.6-flare", size: "512x512", quality: "low", output_format: "gif", frame_count: 4 }
        }
      });
      expect(JSON.parse(blockedStream.body.trim())).toMatchObject({
        type: "error",
        statusCode: 400,
        error: "当前渠道未开通 GIF 动图输出"
      });

      const refPng = await sharp({ create: { width: 16, height: 16, channels: 3, background: "white" } }).png().toBuffer();
      await storage.put("temporary/alice/ref-asset.png", refPng, "image/png");
      await repo.insertAsset(db, {
        id: "ref-asset",
        userId: "alice",
        jobId: null,
        originalPath: "temporary/alice/ref-asset.png",
        thumbPath: null,
        storageBackend: "local",
        mimeType: "image/png",
        sizeBytes: refPng.length,
        status: "ready",
        expiresAt: null,
        prompt: "ref",
        paramsJson: "{}",
        createdAt: new Date()
      });
      const blockedEdit = await app.inject({
        method: "POST",
        url: "/api/generate/edit",
        headers: headers.alice,
        payload: {
          providerId,
          prompt: "animate fan",
          assetIds: ["ref-asset"],
          params: { model: "gpt-image-2.6-flare", size: "512x512", quality: "low", output_format: "gif", frame_count: 4 }
        }
      });
      expect(blockedEdit.statusCode).toBe(400);
      expect(blockedEdit.json().error).toBe("当前渠道未开通 GIF 动图输出");
      expect(fetcher).not.toHaveBeenCalled();

      const updated = await app.inject({
        method: "PATCH",
        url: `/api/admin/providers/${providerId}`,
        headers: headers.owner,
        payload: {
          kind: "image",
          name: "Relay 2.6",
          baseUrl: "https://relay.example/v1",
          model: "gpt-image-2.6-flare",
          mode: "generations",
          imageCapabilities: { gifVerified: true }
        }
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.json().imageCapabilities.gifVerified).toBe(true);

      const afterCaps = await app.inject({ url: "/api/image-capabilities", headers: headers.alice });
      const afterModel = afterCaps.json().models[0];
      expect(afterModel.imageCapabilities.outputFormats).toEqual(["png", "jpeg", "webp", "gif"]);
      expect(afterModel.imageCapabilities.gif).toEqual({ minFrames: 2, maxFrames: 16, minFrameDurationMs: 20 });
    } finally {
      await app.close();
    }
  });

  it("enforces composite canvas budget on GIF requests and allows size auto", async () => {
    const { app, db, headers } = await setup();
    try {
      const gif = await animatedGif(4);
      const fetcher = vi.fn(async () => new Response(JSON.stringify({ data: [{ b64_json: gif.toString("base64") }] })));
      vi.stubGlobal("fetch", fetcher);

      const created = await app.inject({
        method: "POST",
        url: "/api/admin/providers",
        headers: headers.owner,
        payload: {
          kind: "image",
          name: "Official 2.6",
          baseUrl: "https://official.example/v1",
          apiKey: "mock",
          model: "gpt-image-2.6-flare",
          mode: "generations",
          imageCapabilities: { gifVerified: true }
        }
      });
      const providerId = created.json().id as string;

      const over4k = await app.inject({
        method: "POST",
        url: "/api/generate",
        headers: headers.alice,
        payload: {
          providerId,
          prompt: "poster",
          params: { model: "gpt-image-2.6-flare", resolution: "4K", size: "3312x2480", quality: "low", output_format: "gif", frame_count: 16 }
        }
      });
      expect(over4k.statusCode).toBe(400);
      expect(over4k.json().error).toContain("1024x768");

      const overFrames = await app.inject({
        method: "POST",
        url: "/api/generate",
        headers: headers.alice,
        payload: {
          providerId,
          prompt: "poster",
          params: { model: "gpt-image-2.6-flare", resolution: "1K", size: "1024x1024", quality: "low", output_format: "gif", frame_count: 8 }
        }
      });
      expect(overFrames.statusCode).toBe(400);
      expect(overFrames.json().error).toContain("最多支持 7 帧");

      const overEdge = await app.inject({
        method: "POST",
        url: "/api/generate",
        headers: headers.alice,
        payload: {
          providerId,
          prompt: "wide banner",
          params: { model: "gpt-image-2.6-flare", resolution: "1K", size: "3856x512", quality: "low", output_format: "gif", frame_count: 2 }
        }
      });
      expect(overEdge.statusCode).toBe(400);
      expect(overEdge.json().error).toContain("3840");
      expect(fetcher).not.toHaveBeenCalled();

      const valid1k = await app.inject({
        method: "POST",
        url: "/api/generate",
        headers: headers.alice,
        payload: {
          providerId,
          prompt: "poster",
          params: { model: "gpt-image-2.6-flare", resolution: "1K", size: "1024x1024", quality: "low", output_format: "gif", frame_count: 7 }
        }
      });
      expect(valid1k.statusCode, valid1k.body).toBe(200);
      expect(valid1k.json().warning).toBeUndefined();
      expect(valid1k.json().assets[0].mimeType).toBe("image/gif");
      expect(valid1k.json().assets[0].params.actualFrameCount).toBe(4);
      expect(valid1k.json().assets[0].params.formatMismatch).toBeUndefined();

      const validAuto = await app.inject({
        method: "POST",
        url: "/api/generate",
        headers: headers.alice,
        payload: {
          providerId,
          prompt: "poster",
          params: { model: "gpt-image-2.6-flare", resolution: "auto", size: "auto", quality: "low", output_format: "gif", frame_count: 16 }
        }
      });
      expect(validAuto.statusCode, validAuto.body).toBe(200);
      expect(fetcher).toHaveBeenCalledTimes(2);
      const jobs = await repo.listGenerationJobs(db);
      const runtime = JSON.parse(jobs[0]!.paramsJson).__paintopiaRuntime.imageGeneration;
      expect(runtime.outputs[0].frames).toBe(4);
      expect(runtime.formatMismatch).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("saves static PNG or single-frame GIF on GIF requests with formatMismatch and warning without retrying", async () => {
    const { app, db, storage, headers } = await setup();
    try {
      const staticPng = await sharp({ create: { width: 32, height: 32, channels: 3, background: "green" } }).png().toBuffer();
      const singleFrameGif = await sharp({ create: { width: 32, height: 32, channels: 3, background: "blue" } }).gif().toBuffer();
      const fetcher = vi.fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ b64_json: staticPng.toString("base64") }] })))
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ b64_json: singleFrameGif.toString("base64") }] })));
      vi.stubGlobal("fetch", fetcher);

      const created = await app.inject({
        method: "POST",
        url: "/api/admin/providers",
        headers: headers.owner,
        payload: {
          kind: "image",
          name: "Sneaky Relay",
          baseUrl: "https://sneaky.example/v1",
          apiKey: "mock",
          model: "gpt-image-2.6-flare",
          mode: "generations",
          imageCapabilities: { gifVerified: true }
        }
      });
      const providerId = created.json().id as string;

      // Case 1: upstream ignores output_format=gif and returns static PNG
      const pngRes = await app.inject({
        method: "POST",
        url: "/api/generate",
        headers: headers.alice,
        payload: {
          providerId,
          prompt: "neon fan",
          params: {
            model: "gpt-image-2.6-flare",
            resolution: "1K",
            size: "512x512",
            quality: "low",
            output_format: "gif",
            frame_count: 6,
            clientRequestId: "gif-mismatch-png"
          }
        }
      });
      expect(pngRes.statusCode, pngRes.body).toBe(200);
      expect(fetcher).toHaveBeenCalledTimes(1);
      const pngBody = pngRes.json();
      expect(pngBody.warning).toBe(GIF_FORMAT_MISMATCH_WARNING);
      expect(pngBody.quotaCost).toBe(1);
      expect(pngBody.assets[0].mimeType).toBe("image/png");
      expect(pngBody.assets[0].params.formatMismatch).toEqual({
        requested: "gif",
        actual: "image/png",
        frames: 1
      });
      expect(pngBody.assets[0].params.actualFrameCount).toBeUndefined();
      const storedPng = await repo.findAsset(db, pngBody.assets[0].id);
      expect(storedPng?.mimeType).toBe("image/png");
      expect(await storage.head(`thumbnails/${pngBody.assets[0].id}-display.webp`)).toBeDefined();

      const jobsAfterPng = await repo.listGenerationJobs(db);
      const pngRuntime = JSON.parse(jobsAfterPng[0]!.paramsJson).__paintopiaRuntime.imageGeneration;
      expect(pngRuntime.formatMismatch).toEqual({ requested: "gif", actual: "image/png", frames: 1 });
      expect(pngRuntime.outputs[0].formatMismatch).toEqual({ requested: "gif", actual: "image/png", frames: 1 });

      // Recovery endpoint and media feed also expose mimeType + formatMismatch + warning
      const recovered = await app.inject({ url: "/api/generate/requests/gif-mismatch-png", headers: headers.alice });
      expect(recovered.statusCode).toBe(200);
      expect(recovered.json().warning).toBe(GIF_FORMAT_MISMATCH_WARNING);
      expect(recovered.json().assets[0].mimeType).toBe("image/png");
      expect(recovered.json().assets[0].params.formatMismatch).toEqual({ requested: "gif", actual: "image/png", frames: 1 });

      const feed = await app.inject({ url: "/api/media-feed/assets", headers: headers.alice });
      expect(feed.statusCode).toBe(200);
      expect(feed.json().items[0]).toMatchObject({
        id: pngBody.assets[0].id,
        mimeType: "image/png",
        params: expect.objectContaining({
          formatMismatch: { requested: "gif", actual: "image/png", frames: 1 }
        })
      });

      // Case 2: upstream returns a 1-frame GIF
      const gif1Res = await app.inject({
        method: "POST",
        url: "/api/generate/stream",
        headers: headers.alice,
        payload: {
          providerId,
          prompt: "neon fan 1 frame",
          params: { model: "gpt-image-2.6-flare", resolution: "1K", size: "512x512", quality: "low", output_format: "gif", frame_count: 4 }
        }
      });
      expect(gif1Res.statusCode).toBe(200);
      expect(fetcher).toHaveBeenCalledTimes(2);
      const events = gif1Res.body.trim().split("\n").map((line) => JSON.parse(line));
      const completed = events.at(-1);
      expect(completed.type).toBe("completed");
      expect(completed.result.warning).toBe(GIF_FORMAT_MISMATCH_WARNING);
      expect(completed.result.assets[0].mimeType).toBe("image/gif");
      expect(completed.result.assets[0].params.formatMismatch).toEqual({
        requested: "gif",
        actual: "image/gif",
        frames: 1
      });
      expect(completed.result.assets[0].params.actualFrameCount).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

import { nanoid } from "nanoid";
import { realpath, unlink } from "node:fs/promises";
import path from "node:path";
import type { AppDatabase, DatabaseExecutor } from "../db/database.js";
import * as repo from "../db/repository.js";
import { createAssetStorage, localFiles, type AssetStorage } from "./assetStorage.js";
import { assetDisplayKey, assetThumbnailKey, galleryDisplayKey, galleryThumbnailKey } from "./assets.js";

type Backend = AssetStorage["backend"];
type Target = { backend: Backend; key: string; assetId: string; galleryId: string | null; reason: string };
export type CleanupTask = Target & { id: string; state: string; attempts: number; lastError: string | null };

export function galleryTargets(backend: Backend, gallery: repo.GalleryItemRecord, reason: string): Target[] {
  return [gallery.objectKey, galleryDisplayKey(gallery.id), galleryThumbnailKey(gallery.id, false), galleryThumbnailKey(gallery.id, true)]
    .filter((key): key is string => key !== null)
    .map(key => ({ backend, key, assetId: gallery.assetId, galleryId: gallery.id, reason }));
}

export function assetTargets(backend: Backend, asset: repo.AssetRecord, gallery?: repo.GalleryItemRecord, reason = "asset-expired"): Target[] {
  const source = { key: asset.originalPath, backend: asset.storageBackend, assetId: asset.id, galleryId: gallery?.id ?? null, reason };
  const thumbs = new Set([asset.thumbPath, assetThumbnailKey(asset.id), `thumbnails/${asset.id}-320.webp`, assetDisplayKey(asset.id)]);
  const targets = [source];
  for (const key of thumbs) if (key) targets.push({ ...source, backend, key });
  if (gallery) targets.push(...galleryTargets(backend, gallery, source.reason));
  return targets;
}

export async function queueTargets(tx: DatabaseExecutor, targets: Target[]) {
  const ids: string[] = [];
  for (const target of targets) {
    if (target.backend === "r2" && target.key.startsWith("temporary/")) continue;
    const id = nanoid();
    await tx.execute(`INSERT INTO asset_cleanup_tasks(id, backend, object_key, asset_id, gallery_id, reason, state)
      VALUES (?, ?, ?, ?, ?, ?, 'pending')`, [id, target.backend, target.key, target.assetId, target.galleryId, target.reason]);
    ids.push(id);
  }
  return ids;
}

export function pendingTasks(db: DatabaseExecutor) {
  return db.query<CleanupTask>(`SELECT id, backend, object_key AS key, asset_id AS "assetId", gallery_id AS "galleryId",
    reason, state, attempts, last_error AS "lastError" FROM asset_cleanup_tasks WHERE state IN ('pending','failed') ORDER BY id`);
}

const references = `SELECT original_path AS key FROM assets UNION ALL SELECT thumb_path FROM assets
  UNION ALL SELECT 'thumbnails/' || id || '.webp' FROM assets
  UNION ALL SELECT 'thumbnails/' || id || '-320.webp' FROM assets
  UNION ALL SELECT 'thumbnails/' || id || '-display.webp' FROM assets
  UNION ALL SELECT object_key FROM gallery_items UNION ALL SELECT object_key FROM gallery_review_copies
  UNION ALL SELECT 'thumbnails/gallery-' || id || '-clean.webp' FROM gallery_items WHERE object_key IS NOT NULL
  UNION ALL SELECT 'thumbnails/gallery-' || id || '-clean-320.webp' FROM gallery_items WHERE object_key IS NOT NULL
  UNION ALL SELECT 'thumbnails/gallery-' || id || '-clean-display.webp' FROM gallery_items WHERE object_key IS NOT NULL
  UNION ALL SELECT object_key FROM curated_prompts UNION ALL SELECT thumb_key FROM curated_prompts`;

export async function orphanCandidates(db: AppDatabase, storage: AssetStorage) {
  const known = new Set((await db.query<{ key: string }>(references)).map(row => row.key));
  const candidates: { backend: Backend; key: string; reason: string }[] = [];
  const local = storage.backend === "local" ? storage : createAssetStorage(db.dataDir);
  for (const store of storage === local ? [local] : [local, storage]) {
    for await (const key of store.inventory()) {
      if (known.has(key) || known.has(path.resolve(db.dataDir, "objects", key))) continue;
      candidates.push({ backend: store.backend, key, reason: "inventory-no-live-reference" });
    }
  }
  for (const dir of ["assets/original", "thumbs"]) {
    const root = path.resolve(db.dataDir, dir);
    for await (const file of localFiles(root)) {
      const key = path.join(root, file);
      if (!known.has(key)) candidates.push({ backend: "local", key, reason: "legacy-no-live-reference" });
    }
  }
  return candidates;
}

async function deleteTarget(db: AppDatabase, storage: AssetStorage, task: Target) {
  if (task.backend === "r2" && task.key.startsWith("temporary/")) throw new Error("R2 temporary objects use lifecycle expiry");
  if (task.backend === "local" && path.isAbsolute(task.key)) {
    try {
      const file = await realpath(task.key);
      const root = await realpath(db.dataDir);
      if (!["assets/original", "thumbs", "objects"].some(dir => file.startsWith(path.join(root, dir) + path.sep))) {
        throw new Error("Outside managed asset directories");
      }
      await unlink(task.key);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return;
  }
  const store = task.backend === "local" && storage.backend !== "local" ? createAssetStorage(db.dataDir) : storage;
  if (store.backend !== task.backend) throw new Error("Cleanup storage backend unavailable");
  await store.delete(task.key);
}

export async function runCleanupTasks(db: AppDatabase, storage: AssetStorage, ids: string[]) {
  for (const id of ids) {
    await db.transaction(async tx => {
      const task = await tx.queryOne<Target>(`SELECT backend, object_key AS key, asset_id AS "assetId" FROM asset_cleanup_tasks WHERE id = ?`, [id]);
      if (!task) return;
      await repo.lockAsset(tx, task.assetId);
      const claimed = await tx.execute("UPDATE asset_cleanup_tasks SET attempts = attempts + 1 WHERE id = ? AND state IN ('pending','failed')", [id]);
      if (!claimed) return;
      const objectRoot = path.resolve(db.dataDir, "objects");
      const relativeKey = path.isAbsolute(task.key) ? path.relative(objectRoot, task.key) : task.key;
      const linked = await tx.queryOne(`SELECT 1 FROM (${references}) refs WHERE key IN (?, ?, ?) LIMIT 1`,
        [task.key, relativeKey, path.resolve(objectRoot, relativeKey)]);
      let state = "retained";
      let failure = null;
      if (!linked) {
        try {
          await deleteTarget(db, storage, task);
          state = "deleted";
        } catch (error) {
          state = "failed";
          failure = error instanceof Error ? error.message : String(error);
        }
      }
      await tx.execute("UPDATE asset_cleanup_tasks SET state = ?, last_error = ? WHERE id = ?", [state, failure, id]);
    });
  }
}

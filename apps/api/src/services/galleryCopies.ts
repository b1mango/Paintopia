import type { AppDatabase } from "../db/database.js";
import * as repo from "../db/repository.js";
import { queueTargets } from "./assetCleanup.js";
import type { AssetStorage } from "./assetStorage.js";
import { approvedGalleryKey, detectGeneratedImageMimeType, galleryCopyMimeType, pendingGalleryKey, readStoredAsset, readStoredObject } from "./assets.js";
import { createGalleryCopy } from "./imageThumbnail.js";
import { HttpRequestError } from "./requestError.js";

function existingCopy(item: repo.GalleryItemRecord) {
  const mimeType = galleryCopyMimeType(item.objectKey);
  if (item.objectKey && mimeType) return { key: item.objectKey, mimeType };
}

async function readSource(read: () => Promise<Buffer>) {
  try {
    return await read();
  } catch (error) {
    const missing = error as NodeJS.ErrnoException & { $metadata?: { httpStatusCode?: number } };
    if (missing.code !== "ENOENT" && missing.$metadata?.httpStatusCode !== 404) throw error;
  }
}

export async function ensureGalleryCopy(db: AppDatabase, storage: AssetStorage, item: repo.GalleryItemRecord) {
  const copy = existingCopy(item);
  if (copy) return copy;
  if (item.status === "rejected") return undefined;

  return db.transaction(async tx => {
    const asset = await repo.lockAsset(tx, item.assetId);
    const current = await repo.findGallery(tx, item.id);
    if (!asset || !current || current.status === "rejected") return undefined;
    const migrated = existingCopy(current);
    if (migrated) return migrated;

    const oldKey = current.objectKey;
    const source = oldKey && oldKey !== asset.originalPath
      ? await readSource(() => readStoredObject(db, storage, { originalPath: oldKey, storageBackend: storage.backend }))
      : undefined;
    const bytes = source ?? await readSource(() => readStoredAsset(db, storage, asset));
    const mimeType = bytes && detectGeneratedImageMimeType(bytes);
    if (!bytes || !mimeType) return undefined;
    const cleaned = await createGalleryCopy(bytes, mimeType).catch(() => undefined);
    if (!cleaned) return undefined;

    const key = current.status === "approved"
      ? approvedGalleryKey(current.id, mimeType)
      : pendingGalleryKey(current.userId, current.id, mimeType);
    await storage.put(key, cleaned, mimeType);
    const updated = await tx.execute(`UPDATE gallery_items SET object_key = ?
      WHERE id = ? AND status = ? AND object_key IS NOT DISTINCT FROM ?`, [key, current.id, current.status, oldKey]);
    if (!updated) throw new HttpRequestError(409, "画廊状态已变化，请重试");
    if (oldKey && !await tx.queryOne("SELECT 1 FROM assets WHERE original_path = ? LIMIT 1", [oldKey])) {
      await queueTargets(tx, [{ backend: storage.backend, key: oldKey, assetId: asset.id, galleryId: current.id, reason: "gallery-copy-migrated" }]);
    }
    return { key, mimeType };
  });
}

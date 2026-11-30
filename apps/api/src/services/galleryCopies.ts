import type { AppDatabase } from "../db/database.js";
import * as repo from "../db/repository.js";
import { queueTargets } from "./assetCleanup.js";
import type { AssetStorage } from "./assetStorage.js";
import { approvedGalleryKey, detectGeneratedImageMimeType, galleryCopyMimeType, galleryThumbnailKey, pendingGalleryKey, readStoredAsset, readStoredObject } from "./assets.js";
import { createGalleryCopy, createImageThumbnail } from "./imageThumbnail.js";
import { HttpRequestError } from "./requestError.js";

const inFlightCopies = new WeakMap<AppDatabase, Map<string, Promise<{ key: string; mimeType: string } | undefined>>>();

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

async function migrateGalleryCopy(db: AppDatabase, storage: AssetStorage, item: repo.GalleryItemRecord) {
  const asset = await repo.findAsset(db, item.assetId);
  const snapshot = await repo.findGallery(db, item.id);
  if (!asset || !snapshot || snapshot.status === "rejected") return undefined;
  const alreadyMigrated = existingCopy(snapshot);
  if (alreadyMigrated) return alreadyMigrated;

  const oldKey = snapshot.objectKey;
  const source = oldKey && oldKey !== asset.originalPath
    ? await readSource(() => readStoredObject(db, storage, { originalPath: oldKey, storageBackend: storage.backend }))
    : undefined;
  const bytes = source ?? await readSource(() => readStoredAsset(db, storage, asset));
  const mimeType = bytes && detectGeneratedImageMimeType(bytes);
  if (!bytes || !mimeType) return undefined;
  const cleaned = await createGalleryCopy(bytes, mimeType).catch(() => undefined);
  if (!cleaned) return undefined;

  const key = snapshot.status === "approved"
    ? approvedGalleryKey(snapshot.id, mimeType)
    : pendingGalleryKey(snapshot.userId, snapshot.id, mimeType);
  await storage.put(key, cleaned, mimeType);

  let deleteWrittenKey = false;
  try {
    return await db.transaction(async tx => {
      const lockedAsset = await repo.lockAsset(tx, item.assetId);
      const current = await repo.findGallery(tx, item.id);
      if (!lockedAsset || !current || current.status === "rejected") {
        deleteWrittenKey = current?.objectKey !== key;
        return undefined;
      }
      const migrated = existingCopy(current);
      if (migrated) {
        deleteWrittenKey = migrated.key !== key;
        return migrated;
      }
      if (current.status !== snapshot.status || current.objectKey !== oldKey) {
        deleteWrittenKey = current.objectKey !== key;
        throw new HttpRequestError(409, "画廊状态已变化，请重试");
      }
      const updated = await tx.execute(`UPDATE gallery_items SET object_key = ?
        WHERE id = ? AND status = ? AND object_key IS NOT DISTINCT FROM ?`, [key, current.id, current.status, oldKey]);
      if (!updated) {
        deleteWrittenKey = true;
        throw new HttpRequestError(409, "画廊状态已变化，请重试");
      }
      if (oldKey && !await tx.queryOne("SELECT 1 FROM assets WHERE original_path = ? LIMIT 1", [oldKey])) {
        await queueTargets(tx, [{ backend: storage.backend, key: oldKey, assetId: lockedAsset.id, galleryId: current.id, reason: "gallery-copy-migrated" }]);
      }
      return { key, mimeType };
    });
  } finally {
    if (deleteWrittenKey) await storage.delete(key).catch(() => undefined);
  }
}

export async function ensureGalleryCopy(db: AppDatabase, storage: AssetStorage, item: repo.GalleryItemRecord) {
  const copy = existingCopy(item);
  if (copy) return copy;
  if (item.status === "rejected") return undefined;

  let active = inFlightCopies.get(db);
  if (!active) {
    active = new Map();
    inFlightCopies.set(db, active);
  }
  const existing = active.get(item.id);
  if (existing) return existing;

  const pending = migrateGalleryCopy(db, storage, item).finally(() => {
    if (active!.get(item.id) === pending) active!.delete(item.id);
  });
  active.set(item.id, pending);
  return pending;
}

export async function writeGalleryThumbnails(storage: AssetStorage, galleryId: string, sourceBytes: Buffer): Promise<void> {
  const [thumb640, thumb320] = await Promise.all([
    createImageThumbnail(sourceBytes, 640),
    createImageThumbnail(sourceBytes, 320)
  ]);
  await Promise.all([
    storage.put(galleryThumbnailKey(galleryId, false), thumb640, "image/webp"),
    storage.put(galleryThumbnailKey(galleryId, true), thumb320, "image/webp")
  ]);
}

export async function ensureGalleryThumbnails(
  db: AppDatabase,
  storage: AssetStorage,
  galleryId: string,
  sourceKey: string
): Promise<Date | null> {
  const key640 = galleryThumbnailKey(galleryId, false);
  const key320 = galleryThumbnailKey(galleryId, true);
  const [has640, has320] = await Promise.all([storage.head(key640), storage.head(key320)]);
  if (!has640 || !has320) {
    const sourceBytes = await storage.read(sourceKey);
    const writes: Promise<void>[] = [];
    if (!has640) {
      writes.push(createImageThumbnail(sourceBytes, 640).then(buf => storage.put(key640, buf, "image/webp")));
    }
    if (!has320) {
      writes.push(createImageThumbnail(sourceBytes, 320).then(buf => storage.put(key320, buf, "image/webp")));
    }
    await Promise.all(writes);
  }
  const readyAt = new Date();
  const marked = await db.transaction(tx => repo.markGalleryThumbnailsReady(tx, galleryId, readyAt));
  return marked ? readyAt : null;
}

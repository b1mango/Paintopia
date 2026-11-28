import { type FastifyInstance } from "fastify";
import { z } from "zod";
import * as repo from "../db/repository.js";
import type { DatabaseExecutor } from "../db/database.js";
import type { ServerContext } from "../server/context.js";
import { preserveLockedAsset } from "../services/assetRetention.js";
import { assetTargets, galleryTargets, orphanCandidates, pendingTasks, queueTargets, runCleanupTasks } from "../services/assetCleanup.js";
import { addDays } from "../services/assets.js";
import {
  deleteExpiredSessions
} from "../services/authService.js";

export function registerInternalRoutes(app: FastifyInstance, ctx: ServerContext) {
  const { db: appDb, storage: assetStorage, config: options, assetRetention } = ctx;
  app.get("/api/internal/cleanup", async (request, reply) => {
    if (!options.cronSecret || request.headers.authorization !== `Bearer ${options.cronSecret}`) {
      return reply.code(401).send({ error: "未授权的清理请求" });
    }
    const now = new Date();
    const staleBefore = addDays(now, -(options.pendingGalleryRetentionDays ?? 30));
    const { dryRun } = z.object({ dryRun: z.enum(["true", "false"]).optional() }).parse(request.query);
    const staleGallery = await repo.listStalePendingGallery(appDb, staleBefore);
    const expiredAssets = await repo.listExpiredAssets(appDb, now);
    const tasks = await pendingTasks(appDb);
    const activeReview = (tx: DatabaseExecutor, galleryId: string) =>
      tx.queryOne("SELECT 1 FROM gallery_review_copies WHERE gallery_id = ? AND started_at > ? LIMIT 1", [galleryId, staleBefore]);
    if (dryRun === "true") {
      const assets = [];
      for (const asset of expiredAssets) {
        const gallery = await repo.findGalleryByAsset(appDb, asset.id);
        const preserve = gallery?.status === "approved" || asset.userId === assetRetention.ownerUserId;
        const reviewing = gallery && await activeReview(appDb, gallery.id);
        assets.push({ assetId: asset.id, galleryId: gallery?.id ?? null, expiresAt: asset.expiresAt, preserve, reviewing: Boolean(reviewing),
          originalPath: asset.originalPath, targets: preserve || reviewing ? [] : assetTargets(assetStorage.backend, asset, gallery) });
      }
      const gallery = [];
      for (const item of staleGallery) gallery.push({ galleryId: item.id, createdAt: item.createdAt, reviewing: Boolean(await activeReview(appDb, item.id)), targets: galleryTargets(assetStorage.backend, item, "pending-expired") });
      return { ok: true, dryRun: true, assets, gallery, tasks, orphans: await orphanCandidates(appDb, assetStorage) };
    }
    const taskIds = tasks.map(task => task.id);
    let expiredGallery = 0;
    for (const candidate of staleGallery) {
      const ids = await appDb.transaction(async tx => {
        await repo.lockAsset(tx, candidate.assetId);
        const item = await repo.findGallery(tx, candidate.id);
        if (item?.status !== "pending" || item.createdAt > staleBefore || await activeReview(tx, item.id)) return;
        await repo.expireGallery(tx, item.id);
        return queueTargets(tx, galleryTargets(assetStorage.backend, item, "pending-expired"));
      });
      if (ids) { expiredGallery++; taskIds.push(...ids); }
    }
    let deletedAssets = 0;
    let failedPermanentAssets = 0;
    for (const candidate of expiredAssets) {
      let preserving = false;
      try {
        const ids = await appDb.transaction(async tx => {
          const asset = await repo.lockAsset(tx, candidate.id);
          if (!asset?.expiresAt || asset.expiresAt > now) return;
          const gallery = await repo.findGalleryByAsset(tx, asset.id);
          if (gallery && await activeReview(tx, gallery.id)) return;
          if (gallery?.status === "approved" || asset.userId === assetRetention.ownerUserId) {
            preserving = true;
            await preserveLockedAsset(tx, appDb.dataDir, assetStorage, asset, gallery);
            return;
          }
          const ids = await queueTargets(tx, assetTargets(assetStorage.backend, asset, gallery));
          await repo.deleteAsset(tx, asset.id, asset.userId);
          return ids;
        });
        if (ids) { deletedAssets++; taskIds.push(...ids); }
      } catch (error) {
        if (!preserving) throw error;
        failedPermanentAssets++;
      }
    }
    await runCleanupTasks(appDb, assetStorage, taskIds);
    const deletedSessions = await deleteExpiredSessions(appDb);
    const deletedRateLimits = await repo.deleteExpiredRateLimits(appDb, now);
    return {
      ok: true,
      expiredGallery,
      deletedAssets,
      failedPermanentAssets,
      deletedSessions,
      deletedRateLimits
    };
  });
}

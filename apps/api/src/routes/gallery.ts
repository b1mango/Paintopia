import {
  GALLERY_TAGS
} from "@paintopia/shared";
import { type FastifyInstance, type FastifyRequest } from "fastify";
import { nanoid } from "nanoid";
import { z } from "zod";
import * as repo from "../db/repository.js";
import type { ServerContext } from "../server/context.js";
import { personalAssetExpiry, personalAssetKey } from "../services/assetRetention.js";
import { galleryTargets, queueTargets, runCleanupTasks } from "../services/assetCleanup.js";
import { HttpRequestError } from "../services/requestError.js";
import { approvedGalleryKey, copyAssetObject, galleryCopyMimeType, galleryDisplayKey, galleryThumbnailKey, pendingGalleryKey, readStoredAsset, serializeGalleryItem } from "../services/assets.js";
import { ensureGalleryCopy, ensureGalleryThumbnails, writeGalleryThumbnails } from "../services/galleryCopies.js";
import { createGalleryCopy, createImageDisplay } from "../services/imageThumbnail.js";
import { assetDownloadFileName, sendStorageObject } from "./assetDelivery.js";
import { allowUserAction, AuthedRequest } from "./authHelpers.js";
import { validateGalleryTagIds } from "./galleryValidation.js";
import { CONTENT_MUTATION_RATE_LIMIT, galleryReviewSchema, galleryTagIdsSchema, idParamSchema } from "./schemas.js";

export function registerGalleryRoutes(app: FastifyInstance, ctx: ServerContext) {
  const { db: appDb, storage: assetStorage, assetRetention } = ctx;
  async function visibleGalleryCopy(request: FastifyRequest) {
    const user = (request as AuthedRequest).user;
    const { id } = idParamSchema.parse(request.params);
    const item = await repo.findGallery(appDb, id);
    if (!item || (item.status !== "approved" && item.userId !== user.id && user.role !== "admin")) {
      throw new HttpRequestError(404, "画廊图片不存在");
    }
    const copy = await ensureGalleryCopy(appDb, assetStorage, item);
    if (!copy) throw new HttpRequestError(404, "画廊图片不存在");
    return { item, ...copy };
  }

  app.post("/api/assets/:id/gallery", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const user = (request as AuthedRequest).user;
    if (!await allowUserAction(appDb, request, reply, "gallery-mutation", CONTENT_MUTATION_RATE_LIMIT)) return;
    const { id } = idParamSchema.parse(request.params);
    const asset = await repo.findAsset(appDb, id);

    if (!asset || asset.status !== "ready" || (asset.userId !== user.id && user.role !== "admin")) {
      return reply.code(404).send({ error: "资产不存在" });
    }

    const existing = await repo.findGalleryByAsset(appDb, asset.id);
    if (existing) {
      return serializeGalleryItem(appDb, existing, user.email);
    }

    const now = new Date();
    const title = asset.prompt.trim().slice(0, 25) || "Untitled";
    const galleryItemId = nanoid();
    const pendingKey = pendingGalleryKey(asset.userId, galleryItemId, asset.mimeType);
    const galleryCopy = await createGalleryCopy(await readStoredAsset(appDb, assetStorage, asset), asset.mimeType);
    await assetStorage.put(pendingKey, galleryCopy, asset.mimeType);
    let thumbReadyAt: Date | null = null;
    try {
      await writeGalleryThumbnails(assetStorage, galleryItemId, galleryCopy);
      thumbReadyAt = new Date();
    } catch (error) {
      console.warn("Paintopia gallery thumbnail pre-generation failed", error instanceof Error ? error.message : error);
    }
    const galleryItem: repo.GalleryItemRecord = {
      id: galleryItemId,
      assetId: asset.id,
      userId: asset.userId,
      title,
      prompt: asset.prompt,
      status: "pending",
      objectKey: pendingKey,
      reviewedBy: null,
      reviewedAt: null,
      rejectionReason: null,
      thumbReadyAt,
      createdAt: now
    };
    const inserted = await appDb.transaction(async tx => {
      const current = await repo.lockAsset(tx, asset.id);
      return current && current.originalPath === asset.originalPath && await repo.insertGallery(tx, galleryItem);
    });
    if (!inserted) {
      await Promise.allSettled([
        assetStorage.delete(pendingKey),
        ...(thumbReadyAt
          ? [assetStorage.delete(galleryThumbnailKey(galleryItemId, false)), assetStorage.delete(galleryThumbnailKey(galleryItemId, true))]
          : [])
      ]);
      const concurrentItem = await repo.findGalleryByAsset(appDb, asset.id);
      if (!concurrentItem) return reply.code(409).send({ error: "画廊状态已变化，请重试" });
      return serializeGalleryItem(appDb, concurrentItem);
    }

    return reply.code(201).send(await serializeGalleryItem(appDb, galleryItem));
  });

  app.delete("/api/assets/:id/gallery", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const user = (request as AuthedRequest).user;
    const { id } = idParamSchema.parse(request.params);
    const result = await appDb.transaction(async tx => {
      const asset = await repo.lockAsset(tx, id);
      if (!asset || (asset.userId !== user.id && user.role !== "admin")) throw new HttpRequestError(404, "资产不存在");
      const item = await repo.findGalleryByAsset(tx, id);
      if (!item) return { expiresAt: asset.expiresAt, tasks: [] };
      let originalPath = asset.originalPath;
      let backend = asset.storageBackend;
      if (item.status === "approved") {
        originalPath = personalAssetKey(assetRetention, asset.userId, id, asset.mimeType);
        if (originalPath !== asset.originalPath || backend !== assetStorage.backend) {
          await copyAssetObject(appDb, assetStorage, asset, originalPath);
        }
        backend = assetStorage.backend;
      }
      const expiresAt = personalAssetExpiry(assetRetention, asset.userId, new Date());
      await repo.updateAssetStorage(tx, id, { originalPath, storageBackend: backend, expiresAt });
      await repo.deleteGalleryByAsset(tx, id);
      const targets = galleryTargets(assetStorage.backend, item, "withdrawn");
      if (asset.originalPath !== originalPath && asset.originalPath !== item.objectKey) {
        targets.push({ key: asset.originalPath, backend: asset.storageBackend, assetId: id, galleryId: item.id, reason: "withdrawn" });
      }
      return { expiresAt, tasks: await queueTargets(tx, targets) };
    });
    await runCleanupTasks(appDb, assetStorage, result.tasks);
    return { expiresAt: result.expiresAt?.toISOString() ?? null };
  });

  app.get("/api/gallery/:id/image", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const { key, mimeType } = await visibleGalleryCopy(request);
    return sendStorageObject(reply, assetStorage, key, mimeType);
  });

  app.get("/api/gallery/:id/download", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const { item, key, mimeType } = await visibleGalleryCopy(request);
    return sendStorageObject(reply, assetStorage, key, mimeType, "private, max-age=3600", assetDownloadFileName(item.assetId, mimeType));
  });

  app.get("/api/gallery/:id/display", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const { item, key: source, mimeType } = await visibleGalleryCopy(request);
    if (mimeType === "image/gif") return sendStorageObject(reply, assetStorage, source, mimeType);
    const key = galleryDisplayKey(item.id);
    if (!await assetStorage.head(key)) {
      const display = await createImageDisplay(await assetStorage.read(source));
      await assetStorage.put(key, display, "image/webp");
    }
    return sendStorageObject(reply, assetStorage, key, "image/webp", "private, max-age=300");
  });

  app.get("/api/gallery/:id/thumbnail", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const { item, key: source } = await visibleGalleryCopy(request);
    const small = (request.query as { size?: string }).size === "320";
    try {
      const key = galleryThumbnailKey(item.id, small);
      if (!item.thumbReadyAt) {
        await ensureGalleryThumbnails(appDb, assetStorage, item.id, source);
      }
      return await sendStorageObject(reply, assetStorage, key, "image/webp", "private, max-age=300");
    } catch {
      return reply.code(503).header("Retry-After", "15").send({ error: "缩略图暂不可用，请重试" });
    }
  });

  app.get("/api/gallery-tags", { preHandler: ctx.requireAuth }, async () => ({
    tags: await repo.listAllGalleryTags(appDb)
  }));

  app.get("/api/gallery-tags/in-use", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const user = (request as AuthedRequest).user;
    const rows = await appDb.query<{ tagId: string; count: number | string }>(
      `SELECT t.tag_id AS "tagId", COUNT(*) AS count FROM gallery_item_tags t
       JOIN gallery_items g ON g.id = t.gallery_item_id
       WHERE g.status = 'approved' OR g.user_id = ? OR ? = 'admin'
       GROUP BY t.tag_id`,
      [user.id, user.role]
    );
    reply.header("Cache-Control", "private, no-store");
    return { counts: Object.fromEntries(rows.map(row => [row.tagId, Number(row.count)])) };
  });

  app.post("/api/admin/gallery-tags", { preHandler: ctx.requireAdmin }, async (request, reply) => {
    const admin = (request as AuthedRequest).user;
    const body = z.object({
      label: z.string().trim().min(1, "标签名称不能为空").max(20, "标签名称不能超过 20 个字符"),
      group: z.enum(["subject", "scene", "style"])
    }).parse(request.body);
    const label = body.label.toLowerCase();
    const existing = GALLERY_TAGS.find((tag) =>
      [tag.id, tag.label, ...tag.aliases].some((value) => value.toLowerCase() === label)
    ) ?? (await repo.listCustomGalleryTags(appDb)).find((tag) => tag.label.toLowerCase() === label);
    if (existing) return existing;
    const result = await appDb.transaction(async (tx) => {
      const result = await repo.createCustomGalleryTag(tx, { ...body, createdBy: admin.id });
      if (result.created) {
        await repo.writeAuditLog(tx, {
          actorUserId: admin.id, action: "gallery.tag.create", targetType: "gallery_tag",
          targetId: result.tag.id, detail: { label: result.tag.label, group: result.tag.group }
        });
      }
      return result;
    });
    return reply.code(result.created ? 201 : 200).send(result.tag);
  });

  app.get("/api/admin/gallery-review", { preHandler: ctx.requireAdmin }, async (request) => {
    const query = z.object({ status: z.enum(["all", "pending", "approved", "rejected"]).optional() }).parse(request.query);
    const status = query.status ?? "pending";
    const items = (await repo.listGalleryWithAuthor(appDb))
      .filter((item) => status === "all" || item.status === status);
    const tags = await repo.listGalleryTags(appDb, items.map((item) => item.id));
    return Promise.all(items.map((item) => serializeGalleryItem(appDb, item, item.authorEmail, tags.get(item.id))));
  });

  app.post("/api/admin/gallery-copy-backfill", { preHandler: ctx.requireAdmin }, async (request) => {
    const { dryRun, afterId, limit } = z.object({
      dryRun: z.boolean().default(true),
      afterId: z.string().max(200).default(""),
      limit: z.number().int().min(1).max(100).default(20)
    }).parse(request.body ?? {});
    const rows = await repo.listGalleryCopyCandidates(appDb, afterId, limit + 1);
    const page = rows.slice(0, limit);
    const candidates = page.filter(item => !galleryCopyMimeType(item.objectKey));
    let migrated = 0;
    const missing: string[] = [];
    if (!dryRun) {
      for (const item of candidates) {
        if (await ensureGalleryCopy(appDb, assetStorage, item)) migrated++;
        else missing.push(item.id);
      }
    }
    return {
      dryRun, scanned: page.length, candidates: candidates.length, migrated, missing,
      nextAfterId: rows.length > limit ? page[page.length - 1]!.id : null
    };
  });

  app.patch("/api/admin/gallery-review/:id", { preHandler: ctx.requireAdmin }, async (request, reply) => {
    const admin = (request as AuthedRequest).user;
    const { id } = idParamSchema.parse(request.params);
    const body = galleryReviewSchema.parse(request.body);
    if (body.decision === "approve") await validateGalleryTagIds(appDb, body.tagIds);
    const item = await repo.findGallery(appDb, id);
    if (!item || item.status !== "pending") {
      return reply.code(404).send({ error: "待审核画廊项目不存在" });
    }
    const copy = body.decision === "approve" ? await ensureGalleryCopy(appDb, assetStorage, item) : undefined;
    if (body.decision === "approve" && !copy) return reply.code(404).send({ error: "待审核画廊图片不存在" });
    // Each approval owns its copy: a losing request must never delete the winner's object.
    const permanentKey = copy ? approvedGalleryKey(`${item.id}-${nanoid()}`, copy.mimeType) : null;
    const lockClause = appDb.dialect === "postgres" ? " FOR UPDATE OF a, g" : "";
    if (permanentKey && !await appDb.execute(`INSERT INTO gallery_review_copies(object_key, gallery_id, started_at)
      SELECT ?, g.id, ? FROM assets a JOIN gallery_items g ON a.id = g.asset_id WHERE g.id = ? AND g.status = 'pending' AND g.object_key = ?${lockClause}`, [permanentKey, new Date(), item.id, copy!.key])) {
      return reply.code(409).send({ error: "该作品已被审核或撤回，请刷新列表" });
    }
    let committed = false;
    try {
      if (permanentKey) {
        try { await assetStorage.copy(copy!.key, permanentKey, copy!.mimeType); }
        catch (error) {
          if ((await repo.findGallery(appDb, item.id))?.status !== "pending") return reply.code(409).send({ error: "该作品已被审核或撤回，请刷新列表" });
          throw error;
        }
      }
      const changed = await appDb.transaction(async (tx) => {
        const asset = await repo.lockAsset(tx, item.assetId);
        if (!asset) return false;
        const current = await repo.findGallery(tx, item.id);
        if (current?.status !== "pending" || (copy && current.objectKey !== copy.key)) return false;
        const changed = await repo.reviewGallery(tx, item.id, {
          status: body.decision === "approve" ? "approved" : "rejected",
          objectKey: permanentKey,
          reviewedBy: admin.id,
          rejectionReason: body.decision === "reject" ? body.reason ?? null : null
        });
        if (!changed) return false;
        if (body.decision === "approve") {
          const originalPath = personalAssetKey({ ...assetRetention, ownerUserId: asset.userId }, asset.userId, asset.id, asset.mimeType);
          if (asset.originalPath !== originalPath || asset.storageBackend !== assetStorage.backend) {
            await copyAssetObject(appDb, assetStorage, asset, originalPath);
            await queueTargets(tx, [{ backend: asset.storageBackend, key: asset.originalPath, assetId: asset.id, galleryId: item.id, reason: "review-original" }]);
          }
          await repo.replaceGalleryTags(tx, item.id, body.tagIds);
          await repo.updateAssetStorage(tx, item.assetId, {
            originalPath,
            storageBackend: assetStorage.backend,
            expiresAt: null
          });
        }
        if (body.decision === "reject") {
          await queueTargets(tx, galleryTargets(assetStorage.backend, current, "review-pending"));
        } else if (current.objectKey) {
          await queueTargets(tx, [{ backend: assetStorage.backend, key: current.objectKey, assetId: asset.id, galleryId: item.id, reason: "review-pending" }]);
        }
        await repo.writeAuditLog(tx, {
          actorUserId: admin.id,
          action: `gallery.${body.decision}`,
          targetType: "gallery",
          targetId: item.id,
          detail: body.decision === "approve" ? { tagIds: body.tagIds } : { reason: body.reason }
        });
        return true;
      });
      if (!changed) return reply.code(409).send({ error: "该作品已被审核或撤回，请刷新列表" });
      committed = true;
    } finally {
      if (permanentKey) {
        const tasks = await appDb.transaction(async tx => {
          await tx.execute("DELETE FROM gallery_review_copies WHERE object_key = ?", [permanentKey]);
          if (committed) return [];
          return queueTargets(tx, [{ backend: assetStorage.backend, key: permanentKey, assetId: item.assetId, galleryId: item.id, reason: "unused-review-copy" }]);
        });
        await runCleanupTasks(appDb, assetStorage, tasks);
      }
    }
    // Retain personal originals for in-flight readers/withdrawal; R2's temporary lifecycle can reclaim its copies.
    // Do not delete/rebuild thumbnails while moving an original into permanent gallery storage.
    const reviewed = await repo.findGallery(appDb, item.id);
    if (!reviewed) return reply.code(409).send({ error: "作品已被撤回，请刷新列表" });
    if (reviewed.status === "approved" && !reviewed.thumbReadyAt && reviewed.objectKey) {
      try {
        reviewed.thumbReadyAt = await ensureGalleryThumbnails(appDb, assetStorage, reviewed.id, reviewed.objectKey);
      } catch (error) {
        console.warn("Paintopia gallery thumbnail pre-generation failed", error instanceof Error ? error.message : error);
      }
    }
    return serializeGalleryItem(appDb, reviewed);
  });

  app.patch("/api/admin/gallery-review/:id/tags", { preHandler: ctx.requireAdmin }, async (request, reply) => {
    const admin = (request as AuthedRequest).user;
    const { id } = idParamSchema.parse(request.params);
    const { tagIds } = z.object({ tagIds: galleryTagIdsSchema }).parse(request.body);
    await validateGalleryTagIds(appDb, tagIds);
    const changed = await appDb.transaction(async (tx) => {
      // Lock the published row before replacing tags; concurrent withdrawal must not leave orphan tags.
      const exists = await tx.execute("UPDATE gallery_items SET reviewed_at = reviewed_at WHERE id = ? AND status = 'approved'", [id]);
      if (!exists) return false;
      await repo.replaceGalleryTags(tx, id, tagIds);
      await repo.writeAuditLog(tx, { actorUserId: admin.id, action: "gallery.tags.update", targetType: "gallery", targetId: id, detail: { tagIds } });
      return true;
    });
    if (!changed) return reply.code(404).send({ error: "已发布画廊作品不存在" });
    const updated = await repo.findGallery(appDb, id);
    if (!updated) return reply.code(409).send({ error: "作品已被撤回，请刷新列表" });
    return serializeGalleryItem(appDb, updated);
  });
}

import { type FastifyInstance } from "fastify";
import { nanoid } from "nanoid";
import { z } from "zod";
import * as repo from "../db/repository.js";
import type { ServerContext } from "../server/context.js";
import { personalAssetExpiry, personalAssetKey } from "../services/assetRetention.js";
import { detectUploadedImageMimeType, listAssets, listGalleryItems, serializeAsset } from "../services/assets.js";
import { assetTargets, queueTargets, runCleanupTasks } from "../services/assetCleanup.js";
import { HttpRequestError } from "../services/requestError.js";
import { invalidateImageCapabilities } from "../services/imageCapabilities.js";
import { stripImageResultMetadata } from "../services/imageGeneration.js";
import { validateImageDecode } from "../services/imageThumbnail.js";
import { assetDownloadFileName, sendAssetDisplay, sendAssetImage, sendAssetThumbnail, storeAssetThumbnail } from "./assetDelivery.js";
import { allowUserAction, AuthedRequest } from "./authHelpers.js";
import { MAX_EDIT_REFERENCE_IMAGE_BYTES } from "./imageEditInput.js";
import { ASSET_UPLOAD_RATE_LIMIT, assetUploadSchema, idParamSchema } from "./schemas.js";

function stagedUploadKey(userId: string, assetId: string) {
  return `temporary/uploads/${userId}/${assetId}`;
}

export function registerAssetsRoutes(app: FastifyInstance, ctx: ServerContext) {
  const { db: appDb, storage: assetStorage, assetRetention, contentSafety } = ctx;
  app.get("/api/assets", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const user = (request as AuthedRequest).user;
    const parsedQuery = z.object({ scope: z.literal("mine").optional(), page: z.coerce.number().int().min(1).max(1000000).optional(), pageSize: z.coerce.number().int().min(1).max(100).optional() }).safeParse(request.query);
    if (!parsedQuery.success) return reply.code(400).send({ error: "无效资产分页参数" });
    const query = parsedQuery.data;
    const paginated = query.page !== undefined || query.pageSize !== undefined;
    const page = query.page ?? 1, pageSize = query.pageSize ?? 20;
    const items = await listAssets(appDb, user.id, paginated ? page : undefined, pageSize, user.role);
    return paginated ? { items, total: await repo.countOwnedAssets(appDb, user.id), page, pageSize } : items;
  });

  app.get("/api/gallery", { preHandler: ctx.requireAuth }, async (request) => {
    const user = (request as AuthedRequest).user;
    return listGalleryItems(appDb, user.id, user.role);
  });

  app.get("/api/assets/:id/original", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const user = (request as AuthedRequest).user;
    const { id } = idParamSchema.parse(request.params);
    const asset = await repo.findAsset(appDb, id);

    if (!asset || (asset.userId !== user.id && user.role !== "admin")) {
      return reply.code(404).send({ error: "资产不存在" });
    }
    if (asset.status !== "ready") {
      return reply.code(409).send({ error: "资产尚未上传完成" });
    }
    return sendAssetImage(reply, appDb, assetStorage, asset);
  });

  app.get("/api/assets/:id/download", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const user = (request as AuthedRequest).user;
    const { id } = idParamSchema.parse(request.params);
    const asset = await repo.findAsset(appDb, id);
    if (!asset || asset.status !== "ready" || (asset.userId !== user.id && user.role !== "admin")) {
      return reply.code(404).send({ error: "资产不存在" });
    }
    return sendAssetImage(
      reply,
      appDb,
      assetStorage,
      asset,
      assetDownloadFileName(asset.id, asset.mimeType)
    );
  });

  app.get("/api/assets/:id/display", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const user = (request as AuthedRequest).user;
    const { id } = idParamSchema.parse(request.params);
    const asset = await repo.findAsset(appDb, id);
    if (!asset || (asset.userId !== user.id && user.role !== "admin")) {
      return reply.code(404).send({ error: "资产不存在" });
    }
    if (asset.status !== "ready") {
      return reply.code(409).send({ error: "资产尚未上传完成" });
    }
    return sendAssetDisplay(reply, appDb, assetStorage, asset);
  });

  app.get("/api/assets/:id/thumbnail", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const user = (request as AuthedRequest).user;
    const { id } = idParamSchema.parse(request.params);
    const asset = await repo.findAsset(appDb, id);
    if (!asset || (asset.userId !== user.id && user.role !== "admin")) {
      return reply.code(404).send({ error: "资产不存在" });
    }
    if (asset.status !== "ready") {
      return reply.code(409).send({ error: "资产尚未上传完成" });
    }
    return sendAssetThumbnail(reply, appDb, assetStorage, asset, (request.query as { size?: string }).size === "320");
  });

  app.delete("/api/assets/:id", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const user = (request as AuthedRequest).user;
    const { id } = idParamSchema.parse(request.params);
    const tasks = await appDb.transaction(async tx => {
      const asset = await repo.lockAsset(tx, id);
      if (!asset || (asset.userId !== user.id && user.role !== "admin")) throw new HttpRequestError(404, "资产不存在");
      const item = await repo.findGalleryByAsset(tx, id);
      if (item?.status === "approved") throw new HttpRequestError(409, "请先从画廊移除该图片，再删除资产");
      const targets = assetTargets(assetStorage.backend, asset, item, "asset-deleted");
      const ids = await queueTargets(tx, targets);
      await repo.deleteAsset(tx, id, asset.userId);
      return ids;
    });
    await runCleanupTasks(appDb, assetStorage, tasks);
    return reply.code(204).send();
  });

  app.post("/api/assets/uploads", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const user = (request as AuthedRequest).user;
    if (!await allowUserAction(appDb, request, reply, "asset-upload", ASSET_UPLOAD_RATE_LIMIT)) return;
    const body = assetUploadSchema.parse(request.body);
    if (contentSafety.findMatch([body.prompt])) {
      return reply.code(422).send({ error: "内容包含不允许的词语，请修改后重试" });
    }
    const assetId = nanoid();
    const createdAt = new Date();
    const expiresAt = personalAssetExpiry(assetRetention, user.id, createdAt);
    const objectKey = stagedUploadKey(user.id, assetId);
    const asset: repo.AssetRecord = {
      id: assetId,
      userId: user.id,
      jobId: null,
      originalPath: objectKey,
      thumbPath: null,
      storageBackend: assetStorage.backend,
      mimeType: body.mimeType,
      sizeBytes: body.sizeBytes,
      status: "uploading",
      expiresAt,
      prompt: body.prompt,
      paramsJson: JSON.stringify({ ...stripImageResultMetadata(body.params), sourceFileName: body.fileName }),
      createdAt
    };
    await repo.insertAsset(appDb, asset);
    const uploadUrl = await assetStorage.createUploadUrl(objectKey, body.mimeType, 300)
      ?? `/api/assets/${assetId}/upload`;
    return reply.code(201).send({
      assetId,
      uploadUrl,
      method: "PUT",
      headers: { "Content-Type": body.mimeType },
      expiresAt: expiresAt?.toISOString() ?? null
    });
  });

  app.put("/api/assets/:id/upload", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const user = (request as AuthedRequest).user;
    const { id } = idParamSchema.parse(request.params);
    const asset = await repo.findAsset(appDb, id);
    if (!asset || asset.userId !== user.id || asset.status !== "uploading" || asset.originalPath !== stagedUploadKey(user.id, id)) {
      return reply.code(404).send({ error: "待上传资产不存在" });
    }
    if (assetStorage.backend !== "local") {
      return reply.code(405).send({ error: "生产环境请直接上传到签名地址" });
    }
    const body = request.body;
    if (!Buffer.isBuffer(body) || body.length === 0 || body.length > MAX_EDIT_REFERENCE_IMAGE_BYTES) {
      return reply.code(400).send({ error: "上传图片为空或超过 20MB" });
    }
    const written = await appDb.transaction(async tx => {
      const current = await repo.lockAsset(tx, id);
      if (current?.status !== "uploading") return false;
      await assetStorage.put(asset.originalPath, body, asset.mimeType);
      return true;
    });
    return written ? reply.code(204).send() : reply.code(404).send({ error: "待上传资产不存在" });
  });

  app.post("/api/assets/:id/complete-upload", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const user = (request as AuthedRequest).user;
    const { id } = idParamSchema.parse(request.params);
    const asset = await repo.findAsset(appDb, id);
    if (!asset || asset.userId !== user.id || asset.status !== "uploading" || asset.originalPath !== stagedUploadKey(user.id, id)) {
      return reply.code(404).send({ error: "待上传资产不存在" });
    }
    const sourceBytes = await assetStorage.readUpload(asset.originalPath, MAX_EDIT_REFERENCE_IMAGE_BYTES);
    if (!sourceBytes?.length) {
      return reply.code(400).send({ error: "未找到有效上传图片" });
    }
    const mimeType = detectUploadedImageMimeType(sourceBytes);
    const dimensions = mimeType === asset.mimeType ? await validateImageDecode(sourceBytes, mimeType) : null;
    if (!mimeType || !dimensions) {
      return reply.code(415).send({ error: "上传内容不是有效的 PNG、JPEG 或 WebP 图片" });
    }
    const paramsJson = JSON.stringify({ ...JSON.parse(asset.paramsJson), actualWidth: dimensions.width, actualHeight: dimensions.height });
    const readyAsset = {
      ...asset, paramsJson, status: "ready" as const, sizeBytes: sourceBytes.length, mimeType,
      originalPath: personalAssetKey(assetRetention, user.id, id, mimeType)
    };
    const tasks = await appDb.transaction(async tx => {
      const current = await repo.lockAsset(tx, id);
      if (current?.status !== "uploading") return null;
      await assetStorage.put(readyAsset.originalPath, sourceBytes, mimeType);
      await repo.completeAssetUpload(tx, readyAsset);
      return queueTargets(tx, [{ backend: asset.storageBackend, key: asset.originalPath, assetId: id, galleryId: null, reason: "completed-upload" }]);
    });
    if (!tasks) return reply.code(409).send({ error: "上传状态已变化，请刷新后重试" });
    await runCleanupTasks(appDb, assetStorage, tasks);
    invalidateImageCapabilities(appDb);
    const thumbPath = await storeAssetThumbnail(appDb, assetStorage, readyAsset, sourceBytes).catch(() => null);
    const curated = user.role === "admin" ? await appDb.queryOne<{ id: string }>("SELECT id FROM curated_prompts WHERE source_asset_id = ?", [asset.id]) : undefined;
    return serializeAsset(appDb, { ...readyAsset, thumbPath }, undefined, undefined, user.role === "admin" ? curated?.id ?? null : undefined);
  });
}

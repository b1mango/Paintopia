import { type FastifyInstance } from "fastify";
import { nanoid } from "nanoid";
import { PassThrough } from "node:stream";
import { z } from "zod";
import * as repo from "../db/repository.js";
import {
  type ImageGenerationPartial
} from "../providers/imageProvider.js";
import type { ServerContext } from "../server/context.js";
import { cleanupTransientReferenceAssets, safeJsonParse, serializeAsset } from "../services/assets.js";
import {
  type UserRecord
} from "../services/authService.js";
import { imageResolutionFromModelId } from "../services/imageCapabilities.js";
import { filterGifProviders, filterImageProvidersByResolution, formatMismatchWarning, generateImagesWithProvider, getImageProviders, ImageGenerationStage, imageOutputMetrics, ImageProviderRunError, ImageProviderRunMetrics, imageRequestModel, InsufficientQuotaError, markImageProviderHealthy, markImageProviderUnhealthy, normalizeImageRequestParams, persistGeneratedImages, shouldCooldownImageProviderError, summarizeFailedImageRuns, withImageRuntimeMetrics } from "../services/imageGeneration.js";
import { getRequestedImageCount, imageRequestResolution } from "../services/imageParams.js";
import { calculateImageGenerationQuotaCost, consumeImageGenerationQuota, getUserQuota } from "../services/quota.js";
import { generationFailure, HttpRequestError, serviceError, serviceErrors } from "../services/requestError.js";
import { allowUserAction, AuthedRequest } from "./authHelpers.js";
import { parseImageEditRequest } from "./imageEditInput.js";
import { clientRequestIdSchema, generationSchema, GENERATION_REQUEST_RATE_LIMIT, IMAGE_GENERATION_RATE_LIMIT } from "./schemas.js";

export function registerGenerationRoutes(app: FastifyInstance, ctx: ServerContext) {
  const { db: appDb, storage: assetStorage, secrets: providerSecrets, assetRetention, imageProviderHealth, contentSafety } = ctx;
  const executeImageGeneration = async (
    user: UserRecord,
    body: z.infer<typeof generationSchema>,
    requestId: string,
    onPartialImage?: (partial: ImageGenerationPartial) => void,
    onStage?: (event: ImageGenerationStage) => void
  ) => {
    const requestedResolution = imageRequestResolution(body.params);
    if (!requestedResolution) {
      return { statusCode: 400, payload: { error: "分辨率必须是 1K、2K、4K 或 auto" } };
    }
    try { body.params = normalizeImageRequestParams(body.params, requestedResolution); }
    catch (error) { return { statusCode: 400, payload: { error: error instanceof Error ? error.message : "无效图片参数" } }; }

    const now = new Date();
    const jobId = nanoid();
    const requestedModel = imageRequestModel(body.params);
    const modelResolution = requestedModel ? imageResolutionFromModelId(requestedModel) : null;
    if (modelResolution && modelResolution !== requestedResolution) {
      return { statusCode: 400, payload: { error: `模型 ${requestedModel} 指定 ${modelResolution}，请将分辨率设为 ${modelResolution}` } };
    }
    const providerSelection = await getImageProviders(appDb, providerSecrets, body.providerId, imageProviderHealth, ["generations", "responses", "chat_completions"], requestedModel, requestedResolution);
    const resolutionSelection = await filterImageProvidersByResolution(providerSelection.providers, requestedResolution);
    providerSelection.skipped.push(...resolutionSelection.skipped);
    const gifSelection = filterGifProviders(resolutionSelection.providers, body.params);
    if ("error" in gifSelection) {
      return { statusCode: 400, payload: { error: gifSelection.error } };
    }
    providerSelection.skipped.push(...gifSelection.skipped);
    const providers = gifSelection.providers;
    body.params = { ...body.params, requestId, providerId: providers[0]?.id ?? null, providerName: providers[0]?.name ?? null, model: providers[0]?.model ?? requestedModel };
    const quotaCost = await calculateImageGenerationQuotaCost(appDb, body.params);

    if (providerSelection.providers.length > 0 && providers.length === 0) {
      return { statusCode: 400, payload: { error: `当前接口没有已验证支持 ${requestedResolution} 的配置` } };
    }
    if (providers.length === 0) {
      await repo.insertGenerationJob(appDb, {
        id: jobId,
        userId: user.id,
        providerId: body.providerId ?? null,
        status: "failed",
        prompt: body.prompt,
        paramsJson: JSON.stringify({ ...body.params, errorCode: "PROVIDER_UNAVAILABLE" }),
        error: serviceErrors.PROVIDER_UNAVAILABLE,
        createdAt: now,
        updatedAt: now
      });

      return {
        statusCode: 503,
        payload: { jobId, ...serviceError("PROVIDER_UNAVAILABLE", requestId) }
      };
    }

    const currentQuota = await getUserQuota(appDb, user.id);
    if (currentQuota < quotaCost) {
      const failure = serviceError("QUOTA_INSUFFICIENT", requestId);
      await repo.insertGenerationJob(appDb, {
        id: jobId,
        userId: user.id,
        providerId: providers[0]?.id ?? null,
        status: "failed",
        prompt: body.prompt,
        paramsJson: JSON.stringify({ ...body.params, errorCode: failure.code }),
        error: failure.error,
        createdAt: now,
        updatedAt: now
      });
      return {
        statusCode: 402,
        payload: { jobId, ...failure, quotaCost, remainingQuota: currentQuota }
      };
    }

    await repo.insertGenerationJob(appDb, {
      id: jobId,
      userId: user.id,
      providerId: providers[0]?.id ?? null,
      status: "running",
      prompt: body.prompt,
      paramsJson: JSON.stringify(body.params),
      error: null,
      createdAt: now,
      updatedAt: now
    });

    const providerRunMetrics: ImageProviderRunMetrics[] = [];
    try {
      if (!await repo.reserveImageQuota(appDb, user.id, jobId, quotaCost)) throw new InsufficientQuotaError(quotaCost, await getUserQuota(appDb, user.id));
      for (const provider of providers) {
        let persistedAssets: Awaited<ReturnType<typeof persistGeneratedImages>> = [];
        let upstreamCompleted = false;
        try {
          const requestedImageCount = getRequestedImageCount(body.params);
          {
            const runStartedAt = Date.now();
            const run = await generateImagesWithProvider(
              provider,
              body.prompt,
              body.params,
              requestedImageCount,
              { onPartialImage, onStage }
            );
            upstreamCompleted = run.images.length > 0;
            providerRunMetrics.push(run.metrics);
            const selectedImages = run.images.slice(0, requestedImageCount);
            if (selectedImages.length === 0) {
              throw new Error("Image provider did not return a saveable image");
            }
            onStage?.({ type: "stage", stage: "saving", message: "已收到生成结果，正在保存图片", providerName: provider.name, model: provider.model });
            const persistStartedAt = Date.now();
            const assets = await persistGeneratedImages(
              appDb,
              assetStorage,
              assetRetention,
              user.id,
              jobId,
              body.prompt,
              { ...body.params, providerId: provider.id, providerName: provider.name, model: provider.model },
              selectedImages
            );
            persistedAssets = assets;
            const persistMs = Date.now() - persistStartedAt;
            const totalMs = Date.now() - runStartedAt;
            const settledCost = quotaCost / requestedImageCount * assets.length;
            const remainingQuota = await consumeImageGenerationQuota(appDb, user.id, jobId, settledCost, {
              quality: String(body.params.quality ?? "high"),
              imageCount: assets.length,
              mode: "generation"
            }, {
              providerId: provider.id,
              paramsJson: JSON.stringify(withImageRuntimeMetrics({ ...body.params, providerId: provider.id, providerName: provider.name, model: provider.model }, { ...run.metrics, attempts: providerRunMetrics.flatMap((entry) => entry.attempts) }, { persistMs, totalMs, outputs: imageOutputMetrics(assets) }))
            });

            markImageProviderHealthy(imageProviderHealth, provider.id);
            const warning = formatMismatchWarning(assets);

            return {
              statusCode: 200,
              payload: {
                jobId,
                provider: {
                  id: provider.id,
                  name: provider.name
                },
                skippedProviders: providerSelection.skipped,
                quotaCost: settledCost,
                remainingQuota,
                ...(warning ? { warning } : {}),
                assets
              }
            };
          }
        } catch (error) {
          if (persistedAssets.length > 0) {
            const warning = serviceErrors.IMAGE_SETTLEMENT_FAILED;
            await repo.updateGenerationJob(appDb, jobId, { status: "failed", error: warning, paramsJson: JSON.stringify({ ...body.params, errorCode: "IMAGE_SETTLEMENT_FAILED" }) });
            return { statusCode: 200, payload: { jobId, provider: { id: provider.id, name: provider.name }, quotaCost: 0, remainingQuota: await getUserQuota(appDb, user.id) + quotaCost, assets: persistedAssets.map(asset => ({ ...asset, params: { ...asset.params, resolutionWarning: warning } })) } };
          }
          if (upstreamCompleted) throw error;
          if (error instanceof InsufficientQuotaError) {
            throw error;
          }
          const message = error instanceof Error ? error.message : "Image generation failed";
          if (error instanceof ImageProviderRunError) {
            providerRunMetrics.push(error.metrics);
          }
          if (shouldCooldownImageProviderError(message)) {
            markImageProviderUnhealthy(imageProviderHealth, provider.id, message);
          }
        }
      }

      throw new Error("No images saved");
    } catch (error) {
      const failure = serviceError(error instanceof InsufficientQuotaError ? "QUOTA_INSUFFICIENT" : "IMAGE_GENERATION_FAILED", requestId);
      await repo.updateGenerationJob(appDb, jobId, {
        status: "failed",
        paramsJson: JSON.stringify(withImageRuntimeMetrics(
          { ...body.params, errorCode: failure.code },
          summarizeFailedImageRuns(providerRunMetrics)
        )),
        error: failure.error
      });
      if (error instanceof InsufficientQuotaError) {
        return {
          statusCode: 402,
          payload: {
            jobId,
            ...failure,
            quotaCost,
            remainingQuota: error.remainingQuota
          }
        };
      }
      return {
        statusCode: 502,
        payload: { jobId, ...failure }
      };
    } finally { await repo.refundImageQuota(appDb, user.id, jobId); }
  };

  app.get("/api/generate/requests/:clientRequestId", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const user = (request as AuthedRequest).user;
    if (!await allowUserAction(appDb, request, reply, "generation-request-status", GENERATION_REQUEST_RATE_LIMIT)) return;
    const { clientRequestId } = z.object({ clientRequestId: clientRequestIdSchema }).parse(request.params);
    const jobs = await repo.listRecentGenerationJobs(
      appDb,
      user.id,
      new Date(Date.now() - 24 * 60 * 60 * 1000)
    );
    const job = jobs.find(candidate => safeJsonParse(candidate.paramsJson).clientRequestId === clientRequestId);
    if (!job) return { status: "not_found" };
    if (job.status === "running" || job.status === "queued") {
      return { status: "running", startedAt: job.createdAt.toISOString() };
    }

    const assets = await repo.listGenerationJobAssets(appDb, user.id, job.id);
    if (job.status === "failed" && assets.length === 0) {
      return { status: "failed", ...generationFailure(safeJsonParse(job.paramsJson), request.id) };
    }
    const serializedAssets = await Promise.all(assets.map(asset => serializeAsset(appDb, asset, user.email)));
    const warnings = [
      job.status === "failed" ? serviceErrors.IMAGE_SETTLEMENT_FAILED : undefined,
      formatMismatchWarning(serializedAssets)
    ].filter((value): value is string => Boolean(value));
    return {
      status: "succeeded",
      jobId: job.id,
      assets: serializedAssets,
      remainingQuota: await getUserQuota(appDb, user.id),
      ...(warnings.length ? { warning: warnings.join("；") } : {})
    };
  });

  app.post("/api/generate", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const user = (request as AuthedRequest).user;
    if (!await allowUserAction(appDb, request, reply, "image-generation", IMAGE_GENERATION_RATE_LIMIT)) return;
    const body = generationSchema.parse(request.body);
    if (contentSafety.findMatch([body.prompt])) {
      return reply.code(422).send({ error: "提示词包含不允许的内容，请修改后重试" });
    }
    const result = await executeImageGeneration(user, body, request.id);
    return reply.code(result.statusCode).send(result.payload);
  });

  app.post("/api/generate/stream", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const user = (request as AuthedRequest).user;
    if (!await allowUserAction(appDb, request, reply, "image-generation", IMAGE_GENERATION_RATE_LIMIT)) return;
    const body = generationSchema.parse(request.body);
    if (contentSafety.findMatch([body.prompt])) {
      return reply.code(422).send({ error: "提示词包含不允许的内容，请修改后重试" });
    }
    const output = new PassThrough();
    const sendEvent = (event: Record<string, unknown>) => {
      if (!output.destroyed) {
        output.write(`${JSON.stringify(event)}\n`);
      }
    };

    void executeImageGeneration(user, body, request.id, (partial) => {
      sendEvent({
        type: "preview",
        b64Json: partial.b64Json,
        mimeType: partial.mimeType,
        partialImageIndex: partial.partialImageIndex
      });
    }, sendEvent).then((result) => {
      if (result.statusCode === 200) {
        sendEvent({ type: "completed", result: result.payload });
        return;
      }
      sendEvent({ type: "error", statusCode: result.statusCode, requestId: request.id, ...result.payload });
    }).catch((error) => {
      sendEvent({
        type: "error",
        ...(error instanceof HttpRequestError && error.statusCode < 500
          ? { statusCode: error.statusCode, error: error.message, requestId: request.id }
          : { statusCode: 500, ...serviceError("INTERNAL_ERROR", request.id) })
      });
    }).finally(() => {
      output.end();
    });

    return reply
      .header("Content-Type", "application/x-ndjson; charset=utf-8")
      .header("Cache-Control", "no-store")
      .header("X-Accel-Buffering", "no")
      .send(output);
  });

  app.post("/api/generate/edit", { preHandler: ctx.requireAuth }, async (request, reply) => {
    const user = (request as AuthedRequest).user;
    if (!await allowUserAction(appDb, request, reply, "image-generation", IMAGE_GENERATION_RATE_LIMIT)) return;
    const editInput = await parseImageEditRequest(appDb, assetStorage, request, user);
    if (contentSafety.findMatch([editInput.prompt])) {
      await cleanupTransientReferenceAssets(appDb, assetStorage, user.id, editInput.transientAssetIds);
      return reply.code(422).send({ error: "提示词包含不允许的内容，请修改后重试" });
    }

    try {
      const requestedResolution = imageRequestResolution(editInput.params);
      if (!requestedResolution) {
        return reply.code(400).send({ error: "分辨率必须是 1K、2K、4K 或 auto" });
      }
      editInput.params = normalizeImageRequestParams(editInput.params, requestedResolution);

      const now = new Date();
      const jobId = nanoid();
      const requestedModel = imageRequestModel(editInput.params);
      const modelResolution = requestedModel ? imageResolutionFromModelId(requestedModel) : null;
      if (modelResolution && modelResolution !== requestedResolution) {
        return reply.code(400).send({ error: `模型 ${requestedModel} 指定 ${modelResolution}，请将分辨率设为 ${modelResolution}` });
      }
      const providerSelection = await getImageProviders(appDb, providerSecrets, editInput.providerId, imageProviderHealth, ["edits", "generations", "responses", "chat_completions"], requestedModel, requestedResolution);
      const resolutionSelection = await filterImageProvidersByResolution(providerSelection.providers, requestedResolution);
      providerSelection.skipped.push(...resolutionSelection.skipped);
      const gifSelection = filterGifProviders(resolutionSelection.providers, editInput.params);
      if ("error" in gifSelection) {
        return reply.code(400).send({ error: gifSelection.error });
      }
      providerSelection.skipped.push(...gifSelection.skipped);
      const providers = [...gifSelection.providers].sort((a, b) => Number(a.mode === "generations") - Number(b.mode === "generations")).map(provider => provider.mode === "generations" ? { ...provider, mode: "edits" as const } : provider);
      const quotaCost = await calculateImageGenerationQuotaCost(appDb, editInput.params);

      if (providerSelection.providers.length > 0 && providers.length === 0) {
        return reply.code(400).send({ error: `当前接口没有已验证支持 ${requestedResolution} 的配置` });
      }
      const persistedParams = {
        ...editInput.params,
        providerId: providers[0]?.id ?? null,
        providerName: providers[0]?.name ?? null,
        model: providers[0]?.model ?? requestedModel,
        mode: "image-edit",
        referenceImageCount: editInput.images.length,
        referenceSources: editInput.referenceSources,
        assetIds: editInput.assetIds
      };

      if (providers.length === 0) {
        await repo.insertGenerationJob(appDb, {
          id: jobId,
          userId: user.id,
          providerId: editInput.providerId ?? null,
          status: "failed",
          prompt: editInput.prompt,
          paramsJson: JSON.stringify({ ...persistedParams, requestId: request.id, errorCode: "PROVIDER_UNAVAILABLE" }),
          error: serviceErrors.PROVIDER_UNAVAILABLE,
          createdAt: now,
          updatedAt: now
        });

        return reply.code(503).send({
          jobId,
          ...serviceError("PROVIDER_UNAVAILABLE", request.id)
        });
      }

      const currentQuota = await getUserQuota(appDb, user.id);
      if (currentQuota < quotaCost) {
        const failure = serviceError("QUOTA_INSUFFICIENT", request.id);
        await repo.insertGenerationJob(appDb, {
          id: jobId,
          userId: user.id,
          providerId: providers[0]?.id ?? null,
          status: "failed",
          prompt: editInput.prompt,
          paramsJson: JSON.stringify({ ...persistedParams, requestId: request.id, errorCode: failure.code }),
          error: failure.error,
          createdAt: now,
          updatedAt: now
        });
        return reply.code(402).send({ jobId, ...failure, quotaCost, remainingQuota: currentQuota });
      }

      await repo.insertGenerationJob(appDb, {
        id: jobId,
        userId: user.id,
        providerId: providers[0]?.id ?? null,
        status: "running",
        prompt: editInput.prompt,
        paramsJson: JSON.stringify(persistedParams),
        error: null,
        createdAt: now,
        updatedAt: now
      });

      const providerRunMetrics: ImageProviderRunMetrics[] = [];
      try {
        if (!await repo.reserveImageQuota(appDb, user.id, jobId, quotaCost)) throw new InsufficientQuotaError(quotaCost, await getUserQuota(appDb, user.id));
        for (const provider of providers) {
          let persistedAssets: Awaited<ReturnType<typeof persistGeneratedImages>> = [];
          let upstreamCompleted = false;
          try {
            const requestedImageCount = getRequestedImageCount(editInput.params);
            {
              const runStartedAt = Date.now();
              const run = await generateImagesWithProvider(provider, editInput.prompt, {
                ...editInput.params,
                images: editInput.images,
                action: "edit"
              }, requestedImageCount);
              upstreamCompleted = run.images.length > 0;
              providerRunMetrics.push(run.metrics);
              const selectedImages = run.images.slice(0, requestedImageCount);
              if (selectedImages.length === 0) {
                throw new Error("Image edit provider did not return a saveable image");
              }
              const persistStartedAt = Date.now();
              const assets = await persistGeneratedImages(
                appDb,
                assetStorage,
                assetRetention,
                user.id,
                jobId,
                editInput.prompt,
                { ...persistedParams, providerId: provider.id, providerName: provider.name, model: provider.model },
                selectedImages
              );
              persistedAssets = assets;
              const persistMs = Date.now() - persistStartedAt;
              const totalMs = Date.now() - runStartedAt;
              const settledCost = quotaCost / requestedImageCount * assets.length;
              const remainingQuota = await consumeImageGenerationQuota(appDb, user.id, jobId, settledCost, {
                quality: String(editInput.params.quality ?? "high"),
                imageCount: assets.length,
                mode: "edit"
              }, {
                providerId: provider.id,
                paramsJson: JSON.stringify(withImageRuntimeMetrics({ ...persistedParams, providerId: provider.id, providerName: provider.name, model: provider.model }, { ...run.metrics, attempts: providerRunMetrics.flatMap((entry) => entry.attempts) }, { persistMs, totalMs, outputs: imageOutputMetrics(assets) }))
              });

              markImageProviderHealthy(imageProviderHealth, provider.id);
              const warning = formatMismatchWarning(assets);

              return {
                jobId,
                provider: {
                  id: provider.id,
                  name: provider.name
                },
                skippedProviders: providerSelection.skipped,
                quotaCost: settledCost,
                remainingQuota,
                ...(warning ? { warning } : {}),
                assets
              };
            }
          } catch (error) {
            if (persistedAssets.length > 0) {
              const warning = serviceErrors.IMAGE_SETTLEMENT_FAILED;
              await repo.updateGenerationJob(appDb, jobId, { status: "failed", error: warning, paramsJson: JSON.stringify({ ...persistedParams, requestId: request.id, errorCode: "IMAGE_SETTLEMENT_FAILED" }) });
              return { jobId, provider: { id: provider.id, name: provider.name }, quotaCost: 0, remainingQuota: await getUserQuota(appDb, user.id) + quotaCost, assets: persistedAssets.map(asset => ({ ...asset, params: { ...asset.params, resolutionWarning: warning } })) };
            }
            if (upstreamCompleted) throw error;
            if (error instanceof InsufficientQuotaError) {
              throw error;
            }
            const message = error instanceof Error ? error.message : "Image edit failed";
            if (error instanceof ImageProviderRunError) {
              providerRunMetrics.push(error.metrics);
            }
            if (shouldCooldownImageProviderError(message)) {
              markImageProviderUnhealthy(imageProviderHealth, provider.id, message);
            }
          }
        }

        throw new Error("No images saved");
      } catch (error) {
        const failure = serviceError(error instanceof InsufficientQuotaError ? "QUOTA_INSUFFICIENT" : "IMAGE_GENERATION_FAILED", request.id);
        await repo.updateGenerationJob(appDb, jobId, {
          status: "failed",
          paramsJson: JSON.stringify(withImageRuntimeMetrics(
            { ...persistedParams, requestId: request.id, errorCode: failure.code },
            summarizeFailedImageRuns(providerRunMetrics)
          )),
          error: failure.error
        });
        if (error instanceof InsufficientQuotaError) {
          return reply.code(402).send({
            jobId,
            ...failure,
            quotaCost,
            remainingQuota: error.remainingQuota
          });
        }
        return reply.code(502).send({ jobId, ...failure });
      } finally { await repo.refundImageQuota(appDb, user.id, jobId); }
    } finally {
      await cleanupTransientReferenceAssets(appDb, assetStorage, user.id, editInput.transientAssetIds);
    }
  });
}

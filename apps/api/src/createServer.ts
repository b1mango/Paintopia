import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { nanoid } from "nanoid";
import { z } from "zod";
import { createAppDatabase } from "./db/database.js";
import { registerAdminImportRoutes } from "./routes/adminImport.js";
import { registerAdminUsersRoutes } from "./routes/adminUsers.js";
import { registerAssetsRoutes } from "./routes/assets.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { requireAdmin, requireAuth } from "./routes/authHelpers.js";
import { registerCapabilitiesRoutes } from "./routes/capabilities.js";
import { registerCuratedPromptRoutes } from "./routes/curatedPrompts.js";
import { registerDailyCheckInRoutes } from "./routes/dailyCheckIn.js";
import { registerGalleryRoutes } from "./routes/gallery.js";
import { registerGenerationRoutes } from "./routes/generation.js";
import { registerHealthRoutes } from "./routes/health.js";
import { registerHistoryRoutes } from "./routes/history.js";
import { MAX_EDIT_REFERENCE_IMAGES, MAX_EDIT_REFERENCE_IMAGE_BYTES } from "./routes/imageEditInput.js";
import { registerInternalRoutes } from "./routes/internal.js";
import { registerMediaFeed } from "./routes/mediaFeed.js";
import { registerPreferencesRoutes } from "./routes/preferences.js";
import { registerPromptSourceRoutes } from "./routes/promptSources.js";
import { registerPromptsRoutes } from "./routes/prompts.js";
import { registerProvidersRoutes } from "./routes/providers.js";
import { registerQuotaRoutes } from "./routes/quota.js";
import { registerTemplatesRoutes } from "./routes/templates.js";
import { registerThumbnailsRoutes } from "./routes/thumbnails.js";
import { bootstrapDefaultPromptTemplates, bootstrapDefaultTextProvider, bootstrapInviteCode, validateProductionConfig } from "./server/bootstrap.js";
import type { ServerContext } from "./server/context.js";
import type { CreateServerOptions } from "./server/options.js";
import {
  extractDbRegion,
  formatServerTiming,
  roundTimingMs,
  runWithRequestTiming,
  type BootTiming,
  type RequestTimingStore
} from "./server/timing.js";
import { resolveAssetRetentionPolicy } from "./services/assetRetention.js";
import { createAssetStorage } from "./services/assetStorage.js";
import { copyAssetObject } from "./services/assets.js";
import { createContentSafetyMatcher } from "./services/contentSafety.js";
import type { ImageProviderHealth } from "./services/imageGeneration.js";
import { createProviderSecretCodec } from "./services/providerSecrets.js";
import { HttpRequestError, serviceError, ServiceRequestError } from "./services/requestError.js";
export type { CreateServerOptions } from "./server/options.js";

export async function createServer(options: CreateServerOptions): Promise<FastifyInstance> {
  const createServerStartedAt = performance.now();
  const moduleLoadMs = options.moduleLoadMs ?? 0;

  validateProductionConfig(options);

  const providerSecrets = createProviderSecretCodec(options.providerEncryptionKey);

  const dbInitStartedAt = performance.now();
  const appDb = await createAppDatabase({
    dataDir: options.dataDir,
    databaseUrl: options.databaseUrl,
    bootstrapEmail: options.bootstrapEmail,
    bootstrapPassword: options.bootstrapPassword,
    initialize: async (database) => {
      const retention = await resolveAssetRetentionPolicy(database, options.ownerEmail ?? options.bootstrapEmail, options.assetRetentionDays ?? 7);
      await bootstrapDefaultTextProvider(database, providerSecrets, options.defaultTextProvider);
      await bootstrapInviteCode(database, options.inviteCode ?? "");
      await bootstrapDefaultPromptTemplates(database);
      return { owner_user_id: retention.ownerUserId ?? "" };
    }
  });
  const dbInitMs = performance.now() - dbInitStartedAt;

  const assetStorage = createAssetStorage(options.dataDir, options.r2);

  const assetRetention = { ownerUserId: appDb.startupMetadata.owner_user_id || null, days: options.assetRetentionDays ?? 7 };

  const imageProviderHealth = new Map<string, ImageProviderHealth>();

  const contentSafety = createContentSafetyMatcher(options.prohibitedTerms);

  const app = Fastify({
    logger: false,
    genReqId: () => nanoid(),
    trustProxy: true
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof z.ZodError) {
      return reply.code(400).send({ error: "请求参数无效", details: error.issues.map(({ path, message, code }) => ({ path, message, code })) });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (!status || status < 400 || status >= 500) {
      const code = error instanceof ServiceRequestError ? error.code : "INTERNAL_ERROR";
      return reply.code(status && status >= 500 && status <= 599 ? status : 500).send(serviceError(code, request.id));
    }
    if (error instanceof HttpRequestError) return reply.code(error.statusCode).send({ error: error.message });
    return reply.send(error);
  });

  app.decorate("paintopiaDb", appDb);
  app.decorate("paintopiaStorage", assetStorage);

  app.addContentTypeParser(
    ["image/png", "image/jpeg", "image/webp"],
    { parseAs: "buffer", bodyLimit: MAX_EDIT_REFERENCE_IMAGE_BYTES },
    (_request, body, done) => done(null, body)
  );

  const bootTiming: BootTiming = {
    moduleLoadMs,
    dbInitMs,
    createServerMs: 0,
    bootMs: 0
  };
  let coldRequestPending = true;
  const requestTimings = new WeakMap<FastifyRequest, RequestTimingStore>();

  // Enter AsyncLocalStorage via callback-style hook so downstream hooks and route handlers inherit the per-request DB timer.
  app.addHook("onRequest", (request, _reply, done) => {
    const isCold = coldRequestPending;
    coldRequestPending = false;
    const store: RequestTimingStore = { startMs: performance.now(), dbMs: 0, isCold };
    requestTimings.set(request, store);
    runWithRequestTiming(store, done);
  });

  app.addHook("onSend", async (request, reply, payload) => {
    const store = requestTimings.get(request);
    if (store) {
      const appMs = performance.now() - store.startMs;
      reply.header("Server-Timing", formatServerTiming(bootTiming, store, appMs));
    }
    return payload;
  });

  await app.register(cors, {
    origin: options.webOrigin,
    credentials: true,
    exposedHeaders: ["Server-Timing"]
  });

  await app.register(cookie, {
    secret: options.sessionSecret
  });

  await app.register(multipart, {
    limits: {
      files: MAX_EDIT_REFERENCE_IMAGES,
      fileSize: MAX_EDIT_REFERENCE_IMAGE_BYTES,
      fields: 64
    }
  });

  app.addHook("onClose", async () => {
    await appDb.close();
  });

  app.addHook("onRequest", async (request, reply) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "DENY");
    reply.header("X-Request-Id", request.id);
    reply.header("Cache-Control", "no-store");
    reply.header("Referrer-Policy", "same-origin");
    reply.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    reply.header("Timing-Allow-Origin", options.webOrigin);
    if (options.production) {
      reply.header("Strict-Transport-Security", "max-age=31536000");
    }
    if (!options.production || !["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) return;
    const origin = request.headers.origin;
    if (origin !== options.webOrigin) {
      return reply.code(403).send({ error: "请求来源不受信任" });
    }
  });

  const ctx: ServerContext = { db: appDb, storage: assetStorage, secrets: providerSecrets, config: options, assetRetention, imageProviderHealth, contentSafety, requireAuth: requireAuth(appDb), requireAdmin: requireAdmin(appDb) };
  registerMediaFeed(app, ctx.db, ctx.requireAuth);
  registerAdminImportRoutes(app, ctx);
  registerThumbnailsRoutes(app, ctx);
  registerHealthRoutes(app, ctx);
  registerAuthRoutes(app, ctx);
  registerHistoryRoutes(app, ctx);
  registerCapabilitiesRoutes(app, ctx);
  registerPreferencesRoutes(app, ctx);
  registerProvidersRoutes(app, ctx);
  registerTemplatesRoutes(app, ctx);
  registerQuotaRoutes(app, ctx);
  registerAdminUsersRoutes(app, ctx);
  registerPromptsRoutes(app, ctx);
  registerGenerationRoutes(app, ctx);
  registerAssetsRoutes(app, ctx);
  registerGalleryRoutes(app, ctx);
  registerInternalRoutes(app, ctx);
  registerCuratedPromptRoutes(app, {
    db: appDb, storage: assetStorage, requireAuth: ctx.requireAuth, requireAdmin: ctx.requireAdmin,
    copyAsset: (asset, key) => copyAssetObject(appDb, assetStorage, asset, key)
  });

  await registerPromptSourceRoutes(app, { db: appDb, requireAuth: ctx.requireAuth, cronSecret: options.cronSecret });

  registerDailyCheckInRoutes(app, ctx);

  bootTiming.createServerMs = performance.now() - createServerStartedAt;
  bootTiming.bootMs = bootTiming.moduleLoadMs + bootTiming.createServerMs;
  if (process.env.NODE_ENV !== "test" && !process.env.VITEST) {
    console.info(JSON.stringify({
      event: "api.cold_start",
      moduleLoadMs: roundTimingMs(bootTiming.moduleLoadMs),
      dbInitMs: roundTimingMs(bootTiming.dbInitMs),
      createServerMs: roundTimingMs(bootTiming.createServerMs),
      bootMs: roundTimingMs(bootTiming.bootMs),
      dbDialect: appDb.dialect,
      dbRegion: extractDbRegion(options.databaseUrl)
    }));
  }

  return app;
}

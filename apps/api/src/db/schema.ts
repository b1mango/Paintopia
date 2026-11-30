import * as sqliteCore from "drizzle-orm/sqlite-core";
import { createSqliteSchema } from "./schemaFactory.js";

export const schema = createSqliteSchema(sqliteCore);

export const {
  assetCleanupTasks,
  galleryReviewCopies,
  users,
  sessions,
  userPreferences,
  inviteCodes,
  providerConfigs,
  promptTemplates,
  generationJobs,
  textToolRuns,
  assets,
  galleryItems,
  galleryItemTags,
  prompts,
  promptTags,
  promptPromptTags,
  promptFavorites,
  usageLedger,
  quotaPricingRules,
  rateLimits,
  auditLogs
} = schema;

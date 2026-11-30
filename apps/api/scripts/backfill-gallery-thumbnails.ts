import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import postgres from "postgres";
import { z } from "zod";
import type { AppDatabase, DatabaseExecutor, DatabaseValue } from "../src/db/database.js";
import * as repo from "../src/db/repository.js";
import { createAssetStorage, type AssetStorage } from "../src/services/assetStorage.js";
import { ensureGalleryCopy, ensureGalleryThumbnails } from "../src/services/galleryCopies.js";

export type GalleryThumbnailBackfillSummary = {
  processed: number;
  succeeded: number;
  failed: number;
  failedIds: string[];
};

const MAX_CONCURRENCY = 3;

export async function backfillGalleryThumbnails(
  db: AppDatabase,
  storage: AssetStorage,
  options: { concurrency?: number; dryRun?: boolean } = {}
): Promise<GalleryThumbnailBackfillSummary> {
  const concurrency = Math.min(Math.max(1, Math.trunc(options.concurrency ?? 2)), MAX_CONCURRENCY);
  const dryRun = options.dryRun ?? false;
  const summary: GalleryThumbnailBackfillSummary = { processed: 0, succeeded: 0, failed: 0, failedIds: [] };
  let afterId = "";

  while (true) {
    const items = await repo.listUnreadyGalleryThumbnails(db, afterId, 100);
    if (!items.length) break;
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next++]!;
        summary.processed++;
        if (dryRun) continue;
        try {
          const copy = await ensureGalleryCopy(db, storage, item);
          if (!copy) throw new Error("Gallery copy unavailable");
          const readyAt = await ensureGalleryThumbnails(db, storage, item.id, copy.key);
          if (!readyAt) throw new Error("Gallery item no longer eligible");
          summary.succeeded++;
        } catch {
          summary.failed++;
          summary.failedIds.push(item.id);
        }
      }
    }));
    afterId = items.at(-1)!.id;
  }

  return summary;
}

function normalizeValue(value: DatabaseValue): string | number | Buffer | null {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

function postgresPlaceholders(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

function createScriptDatabase(options: { dataDir: string; databaseUrl?: string; concurrency: number; dryRun: boolean }): AppDatabase {
  if (options.databaseUrl) {
    const remote = postgres(options.databaseUrl, { max: options.concurrency, prepare: false });
    const makeExecutor = (client: ReturnType<typeof postgres> | postgres.TransactionSql): DatabaseExecutor => ({
      query: async <T>(sql: string, params: DatabaseValue[] = []) =>
        await client.unsafe(postgresPlaceholders(sql), params.map(normalizeValue) as postgres.ParameterOrJSON<never>[]) as T[],
      queryOne: async <T>(sql: string, params: DatabaseValue[] = []) => {
        const rows = await client.unsafe(postgresPlaceholders(sql), params.map(normalizeValue) as postgres.ParameterOrJSON<never>[]) as T[];
        return rows[0];
      },
      execute: async (sql: string, params: DatabaseValue[] = []) => {
        const result = await client.unsafe(postgresPlaceholders(sql), params.map(normalizeValue) as postgres.ParameterOrJSON<never>[]) as { count?: number };
        return Number(result.count ?? 0);
      }
    });
    const executor = makeExecutor(remote);
    return {
      ...executor,
      dialect: "postgres",
      dataDir: options.dataDir,
      startupMetadata: {},
      transaction: async <T>(work: (tx: DatabaseExecutor) => Promise<T>) =>
        remote.begin(async (txClient) => work(makeExecutor(txClient))) as Promise<T>,
      bootstrap: async () => {},
      close: async () => { await remote.end({ timeout: 5 }); }
    };
  }

  const local = new Database(path.join(options.dataDir, "paintopia.sqlite"), { readonly: options.dryRun, fileMustExist: true });
  const executor: DatabaseExecutor = {
    query: async <T>(sql: string, params: DatabaseValue[] = []) =>
      local.prepare(sql).all(...params.map(normalizeValue)) as T[],
    queryOne: async <T>(sql: string, params: DatabaseValue[] = []) =>
      local.prepare(sql).get(...params.map(normalizeValue)) as T | undefined,
    execute: async (sql: string, params: DatabaseValue[] = []) =>
      local.prepare(sql).run(...params.map(normalizeValue)).changes
  };
  let transactionTail: Promise<void> = Promise.resolve();
  return {
    query: async (sql, params) => { await transactionTail; return executor.query(sql, params); },
    queryOne: async (sql, params) => { await transactionTail; return executor.queryOne(sql, params); },
    execute: async (sql, params) => { await transactionTail; return executor.execute(sql, params); },
    dialect: "sqlite",
    dataDir: options.dataDir,
    startupMetadata: {},
    transaction: async <T>(work: (tx: DatabaseExecutor) => Promise<T>) => {
      const previous = transactionTail;
      let release!: () => void;
      transactionTail = new Promise<void>(resolve => { release = resolve; });
      await previous;
      try {
        local.exec("BEGIN IMMEDIATE");
        const result = await work(executor);
        local.exec("COMMIT");
        return result;
      } catch (error) {
        if (local.inTransaction) local.exec("ROLLBACK");
        throw error;
      } finally { release(); }
    },
    bootstrap: async () => {},
    close: async () => { local.close(); }
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      "data-dir": { type: "string" },
      postgres: { type: "boolean" },
      r2: { type: "boolean" },
      "dry-run": { type: "boolean" },
      concurrency: { type: "string", default: "2" }
    }
  });
  const concurrency = z.coerce.number().int().min(1).max(MAX_CONCURRENCY).parse(values.concurrency);
  if (!values.postgres && !values["data-dir"]) {
    throw new Error("Specify --data-dir for SQLite or --postgres for DATABASE_URL");
  }
  const dataDir = path.resolve(values["data-dir"] ?? ".");
  const dryRun = values["dry-run"] ?? false;
  // Use injected environment only; never load .env or run application migrations/seeds.
  const databaseUrl = values.postgres ? z.string().min(1).parse(process.env.DATABASE_URL) : undefined;
  const r2 = values.r2 ? z.object({
    accountId: z.string().min(1),
    accessKeyId: z.string().min(1),
    secretAccessKey: z.string().min(1),
    bucket: z.string().min(1)
  }).parse({
    accountId: process.env.PAINTOPIA_R2_ACCOUNT_ID,
    accessKeyId: process.env.PAINTOPIA_R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.PAINTOPIA_R2_SECRET_ACCESS_KEY,
    bucket: process.env.PAINTOPIA_R2_BUCKET
  }) : undefined;

  const db = createScriptDatabase({ dataDir, databaseUrl, concurrency, dryRun });
  try {
    const summary = await backfillGalleryThumbnails(db, createAssetStorage(dataDir, r2), { concurrency, dryRun });
    process.stdout.write(JSON.stringify({ dryRun, ...summary }) + "\n");
    if (summary.failed > 0) process.exitCode = 1;
  } finally {
    await db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`Gallery thumbnail backfill failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

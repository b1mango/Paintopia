import { AsyncLocalStorage } from "node:async_hooks";

export type BootTiming = {
  moduleLoadMs: number;
  dbInitMs: number;
  createServerMs: number;
  bootMs: number;
};

export type RequestTimingStore = {
  startMs: number;
  dbMs: number;
  isCold: boolean;
};

const requestTimingStorage = new AsyncLocalStorage<RequestTimingStore>();

export function runWithRequestTiming<T>(store: RequestTimingStore, work: () => T): T {
  return requestTimingStorage.run(store, work);
}

export function recordDbDuration(durationMs: number): void {
  const store = requestTimingStorage.getStore();
  if (store) {
    store.dbMs += durationMs;
  }
}

export function roundTimingMs(ms: number): number {
  return Math.max(0, Math.round(ms * 10) / 10);
}

export function formatServerTiming(boot: BootTiming, store: RequestTimingStore, appMs: number): string {
  const entries: string[] = [];
  if (store.isCold) {
    entries.push(`boot;dur=${roundTimingMs(boot.bootMs)}`);
    entries.push(`db-init;dur=${roundTimingMs(boot.dbInitMs)}`);
    entries.push('cold;desc="1"');
  }
  entries.push(`db;dur=${roundTimingMs(store.dbMs)}`);
  entries.push(`app;dur=${roundTimingMs(appMs)}`);
  return entries.join(", ");
}

/**
 * Extract only the cloud/region segment (e.g. "aws-ap-southeast-1") from a Postgres URL.
 * Never returns the endpoint ID, full hostname, username, or password.
 */
export function extractDbRegion(databaseUrl?: string): string | null {
  if (!databaseUrl) return null;
  let hostname: string;
  try {
    hostname = new URL(databaseUrl).hostname.toLowerCase();
  } catch {
    return "unknown";
  }
  const neonMatch = hostname.match(/(?:^|\.)([a-z]{2}-[a-z]+-\d)\.(aws|azure|gcp)\./);
  if (neonMatch) {
    return `${neonMatch[2]}-${neonMatch[1]}`;
  }
  const prefixedMatch = hostname.match(/(?:^|[.-])(aws|azure|gcp)-(?:\d+-)?([a-z]{2}-[a-z]+-\d)(?:$|[.-])/);
  if (prefixedMatch) {
    return `${prefixedMatch[1]}-${prefixedMatch[2]}`;
  }
  const regionOnlyMatch = hostname.match(/(?:^|[.-])([a-z]{2}-(?:north|south|east|west|central|northeast|northwest|southeast|southwest)-\d)(?:$|[.-])/);
  if (regionOnlyMatch) {
    return regionOnlyMatch[1];
  }
  return "unknown";
}

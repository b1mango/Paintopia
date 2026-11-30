import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../src/createServer.js";
import type { AppDatabase } from "../src/db/database.js";
import { extractDbRegion } from "../src/server/timing.js";
import { createSession } from "../src/services/authService.js";

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function parseServerTiming(header: string): Record<string, { dur?: number; desc?: string }> {
  const entries: Record<string, { dur?: number; desc?: string }> = {};
  for (const part of header.split(",")) {
    const tokens = part.trim().split(";").map((item) => item.trim());
    const name = tokens[0];
    if (!name) continue;
    const entry: { dur?: number; desc?: string } = {};
    for (const param of tokens.slice(1)) {
      const [key, value] = param.split("=");
      if (key === "dur") entry.dur = Number(value);
      if (key === "desc") entry.desc = value?.replace(/^"|"$/g, "");
    }
    entries[name] = entry;
  }
  return entries;
}

describe("Server-Timing and cold-start instrumentation", () => {
  it("reports cold boot timings only on the first request, exposes Server-Timing to CORS, and suppresses cold-start log in test env", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "paintopia-timing-"));
    dirs.push(dataDir);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    const app = await createServer({
      dataDir,
      bootstrapEmail: "admin@paintopia.local",
      bootstrapPassword: "test-password",
      webOrigin: "https://paintopia.b1mango.cc",
      sessionSecret: "test-secret",
      moduleLoadMs: 42.3
    });

    try {
      expect(infoSpy).not.toHaveBeenCalled();

      const first = await app.inject({
        method: "GET",
        url: "/api/health",
        headers: { origin: "https://paintopia.b1mango.cc" }
      });
      expect(first.statusCode).toBe(200);
      expect(first.headers["timing-allow-origin"]).toBe("https://paintopia.b1mango.cc");
      expect(String(first.headers["access-control-expose-headers"] ?? "")).toContain("Server-Timing");

      const firstTiming = parseServerTiming(String(first.headers["server-timing"] ?? ""));
      expect(firstTiming.boot?.dur).toBeGreaterThanOrEqual(42.3);
      expect(firstTiming["db-init"]?.dur).toBeGreaterThanOrEqual(0);
      expect(firstTiming.cold?.desc).toBe("1");
      expect(firstTiming.db?.dur).toBe(0);
      expect(firstTiming.app?.dur).toBeGreaterThanOrEqual(0);

      const second = await app.inject({
        method: "GET",
        url: "/api/health",
        headers: { origin: "https://paintopia.b1mango.cc" }
      });
      expect(second.statusCode).toBe(200);
      const secondTiming = parseServerTiming(String(second.headers["server-timing"] ?? ""));
      expect(secondTiming.boot).toBeUndefined();
      expect(secondTiming["db-init"]).toBeUndefined();
      expect(secondTiming.cold).toBeUndefined();
      expect(secondTiming.db?.dur).toBe(0);
      expect(secondTiming.app?.dur).toBeGreaterThanOrEqual(0);
    } finally {
      await app.close();
    }
  });

  it("logs structured api.cold_start metrics outside the test environment", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "paintopia-timing-log-"));
    dirs.push(dataDir);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "");
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    const app = await createServer({
      dataDir,
      bootstrapEmail: "admin@paintopia.local",
      bootstrapPassword: "test-password",
      webOrigin: "https://paintopia.b1mango.cc",
      sessionSecret: "test-secret",
      moduleLoadMs: 42.3
    });

    try {
      const coldLogCall = infoSpy.mock.calls.find(([line]) => typeof line === "string" && line.includes('"api.cold_start"'));
      expect(coldLogCall).toBeDefined();
      const coldLog = JSON.parse(coldLogCall![0] as string) as Record<string, unknown>;
      expect(coldLog).toMatchObject({
        event: "api.cold_start",
        moduleLoadMs: 42.3,
        dbDialect: "sqlite",
        dbRegion: null
      });
      expect(typeof coldLog.dbInitMs).toBe("number");
      expect(typeof coldLog.createServerMs).toBe("number");
      expect(typeof coldLog.bootMs).toBe("number");
      expect(coldLog.bootMs as number).toBeGreaterThanOrEqual(42.3);
    } finally {
      await app.close();
    }
  });

  it("accumulates per-request DB duration without leaking across concurrent requests", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "paintopia-timing-db-"));
    dirs.push(dataDir);
    vi.spyOn(console, "info").mockImplementation(() => {});

    const app = await createServer({
      dataDir,
      bootstrapEmail: "admin@paintopia.local",
      bootstrapPassword: "test-password",
      webOrigin: "http://localhost:5173",
      sessionSecret: "test-secret"
    });

    try {
      const db = (app as unknown as { paintopiaDb: AppDatabase }).paintopiaDb;
      const admin = await db.queryOne<{ id: string }>("SELECT id FROM users WHERE email = ?", ["admin@paintopia.local"]);
      const sessionId = await createSession(db, admin!.id);

      // Consume the cold request first.
      await app.inject({ method: "GET", url: "/api/health" });

      // Artificially hold one DB query for ~15ms while a concurrent /api/health runs without DB access.
      const rawPrepare = db.sqlite!.raw.prepare.bind(db.sqlite!.raw);
      vi.spyOn(db.sqlite!.raw, "prepare").mockImplementation(((sql: string) => {
        const stmt = rawPrepare(sql);
        if (sql.includes("FROM sessions")) {
          const originalGet = stmt.get.bind(stmt);
          stmt.get = ((...args: unknown[]) => {
            const until = performance.now() + 15;
            while (performance.now() < until) { /* busy wait to guarantee measurable db duration */ }
            return originalGet(...args);
          }) as typeof stmt.get;
        }
        return stmt;
      }) as typeof rawPrepare);

      const [meRes, healthRes] = await Promise.all([
        app.inject({
          method: "GET",
          url: "/api/auth/me",
          headers: { cookie: `paintopia_session=${sessionId}` }
        }),
        app.inject({ method: "GET", url: "/api/health" })
      ]);

      expect(meRes.statusCode).toBe(200);
      expect(healthRes.statusCode).toBe(200);

      const meTiming = parseServerTiming(String(meRes.headers["server-timing"] ?? ""));
      const healthTiming = parseServerTiming(String(healthRes.headers["server-timing"] ?? ""));

      expect(meTiming.db?.dur).toBeGreaterThanOrEqual(10);
      expect(meTiming.app?.dur).toBeGreaterThanOrEqual(meTiming.db!.dur!);
      expect(healthTiming.db?.dur).toBe(0);
    } finally {
      await app.close();
    }
  });

  it("extracts only the cloud region segment from database URLs without leaking hostnames or credentials", () => {
    const neonUrl = "postgres://dbuser:super-secret-pass@ep-cool-morning-a1b2c3d4-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require";
    const region = extractDbRegion(neonUrl);
    expect(region).toBe("aws-ap-southeast-1");
    expect(region).not.toContain("ep-cool-morning");
    expect(region).not.toContain("dbuser");
    expect(region).not.toContain("super-secret-pass");

    expect(extractDbRegion("postgres://u:p@ep-abc.c-2.us-east-1.aws.neon.tech/db")).toBe("aws-us-east-1");
    expect(extractDbRegion("postgres://u:p@aws-ap-southeast-1.neon.tech/db")).toBe("aws-ap-southeast-1");
    expect(extractDbRegion("postgres://u:p@private-db.internal/db")).toBe("unknown");
    expect(extractDbRegion(undefined)).toBeNull();
  });
});

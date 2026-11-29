import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../src/createServer.js";
import type { AppDatabase } from "../src/db/database.js";
import * as repo from "../src/db/repository.js";
import { pngFixture } from "./imageFixtures.js";

let tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

describe("public deployment safeguards", () => {
  it("blocks obfuscated prohibited terms before a provider is called", async () => {
    const { app, cookie } = await createAuthenticatedApp();
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/generate",
        headers: { cookie },
        payload: {
          prompt: "儿 童---色 情内容",
          params: {}
        }
      });

      expect(response.statusCode).toBe(422);
      expect(response.json().error).toContain("不允许");
      const appDb = (app as unknown as { paintopiaDb: AppDatabase }).paintopiaDb;
      expect(await appDb.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM generation_jobs"))
        .toMatchObject({ count: 0 });
    } finally {
      await app.close();
    }
  });

  it("enforces the combined 16-image edit limit", async () => {
    const { app, cookie } = await createAuthenticatedApp();
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/generate/edit",
        headers: { cookie },
        payload: {
          prompt: "combine references",
          params: {},
          assetIds: Array.from({ length: 8 }, (_value, index) => "asset-" + index),
          transientAssetIds: Array.from({ length: 9 }, (_value, index) => "upload-" + index)
        }
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBe("参考图最多 16 张");

      const boundaryResponse = await app.inject({
        method: "POST",
        url: "/api/generate/edit",
        headers: { cookie },
        payload: {
          prompt: "combine references",
          params: {},
          assetIds: Array.from({ length: 16 }, (_value, index) => "missing-" + index),
          transientAssetIds: []
        }
      });
      expect(boundaryResponse.statusCode).toBe(404);
      expect(boundaryResponse.json().error).toBe("参考资产不存在");
    } finally {
      await app.close();
    }
  });

  it("uses an atomic persisted rate-limit counter", async () => {
    const { app } = await createAuthenticatedApp();
    try {
      const appDb = (app as unknown as { paintopiaDb: AppDatabase }).paintopiaDb;
      expect(await repo.consumeRateLimit(appDb, "test:user", 2, 60_000)).toBe(true);
      expect(await repo.consumeRateLimit(appDb, "test:user", 2, 60_000)).toBe(true);
      expect(await repo.consumeRateLimit(appDb, "test:user", 2, 60_000)).toBe(false);
    } finally {
      await app.close();
    }
  });

  it.each([
    { ids: Array.from({ length: 17 }, (_, index) => `asset-${index}`), upload: false, error: "参考图最多 16 张" },
    { ids: Array.from({ length: 16 }, (_, index) => `asset-${index}`), upload: true, error: "参考图最多 16 张" },
    { ids: ["same", "same"], upload: false, error: "参考图不能重复选择" }
  ])("rejects multipart reference counts and duplicates before any asset lookup: $error", async ({ ids, upload, error }) => {
    const { app, cookie } = await createAuthenticatedApp();
    const findAsset = vi.spyOn(repo, "findAsset");
    try {
      const body = Buffer.concat([
        Buffer.from(`--edit\r\nContent-Disposition: form-data; name="prompt"\r\n\r\nreference\r\n--edit\r\nContent-Disposition: form-data; name="assetIds"\r\n\r\n${ids.join(",")}\r\n`),
        ...(upload ? [Buffer.from('--edit\r\nContent-Disposition: form-data; name="image"; filename="ref.png"\r\nContent-Type: image/png\r\n\r\n'), await pngFixture(), Buffer.from("\r\n")] : []),
        Buffer.from("--edit--\r\n")
      ]);
      const response = await app.inject({ method: "POST", url: "/api/generate/edit", headers: { cookie, "content-type": "multipart/form-data; boundary=edit" }, payload: body });
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBe(error);
      expect(findAsset).not.toHaveBeenCalled();
    } finally { findAsset.mockRestore(); await app.close(); }
  });

  it("rejects a direct multipart file whose bytes are not an image", async () => {
    const { app, cookie } = await createAuthenticatedApp();
    try {
      const response = await app.inject({ method: "POST", url: "/api/generate/edit", headers: { cookie, "content-type": "multipart/form-data; boundary=edit" },
        payload: '--edit\r\nContent-Disposition: form-data; name="image"; filename="ref.png"\r\nContent-Type: image/png\r\n\r\nnot an image\r\n--edit--\r\n' });
      expect(response.statusCode).toBe(415);
    } finally { await app.close(); }
  });

  it("applies an account login limit across different clients and email casing", async () => {
    const { app } = await createAuthenticatedApp();
    try {
      for (let index = 0; index <= 20; index++) {
        const response = await app.inject({ method: "POST", url: "/api/auth/login", remoteAddress: `192.0.2.${index + 1}`,
          payload: { email: index % 2 === 0 ? "ABSENT@example.test" : "absent@example.test", password: "incorrect" } });
        expect(response.statusCode).toBe(index === 20 ? 429 : 401);
      }
      const response = await app.inject({ method: "POST", url: "/api/auth/login", remoteAddress: "192.0.2.21",
        payload: { email: "unrelated@example.test", password: "incorrect" } });
      expect(response.statusCode).toBe(401);
    } finally { await app.close(); }
  });

  it("returns a stable response for unhandled server errors", async () => {
    const { app, cookie } = await createAuthenticatedApp();
    const db = (app as unknown as { paintopiaDb: AppDatabase }).paintopiaDb;
    const query = db.query.bind(db);
    const marker = "private-internal-diagnostic";
    const failing = vi.spyOn(db, "query").mockImplementation((sql, params) => {
      if (sql.includes("FROM assets")) return Promise.reject(new Error(marker));
      return query(sql, params);
    });
    try {
      const response = await app.inject({ url: "/api/assets", headers: { cookie } });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toMatchObject({ code: "INTERNAL_ERROR", requestId: response.headers["x-request-id"] });
      expect(response.body).not.toContain(marker);
    } finally { failing.mockRestore(); await app.close(); }
  });
});

async function createAuthenticatedApp() {
  const dataDir = await mkdtemp(path.join(tmpdir(), "paintopia-security-"));
  tempDirs.push(dataDir);
  const app = await createServer({
    dataDir,
    bootstrapEmail: "admin@paintopia.local",
    bootstrapPassword: "paintopia123",
    webOrigin: "http://localhost:5173",
    sessionSecret: "test-secret"
  });
  const login = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: {
      email: "admin@paintopia.local",
      password: "paintopia123"
    }
  });
  const setCookie = login.headers["set-cookie"];
  return {
    app,
    cookie: Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)
  };
}

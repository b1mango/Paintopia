import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { lookup } from "node:dns/promises";
import { get } from "node:https";
import { beforeEach, expect, it, vi } from "vitest";
import { createAppDatabase } from "../src/db/database.js";
import { downloadGeneratedImage, MAX_GENERATED_IMAGE_BYTES } from "../src/services/generatedImageDownload.js";
import { persistGeneratedImages } from "../src/services/imageGeneration.js";
import { createAssetStorage } from "../src/services/assetStorage.js";
import { pngFixture } from "./imageFixtures.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));
vi.mock("node:https", () => ({ get: vi.fn() }));

const resolveHost = vi.mocked(lookup as (hostname: string, options: { all: true }) => Promise<import("node:dns").LookupAddress[]>);
const httpsGet = vi.mocked(get);
type HttpsGet = (url: URL, options: import("node:https").RequestOptions, onResponse: (response: import("node:http").IncomingMessage) => void) => import("node:http").ClientRequest;

beforeEach(() => {
  vi.resetAllMocks();
  resolveHost.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
});

function respond(statusCode: number, chunks: Buffer[]) {
  const response = Object.assign(Readable.from(chunks), { statusCode, headers: {} });
  const fakeGet: HttpsGet = (_url, _options, onResponse) => {
    onResponse(response as unknown as import("node:http").IncomingMessage);
    return new EventEmitter() as import("node:http").ClientRequest;
  };
  httpsGet.mockImplementation(fakeGet as typeof get);
  return response;
}

it("rejects non-HTTPS URLs and mixed DNS answers that include a non-public address before connecting", async () => {
  await expect(downloadGeneratedImage("http://images.example.test/image.png")).rejects.toThrow("Invalid image download URL");
  expect(resolveHost).not.toHaveBeenCalled();
  resolveHost.mockResolvedValue([{ address: "93.184.216.34", family: 4 }, { address: "fd00::1", family: 6 }]);
  await expect(downloadGeneratedImage("https://images.example.test/image.png")).rejects.toThrow("not public");
  expect(httpsGet).not.toHaveBeenCalled();
});

it("pins the connection to a validated DNS answer while keeping the HTTPS hostname", async () => {
  const bytes = await pngFixture();
  respond(200, [bytes]);
  await expect(downloadGeneratedImage("https://images.example.test/image.png")).resolves.toEqual(bytes);
  const [url, options] = httpsGet.mock.calls[0] as unknown as Parameters<HttpsGet>;
  expect(url.hostname).toBe("images.example.test");
  const callback = vi.fn();
  options.lookup!(url.hostname, { family: 4 }, callback);
  expect(callback).toHaveBeenCalledWith(null, "93.184.216.34", 4);
});

it("does not follow redirects and aborts an oversized streaming response", async () => {
  const redirect = respond(302, []);
  await expect(downloadGeneratedImage("https://images.example.test/image.png")).rejects.toThrow("response rejected");
  expect(httpsGet).toHaveBeenCalledTimes(1);
  expect(redirect.destroyed).toBe(true);
  const chunk = Buffer.alloc(1024 * 1024);
  const large = respond(200, Array(MAX_GENERATED_IMAGE_BYTES / chunk.length + 1).fill(chunk));
  await expect(downloadGeneratedImage("https://images.example.test/image.png")).rejects.toThrow("exceeds byte limit");
  expect(large.destroyed).toBe(true);
});

it.each(["connection", "body"] as const)("enforces the total download deadline during %s", async phase => {
  vi.useFakeTimers();
  const response = Object.assign(new Readable({ read() {} }), { statusCode: 200, headers: {} });
  const request = new EventEmitter();
  const destroy = vi.fn((error: Error) => request.emit("error", error));
  const fakeGet: HttpsGet = (_url, _options, onResponse) => {
    if (phase === "body") setTimeout(() => onResponse(response as unknown as import("node:http").IncomingMessage), 45_000);
    return Object.assign(request, { destroy }) as unknown as import("node:http").ClientRequest;
  };
  httpsGet.mockImplementation(fakeGet as typeof get);
  try {
    const result = downloadGeneratedImage("https://images.example.test/image.png");
    const rejected = expect(result).rejects.toThrow("Image download timed out");
    await vi.advanceTimersByTimeAsync(59_999);
    expect(destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(destroy).toHaveBeenCalledOnce();
    if (phase === "body") expect(response.destroyed).toBe(true);
  } finally { vi.useRealTimers(); }
});

it("does not save a corrupt downloaded image and prefers supplied bytes to a URL", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "paintopia-download-"));
  const db = await createAppDatabase({ dataDir, bootstrapEmail: "owner", bootstrapPassword: "test-password" });
  const storage = createAssetStorage(dataDir);
  const put = vi.spyOn(storage, "put");
  try {
    const owner = (await db.queryOne<{ id: string }>("SELECT id FROM users WHERE email = 'owner'"))!;
    await db.execute("INSERT INTO generation_jobs(id,user_id,status,prompt,params_json,created_at,updated_at) VALUES('job',?,'running','test','{}',1,1)", [owner.id]);
    const url = "https://images.example.test/image.png";
    const save = (image: { url: string; b64Json?: string }) => persistGeneratedImages(db, storage, { ownerUserId: owner.id, days: 7 }, owner.id, "job", "test", {}, [image]);
    const bytes = await pngFixture();
    respond(200, [bytes.subarray(0, 24)]);
    await expect(save({ url })).rejects.toThrow("could not be decoded");
    expect(put).not.toHaveBeenCalled();
    httpsGet.mockClear();
    await expect(save({ url, b64Json: bytes.toString("base64") })).resolves.toHaveLength(1);
    expect(httpsGet).not.toHaveBeenCalled();
  } finally { await db.close(); await rm(dataDir, { recursive: true, force: true }); }
});

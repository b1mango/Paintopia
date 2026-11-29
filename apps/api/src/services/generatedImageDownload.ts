import { lookup } from "node:dns/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import { get } from "node:https";
import { BlockList, isIP } from "node:net";

export const MAX_GENERATED_IMAGE_BYTES = 32 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;

const nonPublic = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3]
] as const) nonPublic.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]
] as const) nonPublic.addSubnet(address, prefix, "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export async function downloadGeneratedImage(source: string) {
  const url = new URL(source);
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid image download URL");
  let request: ClientRequest | undefined;
  let response: IncomingMessage | undefined;
  let timedOut = false;
  const timeoutError = new Error("Image download timed out");
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(timeoutError);
      response?.destroy();
      request?.destroy(timeoutError);
    }, DOWNLOAD_TIMEOUT_MS);
  });

  try {
    return await Promise.race([timeout, download()]);
  } finally {
    clearTimeout(timer);
  }

  async function download() {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const family = isIP(host);
    const answers = family ? [{ address: host, family }] : await lookup(host, { all: true });
    if (timedOut) throw timeoutError;
    if (!answers.length || answers.some(({ address, family }) => family === 4
      ? nonPublic.check(address, "ipv4")
      : family !== 6 || !globalV6.check(address, "ipv6") || nonPublic.check(address, "ipv6"))) {
      throw new Error("Image download address is not public");
    }
    const pinned = answers[0]!;
    const body = await new Promise<IncomingMessage>((resolve, reject) => {
      request = get(url, {
        agent: false,
        family: pinned.family,
        lookup: (_hostname, _options, callback) => callback(null, pinned.address, pinned.family)
      }, incoming => {
        response = incoming;
        resolve(incoming);
      }).once("error", reject);
    });
    if (body.statusCode !== 200 || Number(body.headers["content-length"]) > MAX_GENERATED_IMAGE_BYTES) {
      body.destroy();
      throw new Error("Image download response rejected");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of body) {
      size += chunk.byteLength;
      if (size > MAX_GENERATED_IMAGE_BYTES) throw new Error("Generated image exceeds byte limit");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  }
}

import type { S3Client } from "@aws-sdk/client-s3";
import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, stat, unlink, writeFile, copyFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

type S3Module = typeof import("@aws-sdk/client-s3");
type PresignerModule = typeof import("@aws-sdk/s3-request-presigner");

let s3ModulePromise: Promise<S3Module> | null = null;
let presignerModulePromise: Promise<PresignerModule> | null = null;

function loadS3Module(): Promise<S3Module> {
  s3ModulePromise ??= import("@aws-sdk/client-s3");
  return s3ModulePromise;
}

function loadPresignerModule(): Promise<PresignerModule> {
  presignerModulePromise ??= import("@aws-sdk/s3-request-presigner");
  return presignerModulePromise;
}

export type R2StorageConfig = {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
};

export type StoredObjectInfo = {
  sizeBytes: number;
  contentType?: string;
};

export type AssetStorage = {
  backend: "local" | "r2";
  inventory: () => AsyncIterable<string>;
  put: (key: string, bytes: Buffer, contentType: string) => Promise<void>;
  read: (key: string) => Promise<Buffer>;
  readUpload: (key: string, maxBytes: number) => Promise<Buffer | undefined>;
  copy: (sourceKey: string, targetKey: string, contentType?: string) => Promise<void>;
  delete: (key: string) => Promise<void>;
  head: (key: string) => Promise<StoredObjectInfo | undefined>;
  createUploadUrl: (key: string, contentType: string, expiresInSeconds?: number) => Promise<string | null>;
  createDownloadUrl: (
    key: string,
    expiresInSeconds?: number,
    downloadFileName?: string,
    contentType?: string
  ) => Promise<string | null>;
};

export function createAssetStorage(dataDir: string, r2?: R2StorageConfig): AssetStorage {
  return r2 ? createR2Storage(r2) : createLocalStorage(dataDir);
}

function createLocalStorage(dataDir: string): AssetStorage {
  const root = path.resolve(dataDir, "objects");
  const resolveKey = (key: string) => {
    const resolved = path.resolve(root, key);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      throw new Error("Invalid asset storage key");
    }
    return resolved;
  };

  return {
    backend: "local",
    inventory: () => localFiles(root),
    put: async (key, bytes) => {
      const target = resolveKey(key);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, bytes);
    },
    read: (key) => readFile(resolveKey(key)),
    readUpload: async (key, maxBytes) => {
      try {
        return await readLimitedUpload(createReadStream(resolveKey(key), { end: maxBytes }), maxBytes);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    },
    copy: async (sourceKey, targetKey) => {
      const target = resolveKey(targetKey);
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(resolveKey(sourceKey), target);
    },
    delete: async (key) => {
      await unlink(resolveKey(key)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    },
    head: async (key) => {
      try {
        const info = await stat(resolveKey(key));
        return { sizeBytes: info.size };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    createUploadUrl: async () => null,
    createDownloadUrl: async () => null
  };
}

export async function* localFiles(root: string, prefix = ""): AsyncGenerator<string> {
  const entries = await readdir(path.join(root, prefix), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  for (const entry of entries) {
    const key = path.join(prefix, entry.name);
    if (entry.isDirectory()) yield* localFiles(root, key);
    else if (entry.isFile()) yield key;
  }
}

async function readLimitedUpload(body: AsyncIterable<Buffer | Uint8Array>, maxBytes: number) {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > maxBytes) return undefined;
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, total);
}

function createR2Storage(config: R2StorageConfig): AssetStorage {
  let s3ClientPromise: Promise<{ s3: S3Module; client: S3Client }> | null = null;
  const getS3 = () => {
    s3ClientPromise ??= loadS3Module().then((s3) => ({
      s3,
      client: new s3.S3Client({
        region: "auto",
        endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`,
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey
        }
      })
    }));
    return s3ClientPromise;
  };

  return {
    backend: "r2",
    inventory: async function* () {
      const { s3, client } = await getS3();
      let token: string | undefined;
      do {
        const page = await client.send(new s3.ListObjectsV2Command({ Bucket: config.bucket, Prefix: "permanent/", ContinuationToken: token }));
        for (const object of page.Contents ?? []) if (object.Key) yield object.Key;
        token = page.NextContinuationToken;
      } while (token);
    },
    put: async (key, bytes, contentType) => {
      const { s3, client } = await getS3();
      await client.send(new s3.PutObjectCommand({
        Bucket: config.bucket,
        Key: key,
        Body: bytes,
        ContentType: contentType
      }));
    },
    read: async (key) => {
      const { s3, client } = await getS3();
      const result = await client.send(new s3.GetObjectCommand({ Bucket: config.bucket, Key: key }));
      if (!result.Body) throw new Error("Stored image has no response body");
      return Buffer.from(await result.Body.transformToByteArray());
    },
    readUpload: async (key, maxBytes) => {
      const { s3, client } = await getS3();
      try {
        const result = await client.send(new s3.GetObjectCommand({ Bucket: config.bucket, Key: key, Range: `bytes=0-${maxBytes}` }));
        if (!(result.Body instanceof Readable)) throw new Error("Stored image has no readable response body");
        return await readLimitedUpload(result.Body, maxBytes);
      } catch (error) {
        const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (status !== 404 && status !== 416) throw error;
      }
    },
    copy: async (sourceKey, targetKey, contentType) => {
      const { s3, client } = await getS3();
      await client.send(new s3.CopyObjectCommand({
        Bucket: config.bucket,
        Key: targetKey,
        CopySource: encodeURIComponent(`${config.bucket}/${sourceKey}`).replaceAll("%2F", "/"),
        ContentType: contentType,
        MetadataDirective: contentType ? "REPLACE" : "COPY"
      }));
    },
    delete: async (key) => {
      const { s3, client } = await getS3();
      await client.send(new s3.DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
    },
    head: async (key) => {
      const { s3, client } = await getS3();
      try {
        const result = await client.send(new s3.HeadObjectCommand({ Bucket: config.bucket, Key: key }));
        return {
          sizeBytes: Number(result.ContentLength ?? 0),
          contentType: result.ContentType
        };
      } catch (error) {
        const statusCode = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (statusCode === 404) return undefined;
        throw error;
      }
    },
    createUploadUrl: async (key, contentType, expiresInSeconds = 300) => {
      const [{ s3, client }, { getSignedUrl }] = await Promise.all([getS3(), loadPresignerModule()]);
      return getSignedUrl(
        client,
        new s3.PutObjectCommand({
          Bucket: config.bucket,
          Key: key,
          ContentType: contentType
        }),
        { expiresIn: expiresInSeconds }
      );
    },
    createDownloadUrl: async (key, expiresInSeconds = 300, downloadFileName, contentType) => {
      const [{ s3, client }, { getSignedUrl }] = await Promise.all([getS3(), loadPresignerModule()]);
      return getSignedUrl(
        client,
        new s3.GetObjectCommand({
          Bucket: config.bucket,
          Key: key,
          ResponseContentType: contentType,
          ResponseContentDisposition: downloadFileName
            ? 'attachment; filename="' + downloadFileName.replace(/[^A-Za-z0-9._-]/g, "_") + '"'
            : undefined
        }),
        { expiresIn: expiresInSeconds }
      );
    }
  };
}

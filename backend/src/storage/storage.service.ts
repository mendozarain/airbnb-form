import { Storage, type File } from "@google-cloud/storage";
import { Injectable } from "@nestjs/common";
import { Readable } from "node:stream";
import { requiredEnv } from "../config/env.js";

type PutOptions = {
  contentType?: string;
  metadata?: Record<string, string>;
};

export type StoredObject = {
  Body: Readable;
  ContentType?: string;
  ContentLength?: number;
};

@Injectable()
export class StorageService {
  private readonly bucketName =
    process.env.GCS_BUCKET?.trim() || process.env.S3_BUCKET?.trim() || requiredEnv("GCS_BUCKET");
  private readonly storage = new Storage();

  private file(key: string): File {
    return this.storage.bucket(this.bucketName).file(normalizeKey(key));
  }

  async put(key: string, body: Buffer | Uint8Array | string | Readable, options: PutOptions = {}) {
    const file = this.file(key);
    const metadata = {
      ...(options.contentType ? { contentType: options.contentType } : {}),
      ...(options.metadata ? { metadata: options.metadata } : {})
    };
    if (body instanceof Readable) {
      await new Promise<void>((resolve, reject) => {
        const writeStream = file.createWriteStream({ resumable: false, metadata });
        body.on("error", reject);
        writeStream.on("error", reject);
        writeStream.on("finish", () => resolve());
        body.pipe(writeStream);
      });
      return;
    }
    const buf = typeof body === "string" ? Buffer.from(body) : Buffer.from(body);
    await file.save(buf, { resumable: false, metadata });
  }

  async get(key: string): Promise<StoredObject | null> {
    const meta = await this.head(key);
    if (!meta) return null;
    return {
      Body: this.file(key).createReadStream(),
      ContentType: meta.contentType,
      ContentLength: meta.size
    };
  }

  async getBytes(key: string): Promise<Buffer | null> {
    try {
      const [bytes] = await this.file(key).download();
      return bytes;
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async getJson<T>(key: string): Promise<T | null> {
    const bytes = await this.getBytes(key);
    return bytes ? (JSON.parse(bytes.toString("utf8")) as T) : null;
  }

  async head(key: string) {
    try {
      const [meta] = await this.file(key).getMetadata();
      return {
        size: Number(meta.size ?? 0),
        contentType: typeof meta.contentType === "string" ? meta.contentType : undefined,
        metadata: normalizeMetadata(meta.metadata as Record<string, string> | undefined),
        lastModified: typeof meta.updated === "string" ? new Date(meta.updated) : undefined
      };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async delete(key: string) {
    await this.file(key).delete({ ignoreNotFound: true });
  }

  async list(prefix: string, cursor?: string) {
    const [files, nextQuery] = await this.storage.bucket(this.bucketName).getFiles({
      prefix,
      pageToken: cursor,
      maxResults: 1000,
      autoPaginate: false
    });

    return {
      objects: files.map((item) => ({
        key: item.name,
        size: Number(item.metadata?.size ?? 0),
        lastModified:
          typeof item.metadata?.updated === "string" ? new Date(item.metadata.updated) : new Date(0)
      })),
      nextCursor: (nextQuery as { pageToken?: string } | undefined)?.pageToken
    };
  }

  presignPutHeaders(options: { contentType: string; metadata?: Record<string, string> }) {
    const headers: Record<string, string> = { "Content-Type": options.contentType };
    for (const [k, v] of Object.entries(options.metadata ?? {})) {
      if (v !== undefined) headers[`x-goog-meta-${k.toLowerCase()}`] = v;
    }
    return headers;
  }

  async presignPut(
    key: string,
    options: {
      contentType: string;
      contentLength: number;
      metadata?: Record<string, string>;
      expiresInSeconds?: number;
    }
  ) {
    const extensionHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.metadata ?? {})) {
      if (v !== undefined) extensionHeaders[`x-goog-meta-${k.toLowerCase()}`] = v;
    }
    const [url] = await this.file(key).getSignedUrl({
      version: "v4",
      action: "write",
      expires: Date.now() + (options.expiresInSeconds ?? 300) * 1000,
      contentType: options.contentType,
      ...(Object.keys(extensionHeaders).length ? { extensionHeaders } : {})
    });
    return url;
  }

  async presignGet(
    key: string,
    options: { filename?: string; contentType?: string; expiresInSeconds?: number } = {}
  ) {
    const [url] = await this.file(key).getSignedUrl({
      version: "v4",
      action: "read",
      expires: Date.now() + (options.expiresInSeconds ?? 120) * 1000,
      responseType: options.contentType,
      responseDisposition: options.filename
        ? `inline; filename="${options.filename.replace(/["\\\r\n]/g, "_")}"`
        : undefined
    });
    return url;
  }

  nodeStream(object: StoredObject) {
    if (!object.Body) throw new Error("Stored object has no body");
    return object.Body;
  }
}

function normalizeKey(key: string) {
  const value = key.replace(/^\/+/, "");
  if (!value || value.split("/").includes("..")) throw new Error("Invalid storage key");
  return value;
}

function normalizeMetadata(metadata?: Record<string, string>): Record<string, string> {
  if (!metadata) return {};
  const entries = Object.fromEntries(
    Object.entries(metadata).map(([k, v]) => [k, String(v)])
  );
  return {
    ...entries,
    originalName: entries.originalName ?? entries.originalname,
    savedAt: entries.savedAt ?? entries.savedat,
    checkedAt: entries.checkedAt ?? entries.checkedat
  };
}

function isNotFound(error: unknown) {
  const value = error as { code?: number | string; status?: number };
  return value?.code === 404 || value?.code === "ENOENT" || value?.status === 404;
}

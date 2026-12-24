import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { Config } from "./config";

export const S3_DEADLINE_MS = 90_000;
export const S3_CLEANUP_TIMEOUT_MS = 15_000;
export const LIST_PAGE_SIZE = 1000;
export const DELETE_BATCH_SIZE = 1000;
const VERSIONING_CACHE_MS = 5 * 60 * 1000;
const DOWNLOAD_URL_SECONDS = 60;

export interface ObjectVersion {
  Key: string;
  VersionId: string;
}

export interface BatchResult {
  failed: Array<{ versionId: string; code: string }>;
  requestId?: string;
}

export type VersioningCheck = { ok: true } | { ok: false; status: string };

export function createS3Client(config: Pick<Config, "awsRegion" | "s3Endpoint">): S3Client {
  return new S3Client({
    region: config.awsRegion,
    // MinIO only, production leaves S3_ENDPOINT empty
    ...(config.s3Endpoint !== "" ? { endpoint: config.s3Endpoint, forcePathStyle: true } : {}),
    requestHandler: { connectionTimeout: 5_000, requestTimeout: 30_000 },
  });
}

export function isValidVersionId(value: unknown): value is string {
  // a Suspended bucket answers with the text "null"
  return typeof value === "string" && value.trim() !== "" && value.trim() !== "null";
}

export function awsErrorFields(err: unknown): Record<string, unknown> {
  const e = err as { name?: unknown; Code?: unknown; $metadata?: { httpStatusCode?: unknown; requestId?: unknown } };
  return {
    awsError: e?.name,
    awsCode: e?.Code,
    httpStatus: e?.$metadata?.httpStatusCode,
    requestId: e?.$metadata?.requestId,
  };
}

export function createStorage(config: Pick<Config, "awsRegion" | "s3Endpoint" | "s3Bucket">) {
  const client = createS3Client(config);
  const bucket = config.s3Bucket;
  let enabledUntil = 0;

  // only an Enabled answer is cached, so a fixed bucket is noticed straight away
  async function checkVersioning(signal?: AbortSignal): Promise<VersioningCheck> {
    if (Date.now() < enabledUntil) return { ok: true };
    try {
      const out = await client.send(new GetBucketVersioningCommand({ Bucket: bucket }), { abortSignal: signal });
      if (out.Status === "Enabled") {
        enabledUntil = Date.now() + VERSIONING_CACHE_MS;
        return { ok: true };
      }
      return { ok: false, status: out.Status ?? "NeverEnabled" };
    } catch (err) {
      return { ok: false, status: `CheckFailed:${String((err as { name?: unknown })?.name)}` };
    }
  }

  async function putObject(key: string, body: Buffer, contentType: string, signal: AbortSignal): Promise<unknown> {
    const out = await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        ServerSideEncryption: "AES256",
      }),
      { abortSignal: signal },
    );
    return out.VersionId;
  }

  async function deleteVersion(key: string, versionId: string, signal: AbortSignal): Promise<void> {
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId }), {
      abortSignal: signal,
    });
  }

  // every version and delete marker of exactly this key, all pages
  async function listAllVersions(key: string, signal: AbortSignal, pageSize = LIST_PAGE_SIZE): Promise<ObjectVersion[]> {
    const found: ObjectVersion[] = [];
    let keyMarker: string | undefined;
    let versionIdMarker: string | undefined;
    for (;;) {
      const page = await client.send(
        new ListObjectVersionsCommand({
          Bucket: bucket,
          Prefix: key,
          MaxKeys: pageSize,
          KeyMarker: keyMarker,
          VersionIdMarker: versionIdMarker,
        }),
        { abortSignal: signal },
      );
      for (const entry of [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]) {
        if (entry.Key === key && entry.VersionId !== undefined) {
          found.push({ Key: entry.Key, VersionId: entry.VersionId });
        }
      }
      if (!page.IsTruncated) return found;
      keyMarker = page.NextKeyMarker;
      versionIdMarker = page.NextVersionIdMarker;
    }
  }

  // a 200 answer can still list per-item errors, so the caller must check failed
  async function deleteBatch(entries: ObjectVersion[], signal: AbortSignal): Promise<BatchResult> {
    if (entries.length === 0 || entries.length > DELETE_BATCH_SIZE) {
      throw new Error(`a batch must hold 1 to ${DELETE_BATCH_SIZE} versions`);
    }
    const out = await client.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: entries.map((e) => ({ Key: e.Key, VersionId: e.VersionId })), Quiet: true },
      }),
      { abortSignal: signal },
    );
    const failed = (out.Errors ?? [])
      .filter((e) => e.Code !== "NoSuchVersion" && e.Code !== "NoSuchKey")
      .map((e) => ({ versionId: String(e.VersionId), code: String(e.Code) }));
    return { failed, requestId: out.$metadata.requestId };
  }

  async function versionExists(key: string, versionId: string): Promise<boolean> {
    try {
      await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId }), {
        abortSignal: AbortSignal.timeout(S3_CLEANUP_TIMEOUT_MS),
      });
      return true;
    } catch (err) {
      if ((err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return false;
      throw err;
    }
  }

  async function signDownload(key: string, versionId: string, contentDisposition: string): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      VersionId: versionId,
      ResponseContentDisposition: contentDisposition,
    });
    return getSignedUrl(client, command, { expiresIn: DOWNLOAD_URL_SECONDS });
  }

  return { bucket, checkVersioning, putObject, deleteVersion, deleteBatch, listAllVersions, versionExists, signDownload };
}

export type Storage = ReturnType<typeof createStorage>;

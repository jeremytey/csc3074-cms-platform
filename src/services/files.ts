import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { File, FileVersion, Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "../db";
import { logger } from "../logger";
import { AppError } from "../middleware/errors";
import {
  DELETE_BATCH_SIZE,
  LIST_PAGE_SIZE,
  S3_CLEANUP_TIMEOUT_MS,
  S3_DEADLINE_MS,
  awsErrorFields,
  isValidVersionId,
} from "../s3";
import type { ObjectVersion, Storage } from "../s3";
import { getAccess, isUuid } from "./access";
import { withFileLock } from "./fileLock";

export interface NewUpload {
  userId: string;
  originalName: string;
  contentType: string;
  tempPath: string;
  sizeBytes: number;
}

const STORE_FAILED = "The file could not be stored. Please try again.";

export function cleanFileName(name: string): string {
  const base = path.basename(name.replace(/\\/g, "/"));
  return base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 255);
}

function cleanupSignal(): AbortSignal {
  return AbortSignal.timeout(S3_CLEANUP_TIMEOUT_MS);
}

export async function removeVersion(storage: Storage, fileId: string, key: string, versionId: string): Promise<void> {
  try {
    await storage.deleteVersion(key, versionId, cleanupSignal());
  } catch (err) {
    logger.error("ORPHAN_S3_VERSION", { fileId, key, versionId, ...awsErrorFields(err) });
    throw new AppError(500, "CLEANUP_FAILED", STORE_FAILED);
  }
}

// only safe for a first upload: the key is brand new and nobody else can be writing to it
async function removeAllVersionsOfNewKey(storage: Storage, fileId: string, key: string): Promise<void> {
  try {
    const versions = await storage.listAllVersions(key, cleanupSignal());
    for (const v of versions) await storage.deleteVersion(key, v.VersionId, cleanupSignal());
  } catch (err) {
    logger.error("ORPHAN_S3_OBJECT_UNKNOWN_VERSION", { fileId, key, ...awsErrorFields(err) });
    throw new AppError(500, "CLEANUP_FAILED", STORE_FAILED);
  }
}

// the commit reported an error, but it may still have worked, so ask RDS before deleting anything
export async function resolveFailedCommit(
  storage: Storage,
  fileId: string,
  key: string,
  versionId: string,
  db: PrismaClient = prisma,
): Promise<"committed" | "removed"> {
  let committed: boolean;
  try {
    committed = (await db.fileVersion.findFirst({ where: { fileId, s3VersionId: versionId } })) !== null;
  } catch {
    logger.error("ORPHAN_OR_UNKNOWN_S3_VERSION", { fileId, key, versionId });
    throw new AppError(500, "CLEANUP_FAILED", STORE_FAILED);
  }
  if (committed) return "committed";
  await removeVersion(storage, fileId, key, versionId);
  return "removed";
}

export async function putCheckedVersion(
  storage: Storage,
  fileId: string,
  key: string,
  upload: { tempPath: string; contentType: string },
  firstUpload: boolean,
): Promise<string> {
  const deadline = AbortSignal.timeout(S3_DEADLINE_MS);

  const versioning = await storage.checkVersioning(deadline);
  if (!versioning.ok) {
    logger.error("STORAGE_NOT_READY", { bucket: storage.bucket, status: versioning.status, fileId });
    throw new AppError(503, "STORAGE_NOT_READY", "File storage is not ready. Please try again later.");
  }

  const body = await readFile(upload.tempPath);
  let versionId: unknown;
  try {
    versionId = await storage.putObject(key, body, upload.contentType, deadline);
  } catch (err) {
    logger.error("s3_put_failed", { fileId, key, ...awsErrorFields(err) });
    if (firstUpload) await removeAllVersionsOfNewKey(storage, fileId, key);
    else logger.error("ORPHAN_S3_OBJECT_UNKNOWN_VERSION", { fileId, key });
    throw new AppError(502, "STORAGE_ERROR", STORE_FAILED);
  }

  if (!isValidVersionId(versionId)) {
    logger.error("VERSION_ID_INVALID", { fileId, key, returned: versionId === undefined ? "undefined" : String(versionId) });
    if (typeof versionId === "string" && versionId.trim() === "null") {
      await removeVersion(storage, fileId, key, "null");
    } else if (firstUpload) {
      await removeAllVersionsOfNewKey(storage, fileId, key);
    } else {
      // older versions share this key, so there is no safe way to guess which one is new
      logger.error("ORPHAN_S3_OBJECT_UNKNOWN_VERSION", { fileId, key });
    }
    throw new AppError(500, "VERSION_ID_INVALID", STORE_FAILED);
  }
  return versionId;
}

export async function uploadFirstFile(storage: Storage, input: NewUpload) {
  // the id must exist before the lock, because the lock key is built from it
  const fileId = randomUUID();
  const key = `uploads/${input.userId}/${fileId}`;
  const result = { id: fileId, originalName: input.originalName, contentType: input.contentType, versionNo: 1, sizeBytes: input.sizeBytes };
  const written: { versionId: string | null } = { versionId: null };

  try {
    return await withFileLock(fileId, async (tx) => {
      const versionId = await putCheckedVersion(storage, fileId, key, input, true);

      written.versionId = versionId;
      try {
        await tx.file.create({
          data: {
            id: fileId,
            userId: input.userId,
            originalName: input.originalName,
            contentType: input.contentType,
            s3Key: key,
            versions: { create: { versionNo: 1, s3VersionId: versionId, sizeBytes: BigInt(input.sizeBytes) } },
          },
        });
      } catch (err) {
        written.versionId = null;
        logger.error("rds_write_failed", { fileId, key, versionId });
        await removeVersion(storage, fileId, key, versionId);
        throw err;
      }
      return result;
    });
  } catch (err) {
    if (written.versionId !== null && (await resolveFailedCommit(storage, fileId, key, written.versionId)) === "committed") {
      return result;
    }
    throw err;
  }
}

export const latestVersionOnly = { orderBy: { versionNo: "desc" }, take: 1 } satisfies Prisma.File$versionsArgs;

export function fileSummary(f: File & { versions: FileVersion[] }) {
  return {
    id: f.id,
    originalName: f.originalName,
    contentType: f.contentType,
    createdAt: f.createdAt,
    latestVersion: f.versions[0]?.versionNo ?? null,
    sizeBytes: f.versions[0] ? Number(f.versions[0].sizeBytes) : null,
    updatedAt: f.versions[0]?.uploadedAt ?? f.createdAt,
  };
}

export async function listOwnFiles(userId: string) {
  const files = await prisma.file.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    include: { versions: latestVersionOnly },
  });
  return files.map(fileSummary);
}

function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export async function getDownloadUrl(storage: Storage, userId: string, fileId: string, versionParam: unknown) {
  if (!isUuid(fileId) || (await getAccess(userId, fileId)) === "none") {
    throw new AppError(404, "NOT_FOUND", "File not found");
  }

  let versionNo: number | undefined;
  if (versionParam !== undefined) {
    if (typeof versionParam !== "string" || !/^[1-9][0-9]{0,8}$/.test(versionParam)) {
      throw new AppError(400, "BAD_VERSION", "Version must be a positive whole number");
    }
    versionNo = Number(versionParam);
  }

  const file = await prisma.file.findUnique({ where: { id: fileId } });
  const version = await prisma.fileVersion.findFirst({
    where: { fileId, ...(versionNo !== undefined ? { versionNo } : {}) },
    orderBy: { versionNo: "desc" },
  });
  if (!file || !version) throw new AppError(404, "NOT_FOUND", "Version not found");

  let exists: boolean;
  try {
    exists = await storage.versionExists(file.s3Key, version.s3VersionId);
  } catch (err) {
    logger.error("s3_head_failed", { fileId, versionNo: version.versionNo, ...awsErrorFields(err) });
    throw new AppError(502, "STORAGE_ERROR", "The file could not be reached. Please try again.");
  }
  if (!exists) {
    logger.error("MISSING_S3_VERSION", { fileId, versionNo: version.versionNo });
    throw new AppError(404, "VERSION_UNAVAILABLE", "This version is no longer available.");
  }

  const url = await storage.signDownload(file.s3Key, version.s3VersionId, contentDisposition(file.originalName));
  return { url, versionNo: version.versionNo, expiresInSeconds: 60 };
}

export const DELETE_FAILED =
  "The delete did not finish. Some versions of this file may no longer be available. Please press Delete again to finish removing it.";

export interface DeleteOptions {
  pageSize?: number;
  batchSize?: number;
  // only passed in by scripts/concurrency-tests.ts, never reachable from HTTP
  hooks?: {
    afterList?: () => void | Promise<void>;
    beforeRdsDelete?: () => void | Promise<void>;
  };
}

function deleteIncomplete(status: 500 | 502): AppError {
  return new AppError(status, "DELETE_INCOMPLETE", DELETE_FAILED);
}

// S3 is the truth: RDS rows are only removed after S3 is listed again and found empty
export async function deleteFile(
  storage: Storage,
  userId: string,
  fileId: string,
  options: DeleteOptions = {},
  db: PrismaClient = prisma,
) {
  const pageSize = options.pageSize ?? LIST_PAGE_SIZE;
  const batchSize = Math.min(options.batchSize ?? DELETE_BATCH_SIZE, DELETE_BATCH_SIZE);
  if (!isUuid(fileId) || (await getAccess(userId, fileId, db)) !== "owner") {
    throw new AppError(404, "NOT_FOUND", "File not found");
  }

  const progress = { s3Empty: false };
  try {
    return await withFileLock(
      fileId,
      async (tx) => {
        const file = await tx.file.findUnique({ where: { id: fileId } });
        if (!file || file.userId !== userId) throw new AppError(404, "NOT_FOUND", "File not found");
        const key = file.s3Key;
        const deadline = AbortSignal.timeout(S3_DEADLINE_MS);

        let entries: ObjectVersion[];
        try {
          entries = await storage.listAllVersions(key, deadline, pageSize);
        } catch (err) {
          logger.error("DELETE_INCOMPLETE", {
            step: "list",
            fileId,
            key,
            ...awsErrorFields(err),
            hint: "s3:ListBucketVersions on the bucket ARN may be missing",
          });
          throw deleteIncomplete(502);
        }
        await options.hooks?.afterList?.();

        for (let i = 0; i < entries.length; i += batchSize) {
          const batch = entries.slice(i, i + batchSize);
          let result;
          try {
            result = await storage.deleteBatch(batch, deadline);
          } catch (err) {
            logger.error("DELETE_INCOMPLETE", {
              step: "delete_batch",
              fileId,
              key,
              failedVersionIds: batch.map((b) => b.VersionId),
              ...awsErrorFields(err),
            });
            throw deleteIncomplete(502);
          }
          if (result.failed.length > 0) {
            logger.error("DELETE_INCOMPLETE", { step: "delete_items", fileId, key, failed: result.failed, requestId: result.requestId });
            throw deleteIncomplete(502);
          }
        }

        let left: ObjectVersion[];
        try {
          left = await storage.listAllVersions(key, deadline, pageSize);
        } catch (err) {
          logger.error("S3_DELETE_NOT_VERIFIED", { fileId, key, ...awsErrorFields(err) });
          throw deleteIncomplete(502);
        }
        if (left.length > 0) {
          logger.error("S3_DELETE_NOT_VERIFIED", { fileId, key, leftVersionIds: left.map((l) => l.VersionId) });
          throw deleteIncomplete(502);
        }
        progress.s3Empty = true;

        await options.hooks?.beforeRdsDelete?.();
        await tx.file.delete({ where: { id: fileId } });
        return { id: fileId, s3VersionsDeleted: entries.length };
      },
      db,
    );
  } catch (err) {
    if (progress.s3Empty && !(err instanceof AppError)) {
      logger.error("PARTIAL_DELETE", { fileId, errorName: (err as { name?: unknown })?.name });
      throw deleteIncomplete(500);
    }
    throw err;
  }
}

import { Prisma } from "@prisma/client";
import type { PrismaClient } from "@prisma/client";
import { prisma } from "../db";
import { logger } from "../logger";
import { AppError } from "../middleware/errors";
import type { Storage } from "../s3";
import { getAccess, isUuid } from "./access";
import { withFileLock } from "./fileLock";
import { putCheckedVersion, removeVersion, resolveFailedCommit } from "./files";

export const MAX_ATTEMPTS = 8;
export const BASE_DELAY_MS = 50;
export const MAX_DELAY_MS = 1000;

export interface NewVersionUpload {
  userId: string;
  fileId: string;
  contentType: string;
  tempPath: string;
  sizeBytes: number;
}

// only passed in by scripts/concurrency-tests.ts, never reachable from HTTP
export interface VersionTestHooks {
  beforeInsert?: (attempt: number) => void | Promise<void>;
  // throwing here rolls the transaction back, like a commit that failed
  beforeCommit?: (attempt: number) => void | Promise<void>;
  // throwing here is like a commit that worked but whose answer was lost
  afterCommit?: (attempt: number) => void | Promise<void>;
  onRetry?: (attempt: number, delayMs: number, code: string) => void;
}

export function retryDelayMs(retryNumber: number): number {
  // full jitter: anywhere between 0 and the capped exponential delay
  return Math.random() * Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** retryNumber);
}

export function retryCode(err: unknown): string | null {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return null;
  if (err.code === "P2034") return "P2034";
  if (err.code === "P2002") {
    const meta = err.meta as { modelName?: unknown; target?: unknown } | undefined;
    const target = Array.isArray(meta?.target) ? meta.target : [];
    if (meta?.modelName === "FileVersion" && target.includes("file_id") && target.includes("version_no")) return "P2002";
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function attemptNewVersion(
  storage: Storage,
  input: NewVersionUpload,
  attempt: number,
  hooks: VersionTestHooks,
  db: PrismaClient,
) {
  const written: { versionId: string | null; key: string; versionNo: number } = { versionId: null, key: "", versionNo: 0 };

  try {
    const result = await withFileLock(input.fileId, async (tx) => {
      // the file may have been deleted while this request waited for the lock
      const file = await tx.file.findUnique({ where: { id: input.fileId } });
      if (!file || file.userId !== input.userId) throw new AppError(404, "NOT_FOUND", "File not found");
      if (file.contentType !== input.contentType) {
        throw new AppError(400, "TYPE_MISMATCH", "A new version must be the same file type as the original");
      }
      written.key = file.s3Key;

      const versionId = await putCheckedVersion(storage, file.id, file.s3Key, input, false);
      written.versionId = versionId;

      try {
        const latest = await tx.fileVersion.aggregate({ where: { fileId: file.id }, _max: { versionNo: true } });
        written.versionNo = (latest._max.versionNo ?? 0) + 1;
        await hooks.beforeInsert?.(attempt);
        await tx.fileVersion.create({
          data: { fileId: file.id, versionNo: written.versionNo, s3VersionId: versionId, sizeBytes: BigInt(input.sizeBytes) },
        });
      } catch (err) {
        written.versionId = null;
        logger.error("rds_write_failed", { fileId: file.id, key: file.s3Key, versionId, attempt });
        await removeVersion(storage, file.id, file.s3Key, versionId);
        throw err;
      }

      await hooks.beforeCommit?.(attempt);
      return { id: file.id, versionNo: written.versionNo, sizeBytes: input.sizeBytes };
    }, db);
    await hooks.afterCommit?.(attempt);
    return result;
  } catch (err) {
    if (written.versionId !== null) {
      const outcome = await resolveFailedCommit(storage, input.fileId, written.key, written.versionId, db);
      if (outcome === "committed") return { id: input.fileId, versionNo: written.versionNo, sizeBytes: input.sizeBytes };
    }
    throw err;
  }
}

export async function uploadNewVersion(
  storage: Storage,
  input: NewVersionUpload,
  hooks: VersionTestHooks = {},
  db: PrismaClient = prisma,
) {
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await attemptNewVersion(storage, input, attempt, hooks, db);
      return { ...result, attempts: attempt };
    } catch (err) {
      // a failed cleanup is an AppError, so it never reaches the retry below
      const code = retryCode(err);
      if (code === null) throw err;
      if (attempt >= MAX_ATTEMPTS) {
        logger.error("VERSION_CONFLICT", { fileId: input.fileId, userId: input.userId, attempts: attempt, code });
        throw new AppError(503, "VERSION_CONFLICT", "Too many changes at once. Please try again.");
      }
      const delayMs = retryDelayMs(attempt);
      logger.warn("version_retry", { fileId: input.fileId, attempt, delayMs: Math.round(delayMs), code });
      hooks.onRetry?.(attempt, delayMs, code);
      await sleep(delayMs);
    }
  }
}

export async function listVersions(userId: string, fileId: string) {
  if (!isUuid(fileId) || (await getAccess(userId, fileId)) === "none") {
    throw new AppError(404, "NOT_FOUND", "File not found");
  }
  const versions = await prisma.fileVersion.findMany({ where: { fileId }, orderBy: { versionNo: "desc" } });
  return versions.map((v) => ({ versionNo: v.versionNo, sizeBytes: Number(v.sizeBytes), uploadedAt: v.uploadedAt }));
}

import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { PrismaClient } from "@prisma/client";
import { prisma } from "../db";
import { AppError } from "../middleware/errors";

export const LOCK_TIMEOUT_MS = 15_000;
export const TX_MAX_WAIT_MS = 15_000;
export const TX_TIMEOUT_MS = 120_000;
export const MAX_ACTIVE_LOCKS = 3;
export const MAX_QUEUED_LOCKS = 20;

// same key on every instance, so the lock works across the whole Auto Scaling Group
export function fileLockKey(fileId: string): bigint {
  return createHash("sha256").update(`cms-file:${fileId}`).digest().readBigInt64BE(0);
}

// only protects the connection pool, the database lock is what keeps things correct
let active = 0;
const waiting: Array<() => void> = [];

async function takeSlot(): Promise<void> {
  if (active < MAX_ACTIVE_LOCKS) {
    active++;
    return;
  }
  if (waiting.length >= MAX_QUEUED_LOCKS) {
    throw new AppError(503, "SERVER_BUSY", "The server is busy. Please try again.");
  }
  await new Promise<void>((resolve) => waiting.push(resolve));
}

function releaseSlot(): void {
  const next = waiting.shift();
  if (next) next();
  else active--;
}

function isLockTimeout(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    err.code === "P2010" &&
    (err.meta as { code?: unknown } | undefined)?.code === "55P03"
  );
}

// db is only changed by the concurrency tests, to act as a second instance
export async function withFileLock<T>(
  fileId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  db: PrismaClient = prisma,
): Promise<T> {
  await takeSlot();
  try {
    return await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT set_config('lock_timeout', ${String(LOCK_TIMEOUT_MS)}, true)`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${fileLockKey(fileId)})`;
        return fn(tx);
      },
      { maxWait: TX_MAX_WAIT_MS, timeout: TX_TIMEOUT_MS },
    );
  } catch (err) {
    if (isLockTimeout(err)) {
      throw new AppError(409, "FILE_BUSY", "This file is being changed. Please try again.");
    }
    throw err;
  } finally {
    releaseSlot();
  }
}

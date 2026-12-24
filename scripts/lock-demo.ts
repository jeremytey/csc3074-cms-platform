import dotenv from "dotenv";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { prisma } from "../src/db";
import { LOCK_TIMEOUT_MS, fileLockKey, withFileLock } from "../src/services/fileLock";

dotenv.config({ quiet: true });

interface LockRow {
  pid: number;
  granted: boolean;
  classid: string;
  objid: string;
}

// a second client stands in for another EC2 instance looking at pg_locks
const observer = new PrismaClient();
const results: Array<{ check: string; pass: boolean }> = [];
const started = Date.now();

function elapsed(): string {
  return `${((Date.now() - started) / 1000).toFixed(2)}s`;
}

function record(check: string, pass: boolean): void {
  results.push({ check, pass });
  console.log(`  ${pass ? "PASS" : "FAIL"}  ${check}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function advisoryLocks(): Promise<LockRow[]> {
  return observer.$queryRaw<LockRow[]>`
    SELECT pid, granted, classid::text AS classid, objid::text AS objid
    FROM pg_locks WHERE locktype = 'advisory' ORDER BY granted DESC`;
}

async function backendPid(tx: { $queryRaw: PrismaClient["$queryRaw"] }): Promise<number> {
  const rows = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
  return rows[0].pid;
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await check()) return true;
    await sleep(50);
  }
  return false;
}

async function main(): Promise<void> {
  const fileId = randomUUID();
  const key = fileLockKey(fileId);
  // Postgres shows a bigint advisory key as two unsigned 32-bit halves
  const unsigned = BigInt.asUintN(64, key);
  const classid = String(unsigned >> 32n);
  const objid = String(unsigned & 0xffffffffn);
  console.log(`file id ${fileId}`);
  console.log(`lock key ${key} (pg_locks classid ${classid}, objid ${objid})`);

  record("no advisory locks before the demo", (await advisoryLocks()).length === 0);

  console.log("\n1. $executeRaw with pg_advisory_xact_lock");
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(${key})`;
    });
    console.log("  info  $queryRaw also works on this Prisma version");
  } catch {
    console.log("  info  $queryRaw fails on the void result, this is why the helper uses $executeRaw");
  }
  let executeOk = false;
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key})`;
    });
    executeOk = true;
  } catch {
    executeOk = false;
  }
  record("$executeRaw runs pg_advisory_xact_lock without an error", executeOk);

  console.log("\n2-3. A holds the lock, B asks for the same file");
  let bHasLock = false;
  let bPid = 0;
  let b: Promise<void> = Promise.resolve();

  await withFileLock(fileId, async (tx) => {
    const pid1 = await backendPid(tx);
    const pid2 = await backendPid(tx);
    console.log(`  ${elapsed()} A has the lock, pg_backend_pid ${pid1} then ${pid2}`);
    record("pg_backend_pid is the same on two calls through tx", pid1 === pid2);

    const timeout = await tx.$queryRaw<Array<{ value: string }>>`SELECT current_setting('lock_timeout') AS value`;
    record(`lock_timeout inside the helper is ${LOCK_TIMEOUT_MS / 1000}s`, timeout[0].value === `${LOCK_TIMEOUT_MS / 1000}s`);

    const held = await advisoryLocks();
    console.log(`  ${elapsed()} pg_locks: ${JSON.stringify(held)}`);
    record(
      "pg_locks shows the lock granted to that same pid with the expected key",
      held.length === 1 && held[0].pid === pid1 && held[0].granted && held[0].classid === classid && held[0].objid === objid,
    );

    b = withFileLock(fileId, async (txB) => {
      bPid = await backendPid(txB);
      bHasLock = true;
      console.log(`  ${elapsed()} B has the lock, pg_backend_pid ${bPid}`);
    });

    const bWaiting = await waitFor(async () => (await advisoryLocks()).some((l) => !l.granted), 5_000);
    await sleep(1_000);
    console.log(`  ${elapsed()} pg_locks: ${JSON.stringify(await advisoryLocks())}`);
    record("B shows in pg_locks as waiting (granted false) on another connection", bWaiting);
    record("B has not got the lock while A is still open", !bHasLock);
    console.log(`  ${elapsed()} A commits`);
  });

  await b;
  record("B got the lock only after A committed", bHasLock && bPid !== 0);

  console.log("\n4. after both finished");
  record("no advisory locks are left", (await advisoryLocks()).length === 0);

  console.log(`\n5. lock wait limit, A holds the lock longer than ${LOCK_TIMEOUT_MS / 1000}s`);
  const holdStart = Date.now();
  const hold = withFileLock(fileId, () => sleep(LOCK_TIMEOUT_MS + 1_500));
  await sleep(200);
  let busyCode = "";
  try {
    await withFileLock(fileId, async () => {});
  } catch (err) {
    busyCode = `${(err as { status?: number }).status} ${(err as { code?: string }).code}`;
  }
  console.log(`  ${elapsed()} B gave up after ${((Date.now() - holdStart) / 1000).toFixed(1)}s with ${busyCode}`);
  record("B gets 409 FILE_BUSY instead of waiting forever", busyCode === "409 FILE_BUSY");
  await hold;

  let worksAgain = false;
  try {
    await withFileLock(fileId, async () => {});
    worksAgain = true;
  } catch {
    worksAgain = false;
  }
  record("the file can be locked again once A is done", worksAgain);
  record("no advisory locks are left at the end", (await advisoryLocks()).length === 0);

  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main()
  .catch((err: unknown) => {
    console.error(`FAIL: demo stopped (${String((err as { name?: unknown }).name)})`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await observer.$disconnect();
    await prisma.$disconnect();
  });

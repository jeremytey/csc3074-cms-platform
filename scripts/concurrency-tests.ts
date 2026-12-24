import dotenv from "dotenv";
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ListObjectVersionsCommand } from "@aws-sdk/client-s3";
import { Prisma, PrismaClient } from "@prisma/client";
import { loadConfig } from "../src/config";
import { prisma } from "../src/db";
import { createS3Client, createStorage } from "../src/s3";
import type { Storage } from "../src/s3";
import { DELETE_FAILED, deleteFile, getDownloadUrl, uploadFirstFile } from "../src/services/files";
import { BASE_DELAY_MS, MAX_ATTEMPTS, MAX_DELAY_MS, uploadNewVersion } from "../src/services/versions";

dotenv.config({ quiet: true });

const config = loadConfig();
const storage = createStorage(config);
const s3 = createS3Client(config);
const baseUrls = (process.env.BASE_URLS ?? `http://127.0.0.1:${config.port}`).split(",").map((u) => u.trim());
const origin = config.allowedOrigins[0];
const PARALLEL_UPLOADS = 10;
const SUCCESS_DEADLINE_MS = 60_000;

let failures = 0;

function check(label: string, pass: boolean, detail = ""): void {
  if (!pass) failures++;
  console.log(`  ${pass ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}

function pdf(label: string): Buffer {
  return Buffer.from(`%PDF-1.4\n${label}\n%%EOF\n`, "latin1");
}

// app log lines go to an array during in-process tests, so the output stays readable
const logs: Array<Record<string, unknown>> = [];
const realWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
  const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
  if (text.startsWith('{"time"')) {
    logs.push(JSON.parse(text) as Record<string, unknown>);
    return true;
  }
  return (realWrite as (c: string | Uint8Array, ...r: unknown[]) => boolean)(chunk, ...rest);
}) as typeof process.stdout.write;

async function s3State(key: string): Promise<{ versions: string[]; deleteMarkers: number }> {
  const versions: string[] = [];
  let deleteMarkers = 0;
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  for (;;) {
    const page = await s3.send(
      new ListObjectVersionsCommand({ Bucket: config.s3Bucket, Prefix: key, KeyMarker: keyMarker, VersionIdMarker: versionIdMarker }),
    );
    for (const v of page.Versions ?? []) if (v.Key === key && v.VersionId) versions.push(v.VersionId);
    for (const m of page.DeleteMarkers ?? []) if (m.Key === key) deleteMarkers++;
    if (!page.IsTruncated) return { versions, deleteMarkers };
    keyMarker = page.NextKeyMarker;
    versionIdMarker = page.NextVersionIdMarker;
  }
}

async function compareRdsAndS3(fileId: string) {
  const file = await prisma.file.findUniqueOrThrow({
    where: { id: fileId },
    include: { versions: { orderBy: { versionNo: "asc" } } },
  });
  const numbers = file.versions.map((v) => v.versionNo);
  const rdsIds = new Set(file.versions.map((v) => v.s3VersionId));
  const s3 = await s3State(file.s3Key);
  const s3Ids = new Set(s3.versions);
  return {
    key: file.s3Key,
    numbers,
    unique: new Set(numbers).size === numbers.length,
    continuous: numbers.every((n, i) => n === i + 1),
    orphans: s3.versions.filter((id) => !rdsIds.has(id)),
    missing: [...rdsIds].filter((id) => !s3Ids.has(id)),
    deleteMarkers: s3.deleteMarkers,
  };
}

async function reportConsistency(fileId: string, allowedOrphans = 0) {
  const state = await compareRdsAndS3(fileId);
  check("version numbers in RDS are unique", state.unique, state.numbers.join(","));
  check("version numbers are continuous from 1", state.continuous);
  check(
    allowedOrphans === 0 ? "no S3 version without an RDS row" : `exactly ${allowedOrphans} orphan S3 version left for reconciliation`,
    state.orphans.length === allowedOrphans,
    `${state.orphans.length} found`,
  );
  check("no RDS row without an S3 version", state.missing.length === 0, `${state.missing.length} found`);
  check("no delete markers", state.deleteMarkers === 0, `${state.deleteMarkers} found`);
  return state;
}

async function login(base: string): Promise<string> {
  const email = `s8-${randomUUID()}@example.com`;
  const body = JSON.stringify({ email, password: "password123" });
  const headers = { "Content-Type": "application/json", Origin: origin };
  await fetch(`${base}/api/auth/signup`, { method: "POST", headers, body });
  const res = await fetch(`${base}/api/auth/login`, { method: "POST", headers, body });
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith("token="));
  if (!res.ok || !cookie) throw new Error(`login failed on ${base} with ${res.status}`);
  return cookie.split(";")[0];
}

async function postFile(url: string, cookie: string, content: Buffer, signal?: AbortSignal) {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(content)], { type: "application/pdf" }), "report.pdf");
  const res = await fetch(url, { method: "POST", headers: { Cookie: cookie, Origin: origin }, body: form, signal });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function testS8(): Promise<void> {
  console.log(`\nS8  ${PARALLEL_UPLOADS} parallel new-version uploads to one file over HTTP`);
  console.log(`  app processes: ${baseUrls.join(", ")}`);
  const cookie = await login(baseUrls[0]);
  const first = await postFile(`${baseUrls[0]}/api/files`, cookie, pdf("s8 version 1"));
  if (first.status !== 201) throw new Error(`first upload failed with ${first.status}`);
  const fileId = String(first.body.id);
  console.log(`  file ${fileId} created with version 1`);

  const started = Date.now();
  const signal = AbortSignal.timeout(SUCCESS_DEADLINE_MS);
  const results = await Promise.all(
    Array.from({ length: PARALLEL_UPLOADS }, async (_, i) => {
      const base = baseUrls[i % baseUrls.length];
      try {
        const res = await postFile(`${base}/api/files/${fileId}/versions`, cookie, pdf(`s8 parallel ${i}`), signal);
        return { i, base, status: res.status, code: String(res.body.code ?? ""), versionNo: res.body.versionNo, ms: Date.now() - started };
      } catch {
        return { i, base, status: 0, code: "NO_RESPONSE", versionNo: undefined, ms: Date.now() - started };
      }
    }),
  );
  for (const r of results) {
    console.log(`  request ${r.i} -> ${r.base}  ${r.status} ${r.code}  version ${r.versionNo ?? "-"}  ${r.ms} ms`);
  }

  const succeeded = results.filter((r) => r.status === 200).length;
  const conflicts = results.filter((r) => r.code === "VERSION_CONFLICT").length;

  console.log("\n  S8 (a) CONSISTENCY report (must always pass)");
  const state = await reportConsistency(fileId);
  check("RDS has version 1 plus one version per successful request", state.numbers.length === 1 + succeeded, `${state.numbers.length} rows, ${succeeded} succeeded`);

  console.log("\n  S8 (b) SUCCESS report");
  console.log(`  succeeded ${succeeded}, VERSION_CONFLICT ${conflicts}, other ${PARALLEL_UPLOADS - succeeded - conflicts}`);
  check(`all ${PARALLEL_UPLOADS} requests returned 200 within ${SUCCESS_DEADLINE_MS / 1000} s`, succeeded === PARALLEL_UPLOADS, `slowest ${Math.max(...results.map((r) => r.ms))} ms`);
  check("no request returned 503 VERSION_CONFLICT", conflicts === 0);
}

function forcedError(code: "P2034" | "P2002", target: string[]): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError("forced by concurrency test", {
    code,
    clientVersion: Prisma.prismaVersion.client,
    meta: code === "P2002" ? { modelName: target.includes("version_no") ? "FileVersion" : "File", target } : {},
  });
}

async function newFile(userId: string, tempPath: string): Promise<string> {
  const file = await uploadFirstFile(storage, {
    userId,
    originalName: "retry.pdf",
    contentType: "application/pdf",
    tempPath,
    sizeBytes: 24,
  });
  return file.id;
}

async function testRetries(): Promise<void> {
  console.log("\nRetry tests (in process, forced errors through test hooks)");
  const tempPath = path.join(os.tmpdir(), `retry-test-${randomUUID()}.pdf`);
  await writeFile(tempPath, pdf("retry test"));
  const user = await prisma.user.create({ data: { email: `retry-${randomUUID()}@example.com`, passwordHash: "not-used" } });
  const input = (fileId: string) => ({ userId: user.id, fileId, contentType: "application/pdf", tempPath, sizeBytes: 24 });

  try {
    console.log("\n  R1  P2034 on attempts 1 and 2, then success");
    const r1 = await newFile(user.id, tempPath);
    const delays: Array<{ attempt: number; delayMs: number }> = [];
    const ok = await uploadNewVersion(storage, input(r1), {
      beforeInsert: (attempt) => {
        if (attempt <= 2) throw forcedError("P2034", []);
      },
      onRetry: (attempt, delayMs) => delays.push({ attempt, delayMs }),
    });
    check("succeeded on attempt 3 with version 2", ok.attempts === 3 && ok.versionNo === 2, `attempts ${ok.attempts}, version ${ok.versionNo}`);
    for (const d of delays) {
      const cap = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** d.attempt);
      check(`delay before retry ${d.attempt} is between 0 and ${cap} ms`, d.delayMs >= 0 && d.delayMs < cap, `${Math.round(d.delayMs)} ms`);
    }
    await reportConsistency(r1);

    console.log(`\n  R2  P2002 on (file_id, version_no) on every attempt`);
    const r2 = await newFile(user.id, tempPath);
    let r2Attempts = 0;
    let r2Error = "";
    const r2Delays: number[] = [];
    try {
      await uploadNewVersion(storage, input(r2), {
        beforeInsert: () => {
          r2Attempts++;
          throw forcedError("P2002", ["file_id", "version_no"]);
        },
        onRetry: (_attempt, delayMs) => r2Delays.push(Math.round(delayMs)),
      });
    } catch (err) {
      r2Error = `${(err as { status?: number }).status} ${(err as { code?: string }).code}`;
    }
    check(`stopped after ${MAX_ATTEMPTS} attempts`, r2Attempts === MAX_ATTEMPTS, `${r2Attempts} attempts, delays ${r2Delays.join(", ")} ms`);
    check("returned 503 VERSION_CONFLICT", r2Error === "503 VERSION_CONFLICT", r2Error);
    const r2State = await reportConsistency(r2);
    check("only version 1 is stored, no extra S3 version", r2State.numbers.length === 1);

    console.log("\n  R3  P2002 on another column is not retried");
    const r3 = await newFile(user.id, tempPath);
    let r3Attempts = 0;
    let r3Error = "";
    try {
      await uploadNewVersion(storage, input(r3), {
        beforeInsert: () => {
          r3Attempts++;
          throw forcedError("P2002", ["s3_key"]);
        },
      });
    } catch (err) {
      r3Error = String((err as { code?: string }).code);
    }
    check("one attempt only, the error is passed on", r3Attempts === 1 && r3Error === "P2002", `${r3Attempts} attempt, ${r3Error}`);
    await reportConsistency(r3);

    console.log("\n  R4  cleanup of a failed attempt fails, so the request stops");
    const r4 = await newFile(user.id, tempPath);
    const brokenDelete: Storage = {
      ...storage,
      deleteVersion: async () => {
        throw Object.assign(new Error("forced by concurrency test"), { name: "AccessDenied" });
      },
    };
    let r4Attempts = 0;
    let r4Error = "";
    const logStart = logs.length;
    try {
      await uploadNewVersion(brokenDelete, input(r4), {
        beforeInsert: () => {
          r4Attempts++;
          throw forcedError("P2034", []);
        },
      });
    } catch (err) {
      r4Error = `${(err as { status?: number }).status} ${(err as { code?: string }).code}`;
    }
    check("no retry after the failed cleanup", r4Attempts === 1, `${r4Attempts} attempt`);
    check("returned 500 CLEANUP_FAILED", r4Error === "500 CLEANUP_FAILED", r4Error);
    const orphanLog = logs.slice(logStart).find((l) => l.event === "ORPHAN_S3_VERSION");
    check(
      "ORPHAN_S3_VERSION logged with file id, key and VersionId",
      orphanLog !== undefined && orphanLog.fileId === r4 && typeof orphanLog.key === "string" && typeof orphanLog.versionId === "string",
      orphanLog ? `versionId ${String(orphanLog.versionId)}` : "no log line",
    );
    const r4State = await reportConsistency(r4, 1);
    check("the orphan is the VersionId in the log", r4State.orphans[0] === orphanLog?.versionId);

    // manual reconciliation: S3 listing compared with file_versions, then the extra version removed
    for (const orphan of r4State.orphans) await storage.deleteVersion(r4State.key, orphan, AbortSignal.timeout(15_000));
    console.log("  after manual reconciliation:");
    await reportConsistency(r4);

    console.log("\n  R5  commit reports an error, but RDS shows the row was saved");
    const r5 = await newFile(user.id, tempPath);
    let r5Result = "";
    try {
      const saved = await uploadNewVersion(storage, input(r5), {
        afterCommit: () => {
          throw new Error("forced: commit answer lost");
        },
      });
      r5Result = `success, version ${saved.versionNo}, attempts ${saved.attempts}`;
    } catch (err) {
      r5Result = `error ${(err as Error).message}`;
    }
    check("returns success with version 2 and no retry", r5Result === "success, version 2, attempts 1", r5Result);
    const r5State = await reportConsistency(r5);
    check("RDS and S3 both keep version 2", r5State.numbers.length === 2);

    console.log("\n  R6  commit reports an error and RDS shows no row");
    const r6 = await newFile(user.id, tempPath);
    const r6Key = (await prisma.file.findUniqueOrThrow({ where: { id: r6 } })).s3Key;
    const s3Before = (await s3State(r6Key)).versions.length;
    let r6Result = "";
    let r6Attempts = 0;
    let s3AtCommit = 0;
    try {
      await uploadNewVersion(storage, input(r6), {
        beforeCommit: async () => {
          r6Attempts++;
          s3AtCommit = (await s3State(r6Key)).versions.length;
          throw new Error("forced: commit failed");
        },
      });
      r6Result = "success";
    } catch (err) {
      r6Result = `error ${(err as Error).message}`;
    }
    check("returns an error, not success", r6Result === "error forced: commit failed", r6Result);
    check("no retry for an error that is not P2034 or P2002", r6Attempts === 1, `${r6Attempts} attempt`);
    const s3During = (await s3State(r6Key)).versions.length;
    check(
      "the attempt had written an S3 version, and it was deleted afterwards",
      s3AtCommit === s3Before + 1 && s3During === s3Before,
      `S3 versions before ${s3Before}, at commit ${s3AtCommit}, after ${s3During}`,
    );
    const r6State = await reportConsistency(r6);
    check("RDS still has only version 1", r6State.numbers.length === 1);
  } finally {
    await rm(tempPath, { force: true });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function gate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait: () => opened };
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: { status?: number; code?: string; message?: string } };

function track<T>(promise: Promise<T>) {
  const state = { done: false, result: undefined as unknown as Promise<Outcome<T>> };
  state.result = promise.then(
    (value): Outcome<T> => ({ ok: true, value }),
    (error: unknown): Outcome<T> => ({ ok: false, error: error as { status?: number; code?: string; message?: string } }),
  );
  void state.result.finally(() => {
    state.done = true;
  });
  return state;
}

async function failure(promise: Promise<unknown>): Promise<{ status?: number; code?: string; message?: string } | null> {
  try {
    await promise;
    return null;
  } catch (err) {
    return err as { status?: number; code?: string; message?: string };
  }
}

function awsLikeError(name: string, httpStatusCode: number): Error {
  return Object.assign(new Error("forced by concurrency test"), { name, $metadata: { httpStatusCode, requestId: "test-request-id" } });
}

async function someoneWaitsForALock(timeoutMs = 5_000): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const rows = await prisma.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
    if (rows[0].n > 0) return true;
    await sleep(50);
  }
  return false;
}

async function testUser(label: string) {
  const tempPath = path.join(os.tmpdir(), `${label}-test-${randomUUID()}.pdf`);
  await writeFile(tempPath, pdf(`${label} test`));
  const user = await prisma.user.create({ data: { email: `${label}-${randomUUID()}@example.com`, passwordHash: "not-used" } });
  const other = await prisma.user.create({ data: { email: `${label}-other-${randomUUID()}@example.com`, passwordHash: "not-used" } });
  return { user, other, tempPath, cleanup: () => rm(tempPath, { force: true }) };
}

async function makeFile(userId: string, tempPath: string, versions: number): Promise<{ id: string; key: string }> {
  const id = await newFile(userId, tempPath);
  for (let i = 2; i <= versions; i++) {
    await uploadNewVersion(storage, { userId, fileId: id, contentType: "application/pdf", tempPath, sizeBytes: 24 });
  }
  const { s3Key } = await prisma.file.findUniqueOrThrow({ where: { id } });
  return { id, key: s3Key };
}

async function rdsCounts(fileId: string) {
  const [files, versions, shares] = await Promise.all([
    prisma.file.count({ where: { id: fileId } }),
    prisma.fileVersion.count({ where: { fileId } }),
    prisma.fileShare.count({ where: { fileId } }),
  ]);
  return { files, versions, shares };
}

async function reportGone(fileId: string, key: string): Promise<void> {
  const rds = await rdsCounts(fileId);
  const left = await s3State(key);
  check("S3 has zero versions and zero delete markers", left.versions.length === 0 && left.deleteMarkers === 0, `${left.versions.length} versions, ${left.deleteMarkers} markers`);
  check("RDS has no file, version or share rows", rds.files + rds.versions + rds.shares === 0, `${rds.files}/${rds.versions}/${rds.shares}`);
}

function checkDeleteIncomplete(err: { status?: number; code?: string; message?: string } | null, status: number, key: string): void {
  check(`returns ${status} DELETE_INCOMPLETE`, err?.status === status && err?.code === "DELETE_INCOMPLETE", `${err?.status} ${err?.code}`);
  check("user message is the exact text from 6.5a", err?.message === DELETE_FAILED);
  const body = JSON.stringify({ error: err?.message, code: err?.code });
  const leaks = [config.s3Bucket, key, "AccessDenied", "InternalError", "ListBucketVersions", "s3:", "arn:"].filter((w) => body.includes(w));
  check("response has no AWS error text, IAM action, bucket name or key", leaks.length === 0, leaks.join(", "));
}

function logsSince(start: number, event: string) {
  return logs.slice(start).filter((l) => l.event === event);
}

function noCredentialsInLogs(): boolean {
  const secrets = [process.env.AWS_ACCESS_KEY_ID, process.env.AWS_SECRET_ACCESS_KEY, config.jwtSecret].filter(
    (v): v is string => typeof v === "string" && v.length >= 8,
  );
  return !logs.some((l) => secrets.some((secret) => JSON.stringify(l).includes(secret)));
}

async function testDelete(): Promise<void> {
  console.log("\nDelete tests (in process, S3 failures forced through a wrapped storage)");
  const { user, other, tempPath, cleanup } = await testUser("delete");
  try {
    console.log("\n  D1  delete a file with 3 versions and one share");
    const d1 = await makeFile(user.id, tempPath, 3);
    await prisma.fileShare.create({ data: { fileId: d1.id, sharedWithUserId: other.id } });
    const r1 = await deleteFile(storage, user.id, d1.id);
    check("delete succeeds and removed 3 S3 versions", r1.s3VersionsDeleted === 3, `${r1.s3VersionsDeleted}`);
    await reportGone(d1.id, d1.key);

    console.log("\n  D2  listing is denied (as if s3:ListBucketVersions were missing)");
    const d2 = await makeFile(user.id, tempPath, 2);
    const noList: Storage = { ...storage, listAllVersions: async () => Promise.reject(awsLikeError("AccessDenied", 403)) };
    let mark = logs.length;
    checkDeleteIncomplete(await failure(deleteFile(noList, user.id, d2.id)), 502, d2.key);
    const d2Rds = await rdsCounts(d2.id);
    check("every RDS row is kept", d2Rds.files === 1 && d2Rds.versions === 2);
    check("nothing was deleted in S3", (await s3State(d2.key)).versions.length === 2);
    const d2Log = logsSince(mark, "DELETE_INCOMPLETE")[0];
    check("log has the AWS error and the ListBucketVersions hint", d2Log?.awsError === "AccessDenied" && String(d2Log?.hint).includes("ListBucketVersions"));
    await deleteFile(storage, user.id, d2.id);
    console.log("  after S3 is back, delete again:");
    await reportGone(d2.id, d2.key);

    console.log("\n  D3  DeleteObjects answers 200 but lists a per-item error");
    const d3 = await makeFile(user.id, tempPath, 3);
    const itemError: Storage = {
      ...storage,
      deleteBatch: async (entries, signal) => {
        const [first, ...rest] = entries;
        if (rest.length > 0) await storage.deleteBatch(rest, signal);
        return { failed: [{ versionId: first.VersionId, code: "AccessDenied" }], requestId: "test-request-id" };
      },
    };
    mark = logs.length;
    checkDeleteIncomplete(await failure(deleteFile(itemError, user.id, d3.id)), 502, d3.key);
    check("every RDS row is kept", (await rdsCounts(d3.id)).versions === 3);
    check("S3 is half cleaned (1 of 3 versions left)", (await s3State(d3.key)).versions.length === 1);
    const d3Log = logsSince(mark, "DELETE_INCOMPLETE")[0] as { step?: string; failed?: Array<{ versionId: string; code: string }> } | undefined;
    check("log names the failed VersionId and its error code", d3Log?.step === "delete_items" && d3Log.failed?.[0]?.code === "AccessDenied" && typeof d3Log.failed[0].versionId === "string");
    const d3Old = await failure(getDownloadUrl(storage, user.id, d3.id, "1"));
    check("download of a removed version gives 404 VERSION_UNAVAILABLE", d3Old?.status === 404 && d3Old?.code === "VERSION_UNAVAILABLE");
    const d3Latest = await getDownloadUrl(storage, user.id, d3.id, undefined);
    check("download of the version still in S3 still works", d3Latest.versionNo === 3 && d3Latest.url.startsWith("http"));
    await deleteFile(storage, user.id, d3.id);
    console.log("  press Delete again:");
    await reportGone(d3.id, d3.key);

    console.log("\n  D4  page size 2 and batch size 2 on a 5-version file");
    const d4 = await makeFile(user.id, tempPath, 5);
    const onePage = await s3.send(new ListObjectVersionsCommand({ Bucket: config.s3Bucket, Prefix: d4.key, MaxKeys: 2 }));
    check("a single page of size 2 is truncated", onePage.IsTruncated === true && onePage.Versions?.length === 2);
    const all = await storage.listAllVersions(d4.key, AbortSignal.timeout(15_000), 2);
    check("listing with page size 2 follows every page and finds all 5", all.length === 5, `${all.length}`);
    const batchSizes: number[] = [];
    const listPageSizes: number[] = [];
    const spy: Storage = {
      ...storage,
      deleteBatch: (entries, signal) => {
        batchSizes.push(entries.length);
        return storage.deleteBatch(entries, signal);
      },
      listAllVersions: (key, signal, pageSize) => {
        listPageSizes.push(pageSize ?? 0);
        return storage.listAllVersions(key, signal, pageSize);
      },
    };
    const r4 = await deleteFile(spy, user.id, d4.id, { pageSize: 2, batchSize: 2 });
    check("DeleteObjects was called in batches of 2, 2 and 1", batchSizes.join(",") === "2,2,1", batchSizes.join(","));
    check("S3 was listed twice (before and to verify), both with page size 2", listPageSizes.join(",") === "2,2");
    check("delete reports 5 S3 versions removed", r4.s3VersionsDeleted === 5);
    await reportGone(d4.id, d4.key);

    console.log("\n  D5  partial delete: the second batch fails (batch size 2, 5 versions)");
    const d5 = await makeFile(user.id, tempPath, 5);
    let batchCalls = 0;
    const secondBatchFails: Storage = {
      ...storage,
      deleteBatch: async (entries, signal) => {
        batchCalls++;
        if (batchCalls === 2) throw awsLikeError("InternalError", 500);
        return storage.deleteBatch(entries, signal);
      },
    };
    mark = logs.length;
    checkDeleteIncomplete(await failure(deleteFile(secondBatchFails, user.id, d5.id, { pageSize: 2, batchSize: 2 })), 502, d5.key);
    check("every RDS row is kept", (await rdsCounts(d5.id)).versions === 5);
    check("S3 is half cleaned (3 of 5 versions left)", (await s3State(d5.key)).versions.length === 3);
    const d5Log = logsSince(mark, "DELETE_INCOMPLETE")[0] as { step?: string; failedVersionIds?: string[]; awsError?: string; httpStatus?: number; requestId?: string } | undefined;
    check(
      "log has the failed VersionIds, error name, status and request id",
      d5Log?.step === "delete_batch" && d5Log.failedVersionIds?.length === 2 && d5Log.awsError === "InternalError" && d5Log.httpStatus === 500 && d5Log.requestId === "test-request-id",
    );
    check("no credentials or secrets in any log line", noCredentialsInLogs());
    const d5Gone = await failure(getDownloadUrl(storage, user.id, d5.id, "5"));
    check("download of removed version 5 gives 404 VERSION_UNAVAILABLE, not a URL", d5Gone?.status === 404 && d5Gone?.code === "VERSION_UNAVAILABLE");
    await deleteFile(storage, user.id, d5.id);
    console.log("  press Delete again:");
    await reportGone(d5.id, d5.key);

    console.log("\n  D6  DeleteObjects claims success but the verify listing still finds versions");
    const d6 = await makeFile(user.id, tempPath, 2);
    const fakeDelete: Storage = { ...storage, deleteBatch: async () => ({ failed: [] }) };
    mark = logs.length;
    checkDeleteIncomplete(await failure(deleteFile(fakeDelete, user.id, d6.id)), 502, d6.key);
    check("S3_DELETE_NOT_VERIFIED logged with the 2 leftover VersionIds", (logsSince(mark, "S3_DELETE_NOT_VERIFIED")[0]?.leftVersionIds as string[] | undefined)?.length === 2);
    check("every RDS row is kept", (await rdsCounts(d6.id)).versions === 2);
    await deleteFile(storage, user.id, d6.id);
    await reportGone(d6.id, d6.key);

    console.log("\n  D7  S3 verified empty, then the RDS delete fails");
    const d7 = await makeFile(user.id, tempPath, 2);
    mark = logs.length;
    const rdsFails = { hooks: { beforeRdsDelete: () => Promise.reject(new Error("forced: RDS delete failed")) } };
    checkDeleteIncomplete(await failure(deleteFile(storage, user.id, d7.id, rdsFails)), 500, d7.key);
    check("PARTIAL_DELETE logged", logsSince(mark, "PARTIAL_DELETE").length === 1);
    check("RDS rows kept while S3 is already empty", (await rdsCounts(d7.id)).versions === 2 && (await s3State(d7.key)).versions.length === 0);
    const d7Download = await failure(getDownloadUrl(storage, user.id, d7.id, undefined));
    check("download in this state gives 404 VERSION_UNAVAILABLE", d7Download?.status === 404 && d7Download?.code === "VERSION_UNAVAILABLE");
    const r7 = await deleteFile(storage, user.id, d7.id);
    check("pressing Delete again finishes the job", r7.s3VersionsDeleted === 0);
    await reportGone(d7.id, d7.key);

    console.log("\n  D8  only the owner can delete");
    const d8 = await makeFile(user.id, tempPath, 1);
    await prisma.fileShare.create({ data: { fileId: d8.id, sharedWithUserId: other.id } });
    const recipientTry = await failure(deleteFile(storage, other.id, d8.id));
    check("recipient gets 404", recipientTry?.status === 404);
    const strangerTry = await failure(deleteFile(storage, randomUUID(), d8.id));
    check("stranger gets 404", strangerTry?.status === 404);
    check("bad id gets 404", (await failure(deleteFile(storage, user.id, "not-a-uuid")))?.status === 404);
    check("file is untouched", (await rdsCounts(d8.id)).versions === 1 && (await s3State(d8.key)).versions.length === 1);
    await deleteFile(storage, user.id, d8.id);
  } finally {
    await cleanup();
  }
}

async function testS11(): Promise<void> {
  console.log("\nS11  delete vs new-version upload on the same file");
  // two clients with their own connection pools, like two EC2 instances
  const instanceA = new PrismaClient();
  const instanceB = new PrismaClient();
  const { user, other, tempPath, cleanup } = await testUser("s11");
  const input = (fileId: string) => ({ userId: user.id, fileId, contentType: "application/pdf", tempPath, sizeBytes: 24 });

  try {
    console.log("\n  (a) delete pauses after listing S3 (holding the lock), then a new-version upload starts");
    const a = await makeFile(user.id, tempPath, 2);
    await prisma.fileShare.create({ data: { fileId: a.id, sharedWithUserId: other.id } });
    const aPause = gate();
    const aReached = gate();
    const aDelete = track(
      deleteFile(storage, user.id, a.id, { hooks: { afterList: async () => { aReached.open(); await aPause.wait(); } } }, instanceA),
    );
    await aReached.wait();
    let aPuts = 0;
    const countingPuts: Storage = {
      ...storage,
      putObject: (...args) => {
        aPuts++;
        return storage.putObject(...args);
      },
    };
    const aUpload = track(uploadNewVersion(countingPuts, input(a.id), {}, instanceB));
    check("upload waits for the lock (pg_locks granted = false)", await someoneWaitsForALock());
    await sleep(1_000);
    check("upload has not finished while the delete is paused", !aUpload.done);
    aPause.open();
    const [aDel, aUp] = await Promise.all([aDelete.result, aUpload.result]);
    check("delete 200", aDel.ok, aDel.ok ? `${aDel.value.s3VersionsDeleted} versions removed` : String(aDel.error.code));
    check("upload 404", !aUp.ok && aUp.error.status === 404, aUp.ok ? "succeeded" : `${aUp.error.status} ${aUp.error.code}`);
    check("upload never wrote an S3 version", aPuts === 0, `${aPuts} PutObject calls`);
    await reportGone(a.id, a.key);

    console.log("\n  (b) upload pauses after PutObject and before its RDS commit, then a delete starts");
    const b = await makeFile(user.id, tempPath, 1);
    const bPause = gate();
    const bReached = gate();
    const bUpload = track(
      uploadNewVersion(storage, input(b.id), { beforeCommit: async () => { bReached.open(); await bPause.wait(); } }, instanceA),
    );
    await bReached.wait();
    check("PutObject done: S3 already has 2 versions", (await s3State(b.key)).versions.length === 2);
    const bDelete = track(deleteFile(storage, user.id, b.id, {}, instanceB));
    check("delete waits for the lock (pg_locks granted = false)", await someoneWaitsForALock());
    await sleep(1_000);
    check("delete has not finished while the upload is paused", !bDelete.done);
    const bRds = await rdsCounts(b.id);
    check("no RDS rows removed during the upload commit", bRds.files === 1 && bRds.versions === 1, `${bRds.versions} committed version`);
    bPause.open();
    const [bUp, bDel] = await Promise.all([bUpload.result, bDelete.result]);
    check("upload 200 as version 2", bUp.ok && bUp.value.versionNo === 2);
    check("then delete 200, including the new version", bDel.ok && bDel.value.s3VersionsDeleted === 2, bDel.ok ? `${bDel.value.s3VersionsDeleted} versions removed` : String(bDel.error.code));
    await reportGone(b.id, b.key);

    console.log(`\n  (c) 20 random rounds over HTTP: delete on ${baseUrls[0]}, upload on ${baseUrls[1 % baseUrls.length]}`);
    const cookie = await login(baseUrls[0]);
    const tally = { deleteFirst: 0, uploadFirst: 0, bad: 0 };
    for (let round = 1; round <= 20; round++) {
      const created = await postFile(`${baseUrls[0]}/api/files`, cookie, pdf(`s11c round ${round}`));
      const fileId = String(created.body.id);
      const { s3Key } = await prisma.file.findUniqueOrThrow({ where: { id: fileId } });
      const offsetMs = Math.random() * 50;
      const deleteStartsFirst = Math.random() < 0.5;
      const runDelete = () =>
        fetch(`${baseUrls[0]}/api/files/${fileId}`, { method: "DELETE", headers: { Cookie: cookie, Origin: origin } }).then((r) => r.status);
      const runUpload = () =>
        postFile(`${baseUrls[1 % baseUrls.length]}/api/files/${fileId}/versions`, cookie, pdf(`s11c v2 ${round}`)).then((r) => r.status);
      let deleteStatus: Promise<number>;
      let uploadStatus: Promise<number>;
      if (deleteStartsFirst) {
        deleteStatus = runDelete();
        await sleep(offsetMs);
        uploadStatus = runUpload();
      } else {
        uploadStatus = runUpload();
        await sleep(offsetMs);
        deleteStatus = runDelete();
      }
      const [del, up] = await Promise.all([deleteStatus, uploadStatus]);

      const rds = await rdsCounts(fileId);
      const left = await s3State(s3Key);
      let stateOk: boolean;
      if (rds.files === 1) {
        const rows = await prisma.fileVersion.findMany({ where: { fileId } });
        const rdsIds = rows.map((r) => r.s3VersionId).sort().join(",");
        stateOk = left.deleteMarkers === 0 && rdsIds === [...left.versions].sort().join(",");
      } else {
        stateOk = left.versions.length === 0 && left.deleteMarkers === 0 && rds.versions === 0 && rds.shares === 0;
      }
      const outcome = del === 200 && up === 404 ? "deleteFirst" : del === 200 && up === 200 ? "uploadFirst" : "bad";
      if (outcome === "bad" || !stateOk) tally.bad++;
      else tally[outcome]++;
      if (outcome === "bad" || !stateOk) {
        console.log(`  round ${round}: delete ${del}, upload ${up}, file row ${rds.files}, S3 versions ${left.versions.length}, markers ${left.deleteMarkers}`);
      }
    }
    console.log(`  delete won ${tally.deleteFirst} rounds, upload won ${tally.uploadFirst} rounds, bad ${tally.bad}`);
    check("all 20 rounds ended in an allowed outcome with a consistent final state", tally.bad === 0);

    console.log("\n  (d) two deletes at the same time");
    const d = await makeFile(user.id, tempPath, 2);
    const dPause = gate();
    const dReached = gate();
    const firstDelete = track(
      deleteFile(storage, user.id, d.id, { hooks: { afterList: async () => { dReached.open(); await dPause.wait(); } } }, instanceA),
    );
    await dReached.wait();
    const secondDelete = track(deleteFile(storage, user.id, d.id, {}, instanceB));
    check("second delete waits for the lock", await someoneWaitsForALock());
    dPause.open();
    const [d1, d2] = await Promise.all([firstDelete.result, secondDelete.result]);
    check("one returns 200 and the other 404", d1.ok && !d2.ok && d2.error.status === 404, d2.ok ? "both succeeded" : `second ${d2.error.status}`);
    await reportGone(d.id, d.key);

    console.log("\n  (e) lock held longer than the 15 s wait limit");
    const e = await makeFile(user.id, tempPath, 1);
    const ePause = gate();
    const eReached = gate();
    const eUpload = track(
      uploadNewVersion(storage, input(e.id), { beforeCommit: async () => { eReached.open(); await ePause.wait(); } }, instanceA),
    );
    await eReached.wait();
    const started = Date.now();
    const busy = await failure(deleteFile(storage, user.id, e.id, {}, instanceB));
    const waitedS = (Date.now() - started) / 1000;
    check("delete returns 409 FILE_BUSY after about 15 s", busy?.status === 409 && busy?.code === "FILE_BUSY" && waitedS > 14 && waitedS < 18, `${busy?.status} ${busy?.code} after ${waitedS.toFixed(1)} s`);
    ePause.open();
    const eUp = await eUpload.result;
    check("the paused upload still finishes as version 2", eUp.ok && eUp.value.versionNo === 2);
    const eDel = await deleteFile(storage, user.id, e.id, {}, instanceB);
    check("delete works normally once the lock is released", eDel.s3VersionsDeleted === 2);
    await reportGone(e.id, e.key);
  } finally {
    await cleanup();
    await instanceA.$disconnect();
    await instanceB.$disconnect();
  }
}

async function main(): Promise<void> {
  const only = process.argv[2];
  if (only === undefined || only === "retry") await testRetries();
  if (only === undefined || only === "delete") await testDelete();
  if (only === undefined || only === "s11") await testS11();
  if (only === undefined || only === "s8") await testS8();
  console.log(`\n${failures === 0 ? "ALL PASSED" : `${failures} FAILED`}`);
  if (failures > 0) process.exitCode = 1;
}

main()
  .catch((err: unknown) => {
    console.error(`FAIL: tests stopped (${err instanceof Error ? err.message : String(err)})`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

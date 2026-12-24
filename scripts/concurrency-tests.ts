import dotenv from "dotenv";
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ListObjectVersionsCommand } from "@aws-sdk/client-s3";
import { Prisma } from "@prisma/client";
import { loadConfig } from "../src/config";
import { prisma } from "../src/db";
import { createS3Client, createStorage } from "../src/s3";
import type { Storage } from "../src/s3";
import { uploadFirstFile } from "../src/services/files";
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

async function main(): Promise<void> {
  const only = process.argv[2];
  if (only === undefined || only === "retry") await testRetries();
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

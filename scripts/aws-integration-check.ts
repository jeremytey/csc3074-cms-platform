import dotenv from "dotenv";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { GetBucketVersioningCommand, HeadObjectCommand, ListObjectVersionsCommand } from "@aws-sdk/client-s3";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { prisma } from "../src/db";
import { createS3Client, createStorage, isValidVersionId } from "../src/s3";

// the app reads .env too, so a leftover .env with keys must be noticed here
dotenv.config({ quiet: true });

const FORBIDDEN_ENV = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_PROFILE",
  "AWS_DEFAULT_PROFILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_CONFIG_FILE",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_ROLE_ARN",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
  "S3_ENDPOINT",
  // these could point the check at a fake AWS server
  "AWS_ENDPOINT_URL",
  "AWS_ENDPOINT_URL_S3",
  "AWS_ENDPOINT_URL_STS",
  "AWS_EC2_METADATA_SERVICE_ENDPOINT",
];
const IMDS = "http://169.254.169.254/latest";

const env = (name: string): string => (process.env[name] ?? "").trim();
const appUrl = `http://127.0.0.1:${env("PORT") || "3000"}`;

class CheckError extends Error {}

function must(ok: boolean, problem: string): void {
  if (!ok) throw new CheckError(problem);
}

function needEnv(name: string): string {
  must(env(name) !== "", `${name} is not set`);
  return env(name);
}

const results: Array<{ no: number; title: string; ok: boolean; detail: string }> = [];

const TITLES = [
  "EC2 connects to RDS with SSL",
  "Instance role is really in use",
  "S3 reached, ListBucketVersions allowed",
  "Bucket versioning is Enabled",
  "Upload a test file through the app",
  "VersionId in S3 equals the one in RDS",
  "Upload a second version",
  "Download both versions",
  "SHA-256 of both downloads matches",
  "Delete the file through the app",
  "RDS rows are gone",
  "S3 versions and delete markers are gone",
];

function record(no: number, ok: boolean, detail: string): boolean {
  results.push({ no, title: TITLES[no - 1], ok, detail });
  return ok;
}

async function step(no: number, check: () => Promise<string>): Promise<boolean> {
  try {
    return record(no, true, await check());
  } catch (err) {
    if (err instanceof CheckError) return record(no, false, err.message);
    // SDK and Prisma messages can hold hostnames or ARNs, so only the error type is printed
    const e = err as { name?: string; code?: string; $metadata?: { httpStatusCode?: number } };
    return record(no, false, [e.name, e.code, e.$metadata?.httpStatusCode].filter((v) => v !== undefined).join(" "));
  }
}

function skipRest(from: number, to: number, reason: string): void {
  for (let no = from; no <= to; no++) record(no, false, `not checked, ${reason}`);
}

const s3Client = () => createS3Client({ awsRegion: needEnv("AWS_REGION"), s3Endpoint: "" });

async function checkRds(): Promise<string> {
  needEnv("DATABASE_URL");
  await prisma.$queryRaw`SELECT 1`;
  const rows = await prisma.$queryRaw<Array<{ ssl: boolean; version: string | null }>>`
    SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()`;
  must(rows[0]?.ssl === true, "connected, but SSL is not in use");
  return `SELECT 1 ok, ${rows[0].version}`;
}

async function readInstanceId(): Promise<string> {
  try {
    const signal = AbortSignal.timeout(3_000);
    const tokenReply = await fetch(`${IMDS}/api/token`, {
      method: "PUT",
      headers: { "X-aws-ec2-metadata-token-ttl-seconds": "60" },
      signal,
    });
    const token = await tokenReply.text();
    const reply = await fetch(`${IMDS}/meta-data/instance-id`, { headers: { "X-aws-ec2-metadata-token": token }, signal });
    const id = (await reply.text()).trim();
    if (tokenReply.ok && reply.ok && /^i-[0-9a-f]+$/.test(id)) return id;
  } catch {
    // reported below
  }
  throw new CheckError("the instance id could not be read from IMDSv2, is this an EC2 instance?");
}

async function checkInstanceRole(): Promise<string> {
  const problems: string[] = [];
  const setNames = FORBIDDEN_ENV.filter((name) => env(name) !== "");
  if (setNames.length > 0) problems.push(`must not be set: ${setNames.join(", ")}`);

  const homes = new Set([os.homedir(), os.userInfo().homedir]);
  for (const home of homes) {
    for (const name of ["credentials", "config"]) {
      const file = path.join(home, ".aws", name);
      if (existsSync(file)) problems.push(`${file} exists and would be used before the instance role`);
    }
  }

  const expectedAccount = env("EXPECTED_AWS_ACCOUNT_ID");
  const expectedRole = env("EXPECTED_ROLE_NAME");
  if (expectedRole === "") problems.push("EXPECTED_ROLE_NAME is missing, the infrastructure team must supply it");
  if (expectedAccount === "") problems.push("EXPECTED_AWS_ACCOUNT_ID is missing, the infrastructure team must supply it");
  else if (!/^[0-9]{12}$/.test(expectedAccount)) problems.push("EXPECTED_AWS_ACCOUNT_ID is not a 12-digit number");
  must(problems.length === 0, problems.join("; "));

  const instanceId = await readInstanceId();

  const client = s3Client();
  const { accessKeyId } = await client.config.credentials().catch(() => {
    throw new CheckError("the default credential chain found no credentials");
  });
  must(accessKeyId.startsWith("ASIA"), "the S3 client does not use a temporary (ASIA) key");

  // same credential provider as the S3 client, so this is the identity S3 really sees
  const sts = new STSClient({ region: needEnv("AWS_REGION"), credentials: client.config.credentials });
  const identity = await sts.send(new GetCallerIdentityCommand({}), { abortSignal: AbortSignal.timeout(15_000) });
  const match = /^arn:aws:sts::([0-9]{12}):assumed-role\/([^/]+)\/([^/]+)$/.exec(identity.Arn ?? "");
  if (!match) throw new CheckError("the STS identity is not an assumed role");
  const [, account, role, session] = match;
  must(account === expectedAccount && identity.Account === expectedAccount, `the AWS account (ending ${account.slice(-4)}) is not the expected one`);
  must(role === expectedRole, `the role is ${role}, not the expected ${expectedRole}`);
  must(session === instanceId, "the role session does not belong to this EC2 instance");
  return `role ${role}, instance ${instanceId}, account ending ${account.slice(-4)}`;
}

function deniedMeans(message: string) {
  return (err: unknown): never => {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    throw new CheckError(`${message} (${e.name} ${e.$metadata?.httpStatusCode ?? ""})`);
  };
}

async function checkS3List(): Promise<string> {
  // the prefix keeps this working if the policy limits listing to uploads/
  const command = new ListObjectVersionsCommand({ Bucket: needEnv("S3_BUCKET"), Prefix: "uploads/", MaxKeys: 1 });
  await s3Client().send(command).catch(deniedMeans("ListObjectVersions failed, check s3:ListBucketVersions on the bucket ARN"));
  return "ListObjectVersions ok";
}

async function checkVersioning(): Promise<string> {
  const command = new GetBucketVersioningCommand({ Bucket: needEnv("S3_BUCKET") });
  const out = await s3Client().send(command).catch(deniedMeans("GetBucketVersioning failed, check s3:GetBucketVersioning on the bucket ARN"));
  must(out.Status === "Enabled", `versioning is "${out.Status ?? "never enabled"}", it must be Enabled`);
  return "status Enabled";
}

interface Reply {
  status: number;
  body: any;
  cookie: string;
}

let cookie = "";

async function api(method: string, route: string, payload?: { json?: unknown; pdf?: Buffer }): Promise<Reply> {
  const headers: Record<string, string> = { Origin: needEnv("ALLOWED_ORIGINS").split(",")[0].trim() };
  if (cookie !== "") headers.Cookie = cookie;
  let body: string | FormData | undefined;
  if (payload?.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(payload.json);
  } else if (payload?.pdf) {
    body = new FormData();
    body.append("file", new Blob([new Uint8Array(payload.pdf)], { type: "application/pdf" }), "integration-check.pdf");
  }
  const res = await fetch(`${appUrl}${route}`, { method, headers, body, signal: AbortSignal.timeout(100_000) });
  const setCookie = res.headers.getSetCookie().find((c) => c.startsWith("token=")) ?? "";
  return { status: res.status, body: await res.json().catch(() => null), cookie: setCookie.split(";")[0] };
}

async function apiOk(what: string, status: number, ...args: Parameters<typeof api>): Promise<Reply> {
  const reply = await api(...args);
  must(reply.status === status, `${what} returned ${reply.status}, expected ${status}`);
  return reply;
}

const contents = [1, 2].map((n) => Buffer.from(`%PDF-1.4\nintegration check ${n} ${randomUUID()}\n%%EOF\n`, "latin1"));
const downloads: Buffer[] = [];
const userIds: string[] = [];
const file = { id: "", key: "" };

async function uploadFirst(): Promise<string> {
  const password = randomUUID();
  const emails = ["owner", "recipient"].map((label) => `check-${label}-${randomUUID()}@example.com`);
  for (const email of emails) {
    const signup = await apiOk("signup", 201, "POST", "/api/auth/signup", { json: { email, password } });
    userIds.push(signup.body.id);
  }
  cookie = (await apiOk("login", 200, "POST", "/api/auth/login", { json: { email: emails[0], password } })).cookie;

  const upload = await apiOk("upload", 201, "POST", "/api/files", { pdf: contents[0] });
  file.id = upload.body.id;
  file.key = (await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).s3Key;
  await apiOk("share", 201, "POST", `/api/files/${file.id}/shares`, { json: { email: emails[1] } });
  return "upload 201, shared with a second test user 201";
}

async function compareVersionId(): Promise<string> {
  const head = await s3Client().send(new HeadObjectCommand({ Bucket: needEnv("S3_BUCKET"), Key: file.key }));
  must(isValidVersionId(head.VersionId), "S3 reports no real VersionId");
  const row = await prisma.fileVersion.findFirstOrThrow({ where: { fileId: file.id, versionNo: 1 } });
  must(row.s3VersionId === head.VersionId, "the VersionId in RDS is different from S3");
  return "same VersionId, not empty and not null";
}

async function uploadSecond(): Promise<string> {
  const reply = await apiOk("new version", 200, "POST", `/api/files/${file.id}/versions`, { pdf: contents[1] });
  must(reply.body.versionNo === 2, `the new version is number ${reply.body.versionNo}, expected 2`);
  return "new version 200, version 2";
}

async function downloadBoth(): Promise<string> {
  for (const n of [1, 2]) {
    const link = await apiOk(`download link ${n}`, 200, "GET", `/api/files/${file.id}/download?version=${n}`);
    const res = await fetch(link.body.url, { signal: AbortSignal.timeout(60_000) });
    must(res.status === 200, `S3 returned ${res.status} for version ${n}`);
    downloads[n - 1] = Buffer.from(await res.arrayBuffer());
  }
  return "both links 200, both S3 downloads 200";
}

async function compareHashes(): Promise<string> {
  const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  for (const n of [1, 2]) {
    must(downloads[n - 1] !== undefined, `version ${n} was not downloaded`);
    must(sha256(downloads[n - 1]) === sha256(contents[n - 1]), `version ${n} is different from the original`);
  }
  return contents.map((c, i) => `v${i + 1} ${sha256(c).slice(0, 12)}`).join(", ");
}

async function deleteThroughApp(): Promise<string> {
  await apiOk("delete", 200, "DELETE", `/api/files/${file.id}`);
  await apiOk("version list after delete", 404, "GET", `/api/files/${file.id}/versions`);
  return "delete 200, then 404";
}

async function checkRdsGone(): Promise<string> {
  const where = { fileId: file.id };
  const files = await prisma.file.count({ where: { id: file.id } });
  const versions = await prisma.fileVersion.count({ where });
  const shares = await prisma.fileShare.count({ where });
  must(files + versions + shares === 0, `rows left: ${files} file, ${versions} version, ${shares} share`);
  return "0 file, 0 version, 0 share rows";
}

async function checkS3Gone(): Promise<string> {
  const storage = createStorage({ awsRegion: needEnv("AWS_REGION"), s3Endpoint: "", s3Bucket: needEnv("S3_BUCKET") });
  const left = await storage.listAllVersions(file.key, AbortSignal.timeout(30_000)).catch(deniedMeans("the listing failed, so S3 could not be verified"));
  must(left.length === 0, `${left.length} versions or delete markers left`);
  return "0 versions, 0 delete markers";
}

async function removeTestUsers(): Promise<void> {
  if (userIds.length === 0) return;
  if (file.id !== "" && (await prisma.file.count({ where: { id: file.id } })) > 0) {
    await apiOk("clean-up delete", 200, "DELETE", `/api/files/${file.id}`);
  }
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  console.log("Test users removed.");
}

async function run(): Promise<void> {
  const rdsOk = await step(1, checkRds);
  const roleOk = await step(2, checkInstanceRole);
  // with the wrong credentials nothing may touch S3
  if (!roleOk) skipRest(3, 12, "step 2 failed");
  else {
    const listOk = await step(3, checkS3List);
    const versioningOk = await step(4, checkVersioning);
    // a file is only uploaded if it can be checked and deleted again
    if (!rdsOk || !listOk || !versioningOk) skipRest(5, 12, "steps 1 to 4 must pass first");
    else if (!(await step(5, uploadFirst))) skipRest(6, 12, "step 5 failed");
    else {
      await step(6, compareVersionId);
      await step(7, uploadSecond);
      await step(8, downloadBoth);
      await step(9, compareHashes);
      await step(10, deleteThroughApp);
      await step(11, checkRdsGone);
      await step(12, checkS3Gone);
    }
  }

  console.log(`\n${"Step".padEnd(5)}${"Check".padEnd(41)}${"Result".padEnd(8)}Details`);
  for (const r of results) console.log(`${String(r.no).padEnd(5)}${r.title.padEnd(41)}${(r.ok ? "PASS" : "FAIL").padEnd(8)}${r.detail}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${failed === 0 ? "ALL 12 STEPS PASSED" : `${failed} OF 12 STEPS FAILED`}`);
  if (failed > 0) process.exitCode = 1;

  await removeTestUsers().catch((err: unknown) => {
    console.log(`Clean-up FAILED, test user ids: ${userIds.join(", ")} (${err instanceof CheckError ? err.message : (err as { name?: string }).name})`);
    process.exitCode = 1;
  });
}

run()
  .catch((err: unknown) => {
    console.error(`FAIL: the check stopped (${(err as { name?: string }).name})`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

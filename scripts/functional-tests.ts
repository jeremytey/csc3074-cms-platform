import dotenv from "dotenv";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { GetBucketVersioningCommand, ListObjectVersionsCommand } from "@aws-sdk/client-s3";
import { loadConfig } from "../src/config";
import { prisma } from "../src/db";
import { AUTH_LIMIT } from "../src/middleware/rateLimit";
import { createS3Client, createStorage, isValidVersionId } from "../src/s3";
import { DELETE_FAILED } from "../src/services/files";

dotenv.config({ quiet: true });

const PDF_TYPE = "application/pdf";
const F11_REQUESTS = 50;
const MAX_INSTANCES = 4;

const baseUrl = (process.env.BASE_URL || `http://127.0.0.1:${process.env.PORT || 3000}`).replace(/\/+$/, "");
// S3 and RDS are only checked when the app runs on this machine, otherwise .env could point at a different database
const sameMachine = ["127.0.0.1", "localhost"].includes(new URL(baseUrl).hostname);
const config = sameMachine ? loadConfig() : null;
const localStack = config !== null && !config.isProduction && config.s3Endpoint !== "";
const siteOrigin = config ? config.allowedOrigins[0] : new URL(baseUrl).origin;

class Inconclusive extends Error {}
class Skipped extends Error {}

let codes: string[] = [];

function expect(what: string, ok: boolean, detail = ""): void {
  if (!ok) throw new Error(`expected: ${what}${detail ? ` (${detail})` : ""}`);
  console.log(`  ok  ${what}${detail ? `  (${detail})` : ""}`);
}

interface Reply {
  status: number;
  body: any;
  headers: Headers;
}

function expectStatus(label: string, reply: Reply, wanted: number): void {
  codes.push(`${label} ${reply.status}`);
  expect(`${label} returns ${wanted}`, reply.status === wanted, `got ${reply.status}${reply.body?.code ? ` ${reply.body.code}` : ""}`);
}

interface CallOptions {
  cookie?: string;
  json?: unknown;
  file?: { name: string; content: Buffer; type?: string };
  origin?: string | null;
  headers?: Record<string, string>;
  base?: string;
}

async function call(method: string, route: string, options: CallOptions = {}): Promise<Reply> {
  const headers: Record<string, string> = { ...options.headers };
  const origin = options.origin === undefined ? siteOrigin : options.origin;
  if (origin !== null) headers.Origin = origin;
  if (options.cookie) headers.Cookie = options.cookie;

  let body: string | FormData | undefined;
  if (options.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.json);
  } else if (options.file) {
    body = new FormData();
    body.append("file", new Blob([new Uint8Array(options.file.content)], { type: options.file.type ?? PDF_TYPE }), options.file.name);
  }

  const res = await fetch(`${options.base ?? baseUrl}${route}`, { method, headers, body, signal: AbortSignal.timeout(60_000) });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
}

function pdf(label: string): Buffer {
  return Buffer.from(`%PDF-1.4\n${label} ${randomUUID()}\n%%EOF\n`, "latin1");
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function idsIn(reply: Reply): string[] {
  return (reply.body?.files ?? []).map((f: { id: string }) => f.id);
}

async function upload(cookie: string, name: string, content: Buffer): Promise<string> {
  const reply = await call("POST", "/api/files", { cookie, file: { name, content } });
  if (reply.status !== 201) throw new Error(`could not upload ${name} (${reply.status})`);
  return reply.body.id;
}

async function addVersion(cookie: string, fileId: string, content: Buffer): Promise<Reply> {
  return call("POST", `/api/files/${fileId}/versions`, { cookie, file: { name: "report.pdf", content } });
}

async function download(cookie: string, fileId: string, version?: number): Promise<{ versionNo: number; hash: string }> {
  const label = version === undefined ? "download latest" : `download v${version}`;
  const link = await call("GET", `/api/files/${fileId}/download${version === undefined ? "" : `?version=${version}`}`, { cookie });
  expectStatus(label, link, 200);
  const res = await fetch(link.body.url, { signal: AbortSignal.timeout(60_000) });
  codes.push(`S3 ${res.status}`);
  expect(`${label}: the S3 link works`, res.status === 200, `got ${res.status}`);
  return { versionNo: link.body.versionNo, hash: sha256(Buffer.from(await res.arrayBuffer())) };
}

interface TestUser {
  id: string;
  email: string;
  cookie: string;
}

async function createUsers() {
  const password = randomUUID();
  const signUp = async (label: string) => {
    const email = `${label}-${randomUUID()}@example.com`;
    const reply = await call("POST", "/api/auth/signup", { json: { email, password } });
    if (reply.status === 429) throw new Error("signup got 429: wait 15 minutes or restart the app, the limit is 10 per 15 minutes");
    if (reply.status !== 201) throw new Error(`signup returned ${reply.status}`);
    createdUserIds.push(reply.body.id);
    return { id: String(reply.body.id), email, reply };
  };
  const logIn = async (email: string) => {
    const reply = await call("POST", "/api/auth/login", { json: { email, password } });
    const setCookie = reply.headers.getSetCookie().find((c) => c.startsWith("token=")) ?? "";
    if (reply.status !== 200 || setCookie === "") throw new Error(`login returned ${reply.status}`);
    return { reply, setCookie, cookie: setCookie.split(";")[0] };
  };

  const signupA = await signUp("owner");
  const signupB = await signUp("recipient");
  const signupC = await signUp("third");
  const loginA = await logIn(signupA.email);
  const loginB = await logIn(signupB.email);
  const a: TestUser = { id: signupA.id, email: signupA.email, cookie: loginA.cookie };
  const b: TestUser = { id: signupB.id, email: signupB.email, cookie: loginB.cookie };
  return { a, b, c: { id: signupC.id, email: signupC.email }, signup: signupA.reply, login: loginA.reply, setCookie: loginA.setCookie };
}

const createdUserIds: string[] = [];
let usersOnce: ReturnType<typeof createUsers> | undefined;

// one signup and login round for the whole run, the login limit is 10 per 15 minutes
function users() {
  usersOnce ??= createUsers();
  return usersOnce;
}

const report: { fileId?: string; name: string; contents: Buffer[] } = {
  name: `Report-${randomUUID().slice(0, 8)}.pdf`,
  contents: [pdf("version 1"), pdf("version 2")],
};

function mainFile(): string {
  if (!report.fileId) throw new Error("needs the file from F3");
  return report.fileId;
}

async function rdsRows(fileId: string) {
  const [files, versions, shares] = await Promise.all([
    prisma.file.count({ where: { id: fileId } }),
    prisma.fileVersion.count({ where: { fileId } }),
    prisma.fileShare.count({ where: { fileId } }),
  ]);
  return { files, versions, shares };
}

async function s3Entries(key: string): Promise<number> {
  if (!config) throw new Error("no S3 access from here");
  return (await createStorage(config).listAllVersions(key, AbortSignal.timeout(30_000))).length;
}

const children = new Set<ChildProcess>();

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

function runScript(script: string, args: string[], env: Record<string, string>, output: "inherit" | "ignore"): ChildProcess {
  const child = spawn(process.execPath, ["--import", "tsx", script, ...args], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, ...env },
    stdio: ["ignore", output, output],
  });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

// a second copy of the app with other settings and its own rate limit counters
async function startApp(env: Record<string, string> = {}): Promise<string> {
  const port = await freePort();
  const child = runScript("src/server.ts", [], { ...env, PORT: String(port) }, "ignore");
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error("the extra app process stopped at startup");
    const up = await fetch(`${base}/health`).then((r) => r.ok, () => false);
    if (up) return base;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("the extra app process did not start in 10 s");
}

let productionOnce: Promise<string> | undefined;

function productionApp(): Promise<string> {
  productionOnce ??= startApp({
    NODE_ENV: "production",
    DATABASE_URL: `${config!.databaseUrl}&sslmode=require`,
    TRUST_PROXY: "loopback,10.0.0.0/16",
    S3_ENDPOINT: "",
    COOKIE_SECURE: "",
    ALLOW_MISSING_ORIGIN: "",
    AWS_ACCESS_KEY_ID: "",
    AWS_SECRET_ACCESS_KEY: "",
    // so this local copy can never pick up real AWS credentials
    AWS_EC2_METADATA_DISABLED: "true",
    AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
    AWS_CONFIG_FILE: "/dev/null",
  });
  return productionOnce;
}

async function runConcurrencySuite(suite: string): Promise<void> {
  const baseUrls = suite === "delete" ? baseUrl : `${await startApp()},${await startApp()}`;
  const child = runScript("scripts/concurrency-tests.ts", [suite], { BASE_URLS: baseUrls }, "inherit");
  const exitCode = await new Promise<number | null>((resolve) => child.once("exit", resolve));
  codes.push(`${suite} suite exit ${exitCode}`);
  expect(`concurrency-tests.ts ${suite} passed`, exitCode === 0);
}

function localOnly(): void {
  if (!localStack) throw new Skipped("local only (MinIO and local Postgres)");
}

function cookieFlags(setCookie: string): Map<string, string> {
  return new Map(
    setCookie.split(";").slice(1).map((part) => {
      const [name, value = ""] = part.trim().split("=");
      return [name.toLowerCase(), value];
    }),
  );
}

function checkCookie(setCookie: string): void {
  const flags = cookieFlags(setCookie);
  expect("cookie is HttpOnly", flags.has("httponly"));
  expect("cookie is SameSite=Lax", flags.get("samesite")?.toLowerCase() === "lax");
  if (baseUrl.startsWith("https:") || config?.cookieSecure) expect("cookie is Secure", flags.has("secure"));
  else console.log(`  --  plain HTTP, Secure is ${flags.has("secure") ? "on" : "off"}`);
}

function protectedRoutes(fileId: string, userId: string): Array<[string, string]> {
  return [
    ["POST", "/api/auth/logout"],
    ["GET", "/api/files"],
    ["POST", "/api/files"],
    ["POST", `/api/files/${fileId}/versions`],
    ["GET", `/api/files/${fileId}/versions`],
    ["GET", `/api/files/${fileId}/download`],
    ["DELETE", `/api/files/${fileId}`],
    ["GET", "/api/search?q=report"],
    ["GET", `/api/files/${fileId}/shares`],
    ["POST", `/api/files/${fileId}/shares`],
    ["DELETE", `/api/files/${fileId}/shares/${userId}`],
    ["GET", "/api/shared"],
  ];
}

async function f1(): Promise<void> {
  const { signup, login, setCookie } = await users();
  expectStatus("signup", signup, 201);
  expectStatus("login", login, 200);
  checkCookie(setCookie);
}

async function f2(): Promise<void> {
  for (const [method, route] of protectedRoutes(randomUUID(), randomUUID())) {
    const reply = await call(method, route);
    expect(`${method} ${route.replace(/[0-9a-f-]{36}/g, ":id")} without login returns 401`, reply.status === 401, `got ${reply.status}`);
  }
  codes.push("12 routes 401");
}

async function f3(): Promise<void> {
  const { a } = await users();
  const reply = await call("POST", "/api/files", { cookie: a.cookie, file: { name: report.name, content: report.contents[0] } });
  expectStatus("upload", reply, 201);
  report.fileId = reply.body.id;
  const list = await call("GET", "/api/files", { cookie: a.cookie });
  expectStatus("list", list, 200);
  expect("the file is in My files", idsIn(list).includes(mainFile()));
}

async function f4(): Promise<void> {
  const { a } = await users();
  const reply = await addVersion(a.cookie, mainFile(), report.contents[1]);
  expectStatus("new version", reply, 200);
  expect("it is version 2", reply.body.versionNo === 2, `got ${reply.body.versionNo}`);
  const history = await call("GET", `/api/files/${mainFile()}/versions`, { cookie: a.cookie });
  expectStatus("history", history, 200);
  const numbers = history.body.versions.map((v: { versionNo: number }) => v.versionNo).join(",");
  expect("history shows versions 2 and 1", numbers === "2,1", numbers);
}

async function f5(): Promise<void> {
  const { a } = await users();
  const latest = await download(a.cookie, mainFile());
  expect("latest is version 2 and its SHA-256 matches", latest.versionNo === 2 && latest.hash === sha256(report.contents[1]), latest.hash.slice(0, 16));
  const older = await download(a.cookie, mainFile(), 1);
  expect("version 1 SHA-256 matches", older.versionNo === 1 && older.hash === sha256(report.contents[0]), older.hash.slice(0, 16));
}

async function f6(): Promise<void> {
  const { a, b } = await users();
  const tag = randomUUID().slice(0, 8);
  const own = await upload(a.cookie, `Own-${tag}.pdf`, pdf("own"));
  const shared = await upload(b.cookie, `Shared-${tag}.pdf`, pdf("shared"));
  expectStatus("share", await call("POST", `/api/files/${shared}/shares`, { cookie: b.cookie, json: { email: a.email } }), 201);

  for (const q of [`own-${tag}`, `OWN-${tag.toUpperCase()}`]) {
    const reply = await call("GET", `/api/search?q=${q}`, { cookie: a.cookie });
    expectStatus("search own", reply, 200);
    expect(`"${q}" finds only the own file`, idsIn(reply).join() === own);
  }
  const reply = await call("GET", `/api/search?q=SHARED-${tag.toUpperCase()}`, { cookie: a.cookie });
  expectStatus("search shared", reply, 200);
  expect("upper case search finds the shared file", idsIn(reply).join() === shared);
  const byB = await call("GET", `/api/search?q=${tag}`, { cookie: b.cookie });
  expectStatus("search as B", byB, 200);
  expect("B does not find a file that was not shared", idsIn(byB).join() === shared);
}

async function f7(): Promise<void> {
  const { a, b } = await users();
  expectStatus("share", await call("POST", `/api/files/${mainFile()}/shares`, { cookie: a.cookie, json: { email: b.email } }), 201);
  const list = await call("GET", "/api/shared", { cookie: b.cookie });
  expectStatus("B shared list", list, 200);
  expect("the file is in Shared with me", idsIn(list).includes(mainFile()));
  const history = await call("GET", `/api/files/${mainFile()}/versions`, { cookie: b.cookie });
  expectStatus("B versions", history, 200);
  expect("B sees both versions", history.body.versions.length === 2);
  const got = await download(b.cookie, mainFile());
  expect("B gets the right content", got.hash === sha256(report.contents[1]));
}

async function f8(): Promise<void> {
  const { a, b, c } = await users();
  const shares = () => call("GET", `/api/files/${mainFile()}/shares`, { cookie: a.cookie });
  const before = await shares();
  expect("B is a recipient of the file", before.body?.shares?.some((s: { userId: string }) => s.userId === b.id) === true);

  expectStatus("(a) delete", await call("DELETE", `/api/files/${mainFile()}`, { cookie: b.cookie }), 404);
  expectStatus("(b) new version", await addVersion(b.cookie, mainFile(), pdf("not allowed")), 404);
  expectStatus("(c) share", await call("POST", `/api/files/${mainFile()}/shares`, { cookie: b.cookie, json: { email: c.email } }), 404);

  const history = await call("GET", `/api/files/${mainFile()}/versions`, { cookie: a.cookie });
  expect("the file still has 2 versions", history.body?.versions?.length === 2);
  expect("the share list did not change", (await shares()).body.shares.length === before.body.shares.length);
}

async function f9(): Promise<void> {
  const { a, b } = await users();
  const had = await call("GET", `/api/search?q=${report.name}`, { cookie: b.cookie });
  expect("B can find the file before the removal", idsIn(had).includes(mainFile()));
  expectStatus("unshare", await call("DELETE", `/api/files/${mainFile()}/shares/${b.id}`, { cookie: a.cookie }), 200);

  const list = await call("GET", "/api/shared", { cookie: b.cookie });
  expectStatus("B shared list", list, 200);
  expect("gone from Shared with me", !idsIn(list).includes(mainFile()));
  const search = await call("GET", `/api/search?q=${report.name}`, { cookie: b.cookie });
  expectStatus("B search", search, 200);
  expect("search no longer returns it", idsIn(search).length === 0);
  expectStatus("B versions", await call("GET", `/api/files/${mainFile()}/versions`, { cookie: b.cookie }), 404);
  expectStatus("B download", await call("GET", `/api/files/${mainFile()}/download`, { cookie: b.cookie }), 404);
}

async function f10(): Promise<string | void> {
  const { a, b } = await users();
  const fileId = await upload(a.cookie, "delete-me.pdf", pdf("delete 1"));
  for (const n of [2, 3]) {
    const reply = await addVersion(a.cookie, fileId, pdf(`delete ${n}`));
    expect(`version ${n} uploaded`, reply.status === 200 && reply.body.versionNo === n);
  }
  expectStatus("share", await call("POST", `/api/files/${fileId}/shares`, { cookie: a.cookie, json: { email: b.email } }), 201);

  const key = `uploads/${a.id}/${fileId}`;
  if (config) {
    const rows = await rdsRows(fileId);
    expect("before: 1 file, 3 version and 1 share row in RDS", rows.files === 1 && rows.versions === 3 && rows.shares === 1);
    expect("before: 3 versions in S3", (await s3Entries(key)) === 3);
  }

  expectStatus("delete", await call("DELETE", `/api/files/${fileId}`, { cookie: a.cookie }), 200);
  expectStatus("versions after", await call("GET", `/api/files/${fileId}/versions`, { cookie: a.cookie }), 404);
  expectStatus("download after", await call("GET", `/api/files/${fileId}/download`, { cookie: a.cookie }), 404);
  expectStatus("delete again", await call("DELETE", `/api/files/${fileId}`, { cookie: a.cookie }), 404);
  expect("gone from My files", !idsIn(await call("GET", "/api/files", { cookie: a.cookie })).includes(fileId));

  if (!config) return "API only, S3 and RDS not checked from this machine";
  expect("S3 has no versions and no delete markers", (await s3Entries(key)) === 0);
  const rows = await rdsRows(fileId);
  expect("RDS has no file, version or share rows", rows.files + rows.versions + rows.shares === 0);
}

function getOnNewConnection(route: string, cookie: string): Promise<{ status: number; servedBy: string }> {
  const client = baseUrl.startsWith("https:") ? https : http;
  return new Promise((resolve, reject) => {
    // agent: false opens a new TCP connection for this one request
    const req = client.get(`${baseUrl}${route}`, { agent: false, headers: { Cookie: cookie }, timeout: 15_000 }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, servedBy: String(res.headers["x-served-by"] ?? "") }));
    });
    req.on("timeout", () => req.destroy(new Error("request timed out")));
    req.on("error", reject);
  });
}

async function f11(): Promise<void> {
  const { a } = await users();
  const served = new Map<string, number>();
  let ok = 0;
  for (let i = 0; i < F11_REQUESTS; i++) {
    const reply = await getOnNewConnection("/api/files", a.cookie);
    if (reply.status === 200) ok++;
    if (reply.servedBy !== "") served.set(reply.servedBy, (served.get(reply.servedBy) ?? 0) + 1);
  }
  codes.push(`${ok}/${F11_REQUESTS} requests 200`);
  for (const [id, count] of served) console.log(`  --  instance ${id} served ${count} requests`);
  expect(`all ${F11_REQUESTS} requests with one login returned 200`, ok === F11_REQUESTS, `${ok}`);
  if (served.size === 0) throw new Inconclusive("no X-Served-By header, set TEST_SERVED_BY_HEADER=true for this test");
  if (served.size === 1) throw new Inconclusive("only one instance answered");
  expect("at least two instances answered", served.size >= 2, `${served.size}`);
}

async function badLogins(base: string, attempts: number, forwardedFor: (i: number) => string): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < attempts; i++) {
    const reply = await call("POST", "/api/auth/login", {
      base,
      json: { email: "nobody@example.com", password: "wrong-password" },
      headers: { "X-Forwarded-For": forwardedFor(i) },
    });
    statuses.push(reply.status);
    if (reply.status === 429) break;
  }
  return statuses;
}

async function s1(): Promise<void> {
  if (!localStack) {
    // each instance counts on its own, so allow for the largest group size
    const statuses = await badLogins(baseUrl, MAX_INSTANCES * AUTH_LIMIT + 1, (i) => `198.51.100.${i + 1}`);
    codes.push(`429 on attempt ${statuses.length}`);
    expect("429 still happens with a new fake address each time", statuses.at(-1) === 429, `${statuses.length} attempts`);
    return;
  }
  const direct = await badLogins(await startApp({ TRUST_PROXY: "" }), AUTH_LIMIT + 1, (i) => `198.51.100.${i + 1}`);
  codes.push(`direct ${direct.at(-1)} on attempt ${direct.length}`);
  expect(`no trusted proxy: attempt ${AUTH_LIMIT + 1} gets 429`, direct.length === AUTH_LIMIT + 1 && direct.at(-1) === 429, direct.join(","));

  // Nginx and the ALB add the real address on the right of whatever the client sent
  const proxied = await badLogins(await startApp({ TRUST_PROXY: "loopback,10.0.0.0/16" }), AUTH_LIMIT + 1, (i) => `198.51.100.${i + 1}, 203.0.113.7, 10.0.1.20`);
  codes.push(`proxied ${proxied.at(-1)} on attempt ${proxied.length}`);
  expect(`production proxy list: attempt ${AUTH_LIMIT + 1} gets 429`, proxied.length === AUTH_LIMIT + 1 && proxied.at(-1) === 429, proxied.join(","));
}

async function s2(): Promise<void> {
  const { a } = await users();
  const { hostname, port } = new URL(siteOrigin);
  const wrong = ["https://evil.example", `${siteOrigin}.evil.example`, `ftp://${hostname}`, `http://${hostname}:${Number(port || 80) + 1}`, "null"];
  for (const origin of wrong) {
    expectStatus(`Origin ${origin}`, await call("POST", "/api/auth/logout", { cookie: a.cookie, origin }), 403);
  }
}

async function s3(): Promise<void> {
  const { a } = await users();
  const base = localStack ? await productionApp() : baseUrl;
  const post = await call("POST", "/api/files", { base, cookie: a.cookie, origin: null });
  expectStatus("POST", post, 403);
  expect("the reason is the missing Origin", post.body.code === "ORIGIN_MISSING");
  expectStatus("DELETE", await call("DELETE", `/api/files/${randomUUID()}`, { base, cookie: a.cookie, origin: null }), 403);
}

async function s4(): Promise<void> {
  const { a, b, c } = await users();
  const fileId = await upload(a.cookie, "private.pdf", pdf("private"));
  const routes = protectedRoutes(fileId, c.id).filter(([, route]) => route.includes(fileId));
  for (const [method, route] of routes) {
    const options: CallOptions = { cookie: b.cookie };
    if (route.endsWith("/versions") && method === "POST") options.file = { name: "private.pdf", content: pdf("stranger") };
    if (route.endsWith("/shares") && method === "POST") options.json = { email: c.email };
    const reply = await call(method, route, options);
    expect(`stranger: ${method} ${route.replace(/[0-9a-f-]{36}/g, ":id")} returns 404`, reply.status === 404, `got ${reply.status}`);
  }
  codes.push(`${routes.length} file routes 404`);
  const history = await call("GET", `/api/files/${fileId}/versions`, { cookie: a.cookie });
  expectStatus("owner", history, 200);
  expect("the file is unchanged", history.body.versions.length === 1);
}

async function s5(): Promise<void> {
  const { a } = await users();
  const [header, payload, signature] = a.cookie.slice("token=".length).split(".");
  const noneHeader = Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url");
  expectStatus("no cookie", await call("GET", "/api/files"), 401);
  expectStatus("not a token", await call("GET", "/api/files", { cookie: "token=abc" }), 401);
  const flipped = (signature[5] === "A" ? "B" : "A") + signature.slice(6);
  expectStatus("changed signature", await call("GET", "/api/files", { cookie: `token=${header}.${payload}.${signature.slice(0, 5)}${flipped}` }), 401);
  expectStatus("alg none", await call("GET", "/api/files", { cookie: `token=${noneHeader}.${payload}.` }), 401);
  expectStatus("real cookie", await call("GET", "/api/files", { cookie: a.cookie }), 200);
}

async function s6(): Promise<void> {
  const { a } = await users();
  const before = idsIn(await call("GET", "/api/files", { cookie: a.cookie })).length;
  const exe = Buffer.concat([Buffer.from("MZ\x90\x00", "latin1"), Buffer.alloc(200)]);
  const reply = await call("POST", "/api/files", { cookie: a.cookie, file: { name: "setup.pdf", content: exe } });
  expectStatus("exe named .pdf", reply, 400);
  expect("rejected by the signature check", reply.body.code === "SIGNATURE_MISMATCH", reply.body.code);
  expectStatus("plain .exe", await call("POST", "/api/files", { cookie: a.cookie, file: { name: "setup.exe", content: exe } }), 400);
  expect("nothing was stored", idsIn(await call("GET", "/api/files", { cookie: a.cookie })).length === before);
}

async function s7(): Promise<void> {
  const { a, setCookie } = await users();
  checkCookie(setCookie);
  expect("cookie lasts 1 hour", cookieFlags(setCookie).get("max-age") === "3600");
  codes.push("flags ok");
  if (!localStack) return;
  const logout = await call("POST", "/api/auth/logout", { base: await productionApp(), cookie: a.cookie });
  expectStatus("production logout", logout, 200);
  const flags = cookieFlags(logout.headers.getSetCookie()[0] ?? "");
  expect("production mode sets Secure, HttpOnly and SameSite=Lax by default", flags.has("secure") && flags.has("httponly") && flags.get("samesite") === "Lax");
}

async function s8(): Promise<void> {
  localOnly();
  await runConcurrencySuite("s8");
}

async function s9(): Promise<void> {
  localOnly();
  const { a } = await users();
  const client = createS3Client(config!);
  const buckets: Array<[string, string]> = [["suspended", "Suspended"], ["unversioned", ""]];
  for (const [suffix, wanted] of buckets) {
    const bucket = `${config!.s3Bucket}-${suffix}`;
    const status = await client.send(new GetBucketVersioningCommand({ Bucket: bucket })).then((r) => r.Status ?? "", () => "no bucket");
    expect(`scratch bucket is ${wanted || "never versioned"}`, status === wanted, status === "no bucket" ? "run: npm run setup:local -- --scratch" : "");
    const count = async () => {
      const page = await client.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: `uploads/${a.id}/` }));
      return (page.Versions?.length ?? 0) + (page.DeleteMarkers?.length ?? 0);
    };
    const rowsBefore = await prisma.file.count({ where: { userId: a.id } });
    const base = await startApp({ S3_BUCKET: bucket });
    const reply = await call("POST", "/api/files", { base, cookie: a.cookie, file: { name: "bad.pdf", content: pdf("bad bucket") } });
    expectStatus(suffix, reply, 503);
    expect("the code is STORAGE_NOT_READY", reply.body.code === "STORAGE_NOT_READY", reply.body.code);
    expect("nothing was written to the bucket", (await count()) === 0);
    expect("no RDS row was added", (await prisma.file.count({ where: { userId: a.id } })) === rowsBefore);
  }

  for (const bad of [undefined, null, "", "   ", "null"]) {
    expect(`VersionId ${JSON.stringify(bad) ?? "undefined"} is rejected`, !isValidVersionId(bad));
  }
  expect("a normal VersionId is accepted", isValidVersionId("3sL4kqtJlcpXroDTDmJ.rmSpXd3dIbrHY"));
  codes.push("5 bad VersionIds rejected");
}

async function s10(): Promise<void> {
  localOnly();
  const { a } = await users();
  const fileId = await upload(a.cookie, "s3-down.pdf", pdf("s3 down 1"));
  await addVersion(a.cookie, fileId, pdf("s3 down 2"));
  const key = `uploads/${a.id}/${fileId}`;

  // nothing listens on port 1, so for this copy of the app S3 is down
  const base = await startApp({ S3_ENDPOINT: "http://127.0.0.1:1" });
  const failed = await call("DELETE", `/api/files/${fileId}`, { base, cookie: a.cookie });
  expectStatus("delete, S3 down", failed, 502);
  expect("DELETE_INCOMPLETE with the agreed message only", failed.body.code === "DELETE_INCOMPLETE" && failed.body.error === DELETE_FAILED && Object.keys(failed.body).length === 2);
  const rows = await rdsRows(fileId);
  expect("every RDS row is kept", rows.files === 1 && rows.versions === 2);
  expect("both S3 versions are kept", (await s3Entries(key)) === 2);

  expectStatus("delete again, S3 back", await call("DELETE", `/api/files/${fileId}`, { cookie: a.cookie }), 200);
  const after = await rdsRows(fileId);
  expect("S3 and RDS are both empty", (await s3Entries(key)) === 0 && after.files + after.versions === 0);

  await runConcurrencySuite("delete");
}

async function s11(): Promise<void> {
  localOnly();
  await runConcurrencySuite("s11");
}

const tests: Array<[string, string, () => Promise<string | void>]> = [
  ["F1", "Sign up and login", f1],
  ["F2", "Authentication restriction", f2],
  ["F3", "Upload file", f3],
  ["F4", "Upload new version", f4],
  ["F5", "Download file", f5],
  ["F6", "Search files", f6],
  ["F7", "Share file", f7],
  ["F8", "Access permission", f8],
  ["F9", "Remove sharing", f9],
  ["F10", "Delete file", f10],
  ["F11", "Login across instances", f11],
  ["S1", "Spoofed X-Forwarded-For", s1],
  ["S2", "Wrong Origin", s2],
  ["S3", "Missing Origin (production mode)", s3],
  ["S4", "Stranger gets 404", s4],
  ["S5", "No login gets 401", s5],
  ["S6", "Renamed .exe rejected", s6],
  ["S7", "Cookie flags", s7],
  ["S8", "Ten parallel new versions", s8],
  ["S9", "Bad bucket versioning", s9],
  ["S10", "Delete failure keeps RDS", s10],
  ["S11", "Delete vs new version", s11],
];

async function cleanUp(): Promise<void> {
  if (!usersOnce) return;
  const { a, b } = await usersOnce;
  for (const user of [a, b]) {
    for (const id of idsIn(await call("GET", "/api/files", { cookie: user.cookie }))) {
      const reply = await call("DELETE", `/api/files/${id}`, { cookie: user.cookie });
      if (reply.status !== 200) throw new Error(`file ${id} was not deleted (${reply.status})`);
    }
  }
  if (config) await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
}

async function run(): Promise<void> {
  const wanted = process.argv.slice(2).map((id) => id.toUpperCase());
  const unknown = wanted.filter((id) => !tests.some(([known]) => known === id));
  if (unknown.length > 0) throw new Error(`unknown test ${unknown.join(", ")}`);
  const selected = tests.filter(([id]) => wanted.length === 0 || wanted.includes(id));
  // S1 uses up the login limit when it runs against a real deployment, so it goes last
  const order = [...selected.filter(([id]) => id !== "S1"), ...selected.filter(([id]) => id === "S1")];

  console.log(`Target ${baseUrl}, Origin ${siteOrigin}, S3 and RDS checks ${config ? "on" : "off"}`);
  const results = new Map<string, { result: string; detail: string }>();
  for (const [id, name, test] of order) {
    console.log(`\n${id}  ${name}`);
    codes = [];
    let result = "PASS";
    let note = "";
    try {
      note = (await test()) ?? "";
    } catch (err) {
      result = err instanceof Inconclusive ? "INCONCLUSIVE" : err instanceof Skipped ? "SKIPPED" : "FAIL";
      note = err instanceof Error ? err.message : String(err);
      console.log(`  ${result}  ${note}`);
    }
    results.set(id, { result, detail: [...codes, note].filter((t) => t !== "").join("; ") });
  }

  await cleanUp().catch((err: unknown) => console.log(`\nClean-up did not finish: ${err instanceof Error ? err.message : String(err)}`));

  console.log(`\n${"ID".padEnd(4)} ${"Test".padEnd(33)} ${"Result".padEnd(13)} Status codes and notes`);
  for (const [id, name] of selected) {
    const { result, detail } = results.get(id)!;
    console.log(`${id.padEnd(4)} ${name.padEnd(33)} ${result.padEnd(13)} ${detail}`);
  }
  const count = (wantedResult: string) => [...results.values()].filter((r) => r.result === wantedResult).length;
  console.log(`\nPASS ${count("PASS")}, FAIL ${count("FAIL")}, INCONCLUSIVE ${count("INCONCLUSIVE")}, SKIPPED ${count("SKIPPED")}`);
  if (count("FAIL") > 0) process.exitCode = 1;
}

run()
  .catch((err: unknown) => {
    console.error(`FAIL: tests stopped (${err instanceof Error ? err.message : String(err)})`);
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const child of children) child.kill();
    await prisma.$disconnect();
  });

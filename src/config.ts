import { isIP } from "node:net";

export interface Config {
  nodeEnv: "development" | "production";
  isProduction: boolean;
  port: number;
  databaseUrl: string;
  jwtSecret: string;
  s3Bucket: string;
  awsRegion: string;
  s3Endpoint: string;
  allowedOrigins: string[];
  cookieSecure: boolean;
  cookieSecureWarning: boolean;
  trustProxy: string;
  allowMissingOrigin: boolean;
  testServedByHeader: boolean;
}

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super("Invalid configuration");
  }
}

type Env = Record<string, string | undefined>;

function isProxyEntry(entry: string): boolean {
  if (entry === "loopback" || entry === "linklocal" || entry === "uniquelocal") return true;
  const [ip, bits, extra] = entry.split("/");
  const version = isIP(ip);
  if (version === 0 || extra !== undefined) return false;
  if (bits === undefined) return true;
  return /^[0-9]{1,3}$/.test(bits) && Number(bits) <= (version === 4 ? 32 : 128);
}

export function loadConfig(env: Env = process.env): Config {
  const problems: string[] = [];
  const fail = (name: string, why: string) => problems.push(`${name}: ${why}`);

  const text = (name: string): string => (env[name] ?? "").trim();

  const required = (name: string): string => {
    const value = text(name);
    if (value === "") fail(name, "is missing");
    return value;
  };

  const bool = (name: string): boolean | undefined => {
    const value = text(name).toLowerCase();
    if (value === "") return undefined;
    if (value === "true") return true;
    if (value === "false") return false;
    fail(name, 'must be "true" or "false"');
    return undefined;
  };

  const nodeEnvRaw = text("NODE_ENV") || "development";
  if (nodeEnvRaw !== "development" && nodeEnvRaw !== "production") {
    fail("NODE_ENV", 'must be "development" or "production"');
  }
  const nodeEnv = nodeEnvRaw === "production" ? "production" : "development";
  const isProduction = nodeEnv === "production";

  const portRaw = text("PORT") || "3000";
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail("PORT", "must be a number from 1 to 65535");

  const databaseUrl = required("DATABASE_URL");
  if (isProduction && databaseUrl !== "" && !databaseUrl.includes("sslmode=require")) {
    fail("DATABASE_URL", "must include sslmode=require in production");
  }

  const jwtSecret = required("JWT_SECRET");
  if (jwtSecret !== "" && jwtSecret.length < 32) fail("JWT_SECRET", "must be at least 32 characters");

  const s3Bucket = required("S3_BUCKET");
  const awsRegion = required("AWS_REGION");
  const s3Endpoint = text("S3_ENDPOINT");
  if (isProduction && s3Endpoint !== "") fail("S3_ENDPOINT", "must be empty in production");

  const allowedOrigins = required("ALLOWED_ORIGINS")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o !== "");
  for (const origin of allowedOrigins) {
    let valid = false;
    try {
      const url = new URL(origin);
      valid = (url.protocol === "http:" || url.protocol === "https:") && url.origin === origin;
    } catch {
      valid = false;
    }
    if (!valid) {
      fail("ALLOWED_ORIGINS", "every entry must be an exact origin such as https://example.com (no path or trailing slash)");
      break;
    }
  }

  // production defaults to Secure, development defaults to not Secure
  const cookieSetting = bool("COOKIE_SECURE");
  const cookieSecure = isProduction ? cookieSetting !== false : cookieSetting === true;
  const cookieSecureWarning = isProduction && !cookieSecure;

  // never "true" or a hop count: then any client could fake its address in X-Forwarded-For
  const trustProxy = text("TRUST_PROXY");
  if (trustProxy !== "" && !trustProxy.split(",").every((e) => isProxyEntry(e.trim()))) {
    fail("TRUST_PROXY", "must list trusted proxies such as loopback,10.0.0.0/16 (true, * or a number are not allowed)");
  }
  // behind Nginx an empty list would give every client the same address and one shared rate limit
  if (isProduction && trustProxy === "") fail("TRUST_PROXY", "must be set in production, for example loopback,10.0.0.0/16");

  const allowMissingOrigin = bool("ALLOW_MISSING_ORIGIN") ?? false;
  if (isProduction && allowMissingOrigin) fail("ALLOW_MISSING_ORIGIN", "must not be true in production");
  const testServedByHeader = bool("TEST_SERVED_BY_HEADER") ?? false;

  // production must use the EC2 instance role, so no keys in the environment
  if (isProduction) {
    for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]) {
      if (text(name) !== "") fail(name, "must not be set in production (the EC2 instance role is used)");
    }
  }

  if (problems.length > 0) throw new ConfigError(problems);

  return {
    nodeEnv,
    isProduction,
    port,
    databaseUrl,
    jwtSecret,
    s3Bucket,
    awsRegion,
    s3Endpoint,
    allowedOrigins,
    cookieSecure,
    cookieSecureWarning,
    trustProxy,
    allowMissingOrigin,
    testServedByHeader,
  };
}

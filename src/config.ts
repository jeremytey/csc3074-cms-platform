// Reads and checks environment variables (plan section 4).
// Problems are reported by variable NAME only. A value is never printed.

export interface Config {
  nodeEnv: "development" | "production";
  isProduction: boolean;
  port: number;
  databaseUrl: string;
  jwtSecret: string;
  s3Bucket: string;
  awsRegion: string;
  s3Endpoint: string; // empty string = real AWS S3
  allowedOrigins: string[];
  cookieSecure: boolean;
  cookieSecureWarning: boolean; // true when production runs with Secure cookies off on purpose
  trustProxy: string; // raw value, applied to Express in Stage 6
  allowMissingOrigin: boolean;
  testServedByHeader: boolean;
}

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super("Invalid configuration");
  }
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  const problems: string[] = [];
  const fail = (name: string, why: string) => problems.push(`${name}: ${why}`);

  const text = (name: string): string => (env[name] ?? "").trim();

  // Required, non-empty string.
  const required = (name: string): string => {
    const value = text(name);
    if (value === "") fail(name, "is missing");
    return value;
  };

  // Strict true/false. Empty means "use the default". Anything else is an error.
  const bool = (name: string): boolean | undefined => {
    const value = text(name).toLowerCase();
    if (value === "") return undefined;
    if (value === "true") return true;
    if (value === "false") return false;
    fail(name, 'must be "true" or "false"');
    return undefined;
  };

  // NODE_ENV
  const nodeEnvRaw = text("NODE_ENV") || "development";
  if (nodeEnvRaw !== "development" && nodeEnvRaw !== "production") {
    fail("NODE_ENV", 'must be "development" or "production"');
  }
  const nodeEnv = nodeEnvRaw === "production" ? "production" : "development";
  const isProduction = nodeEnv === "production";

  // PORT
  const portRaw = text("PORT") || "3000";
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail("PORT", "must be a number from 1 to 65535");

  // DATABASE_URL (production needs TLS to RDS)
  const databaseUrl = required("DATABASE_URL");
  if (isProduction && databaseUrl !== "" && !databaseUrl.includes("sslmode=require")) {
    fail("DATABASE_URL", "must include sslmode=require in production");
  }

  // JWT_SECRET
  const jwtSecret = required("JWT_SECRET");
  if (jwtSecret !== "" && jwtSecret.length < 32) fail("JWT_SECRET", "must be at least 32 characters");

  // S3
  const s3Bucket = required("S3_BUCKET");
  const awsRegion = required("AWS_REGION");
  const s3Endpoint = text("S3_ENDPOINT");
  if (isProduction && s3Endpoint !== "") fail("S3_ENDPOINT", "must be empty in production");

  // ALLOWED_ORIGINS: exact origins only (scheme + host + port, no path, no trailing slash)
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

  // Cookies: always an explicit true/false, never "auto".
  // Production: Secure ON unless COOKIE_SECURE=false was set on purpose (then a warning is logged at startup).
  // Development: Secure OFF unless COOKIE_SECURE=true.
  const cookieSetting = bool("COOKIE_SECURE");
  const cookieSecure = isProduction ? cookieSetting !== false : cookieSetting === true;
  const cookieSecureWarning = isProduction && !cookieSecure;

  // Origin check switches
  const allowMissingOrigin = bool("ALLOW_MISSING_ORIGIN") ?? false;
  if (isProduction && allowMissingOrigin) fail("ALLOW_MISSING_ORIGIN", "must not be true in production");
  const testServedByHeader = bool("TEST_SERVED_BY_HEADER") ?? false;

  // In production the app must use the EC2 instance role only (SDK default credential chain).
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
    trustProxy: text("TRUST_PROXY"),
    allowMissingOrigin,
    testServedByHeader,
  };
}

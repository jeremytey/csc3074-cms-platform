import os from "node:os";

type Level = "info" | "warn" | "error";

// One JSON line per event, written to stdout (systemd / CloudWatch pick it up).
// Callers pass selected fields only. Never pass passwords, tokens, cookies or DATABASE_URL.
function write(level: Level, event: string, fields: Record<string, unknown> = {}): void {
  const line = {
    time: new Date().toISOString(),
    level,
    event,
    instance: os.hostname(),
    ...fields,
  };
  process.stdout.write(JSON.stringify(line) + "\n");
}

export const logger = {
  info: (event: string, fields?: Record<string, unknown>) => write("info", event, fields),
  warn: (event: string, fields?: Record<string, unknown>) => write("warn", event, fields),
  error: (event: string, fields?: Record<string, unknown>) => write("error", event, fields),
};

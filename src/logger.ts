import os from "node:os";

type Level = "info" | "warn" | "error";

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

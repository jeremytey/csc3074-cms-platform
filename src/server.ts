import dotenv from "dotenv";
import { ConfigError, loadConfig } from "./config";
import { createApp } from "./app";
import { logger } from "./logger";

// Load .env for local development. Variables already set in the environment win.
dotenv.config({ quiet: true });

let config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    for (const problem of err.problems) {
      logger.error("config_invalid", { problem });
    }
  } else {
    logger.error("config_failed");
  }
  process.exit(1);
}

if (config.cookieSecureWarning) {
  logger.warn("COOKIE_SECURE_DISABLED", {
    message: "COOKIE_SECURE=false in production: cookies are sent without the Secure flag",
  });
}

const app = createApp(config);

// Express listens on loopback only. Nginx (same machine) is the public entry point.
const server = app.listen(config.port, "127.0.0.1", () => {
  logger.info("server_started", { port: config.port, env: config.nodeEnv });
});

function shutdown(signal: string): void {
  logger.info("server_stopping", { signal });
  server.close(() => process.exit(0));
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

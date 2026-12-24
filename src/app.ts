import express from "express";
import cookieParser from "cookie-parser";
import type { Config } from "./config";
import type { Storage } from "./s3";
import { healthRouter } from "./routes/health";
import { authRouter } from "./routes/auth";
import { filesRouter } from "./routes/files";
import { versionsRouter } from "./routes/versions";
import { sharesRouter } from "./routes/shares";
import { searchRouter } from "./routes/search";
import { sharedRouter } from "./routes/shared";
import { requireAuth } from "./middleware/auth";
import { errorHandler } from "./middleware/errors";
import { originCheck } from "./middleware/originCheck";
import { createRateLimiters } from "./middleware/rateLimit";

export function createApp(config: Config, storage: Storage) {
  const app = express();

  app.disable("x-powered-by");
  // only Nginx (loopback) and the ALB (VPC range) are trusted, never "true"
  if (config.trustProxy !== "") app.set("trust proxy", config.trustProxy);

  // before the rate limits, the load balancer checks this often
  app.use(healthRouter);

  const limits = createRateLimiters();
  app.use("/api", limits.api);
  app.use(["/api/auth/signup", "/api/auth/login"], limits.auth);
  app.use("/api", originCheck(config));

  app.use(express.json({ limit: "100kb" }));
  app.use(cookieParser());

  app.use("/api/auth", authRouter(config));

  // every other /api route needs a logged in user
  app.use("/api", requireAuth(config));

  app.use("/api/files", filesRouter(storage));
  app.use("/api/files", versionsRouter(storage));
  app.use("/api/files", sharesRouter());
  app.use("/api/search", searchRouter());
  app.use("/api/shared", sharedRouter());

  app.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  app.use(errorHandler);

  return app;
}

import express from "express";
import cookieParser from "cookie-parser";
import type { Config } from "./config";
import { healthRouter } from "./routes/health";
import { authRouter } from "./routes/auth";
import { requireAuth } from "./middleware/auth";

export function createApp(config: Config) {
  const app = express();

  app.disable("x-powered-by");

  app.use(healthRouter);

  app.use(express.json({ limit: "100kb" }));
  app.use(cookieParser());

  app.use("/api/auth", authRouter(config));

  // every other /api route needs a logged in user
  app.use("/api", requireAuth(config));

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  return app;
}

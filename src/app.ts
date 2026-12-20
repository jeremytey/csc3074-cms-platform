import express from "express";
import type { Config } from "./config";
import { healthRouter } from "./routes/health";

export function createApp(_config: Config) {
  const app = express();

  app.disable("x-powered-by");

  app.use(healthRouter);

  return app;
}

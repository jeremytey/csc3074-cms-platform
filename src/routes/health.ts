import { Router } from "express";

export const healthRouter = Router();

// no database or S3 call here, the load balancer hits this often
healthRouter.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

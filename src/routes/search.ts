import { Router } from "express";
import { prisma } from "../db";
import { AppError } from "../middleware/errors";
import { fileSummary, latestVersionOnly } from "../services/files";

const MAX_QUERY_LENGTH = 100;
const MAX_RESULTS = 50;

export function searchRouter(): Router {
  const router = Router();

  router.get("/", async (req, res, next) => {
    try {
      const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
      if (q === "" || q.length > MAX_QUERY_LENGTH) {
        throw new AppError(400, "BAD_QUERY", `Search text must be 1 to ${MAX_QUERY_LENGTH} characters`);
      }
      const userId = req.userId!;
      // Prisma passes % and _ to ILIKE as wildcards, so escape them to search for the literal text
      const pattern = q.replace(/[\\%_]/g, (c) => `\\${c}`);

      // only files the user owns or that were shared with them
      const files = await prisma.file.findMany({
        where: {
          originalName: { contains: pattern, mode: "insensitive" },
          OR: [{ userId }, { shares: { some: { sharedWithUserId: userId } } }],
        },
        orderBy: { createdAt: "desc" },
        take: MAX_RESULTS,
        include: { versions: latestVersionOnly, user: { select: { email: true } } },
      });

      res.json({
        files: files.map((f) => ({
          ...fileSummary(f),
          access: f.userId === userId ? "owner" : "recipient",
          ownerEmail: f.userId === userId ? undefined : f.user.email,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

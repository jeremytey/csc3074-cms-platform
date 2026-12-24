import { Router } from "express";
import { prisma } from "../db";
import { fileSummary, latestVersionOnly } from "../services/files";

export function sharedRouter(): Router {
  const router = Router();

  router.get("/", async (req, res, next) => {
    try {
      const shares = await prisma.fileShare.findMany({
        where: { sharedWithUserId: req.userId! },
        orderBy: { createdAt: "desc" },
        include: { file: { include: { versions: latestVersionOnly, user: { select: { email: true } } } } },
      });
      res.json({
        files: shares.map((s) => ({ ...fileSummary(s.file), ownerEmail: s.file.user.email, sharedAt: s.createdAt })),
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

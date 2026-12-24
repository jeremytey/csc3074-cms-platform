import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { AppError } from "./errors";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;

// disk storage in the OS temp folder, so a 10 MB upload does not sit in RAM
const single = multer({
  storage: multer.diskStorage({}),
  limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 5, parts: 6 },
  defParamCharset: "utf8",
}).single("file");

export function uploadFile(req: Request, res: Response, next: NextFunction): void {
  single(req, res, (err: unknown) => {
    if (!err) {
      next();
      return;
    }
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        next(new AppError(413, "FILE_TOO_LARGE", "The file is larger than 10 MB"));
        return;
      }
      next(new AppError(400, "BAD_UPLOAD", "Please send exactly one file in the field named file"));
      return;
    }
    next(err);
  });
}

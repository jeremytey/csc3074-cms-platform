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
    // the form parser throws plain errors for a cut-off or malformed body, system errors have a code
    if (err instanceof Error && !(err instanceof multer.MulterError) && (err as { code?: unknown }).code === undefined) {
      next(new AppError(400, "BAD_UPLOAD", "The upload was cut off or badly formed. Please try again."));
      return;
    }
    next(err);
  });
}

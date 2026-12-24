import { open } from "node:fs/promises";
import path from "node:path";

const PDF = Buffer.from("%PDF-", "latin1");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

interface FileType {
  contentType: string;
  signature: Buffer;
}

const ALLOWED: Record<string, FileType> = {
  pdf: { contentType: "application/pdf", signature: PDF },
  png: { contentType: "image/png", signature: PNG },
  jpg: { contentType: "image/jpeg", signature: JPEG },
  jpeg: { contentType: "image/jpeg", signature: JPEG },
  docx: { contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", signature: ZIP },
  xlsx: { contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", signature: ZIP },
  pptx: { contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", signature: ZIP },
};

export function allowedType(fileName: string, clientMimeType: string): FileType | null {
  const ext = path.extname(fileName).slice(1).toLowerCase();
  const type = Object.hasOwn(ALLOWED, ext) ? ALLOWED[ext] : undefined;
  if (!type || clientMimeType.toLowerCase() !== type.contentType) return null;
  return type;
}

export async function hasSignature(filePath: string, signature: Buffer): Promise<boolean> {
  const handle = await open(filePath, "r");
  try {
    const head = Buffer.alloc(signature.length);
    const { bytesRead } = await handle.read(head, 0, signature.length, 0);
    return bytesRead === signature.length && head.equals(signature);
  } finally {
    await handle.close();
  }
}

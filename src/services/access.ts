import type { PrismaClient } from "@prisma/client";
import { prisma } from "../db";

export type Access = "owner" | "recipient" | "none";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

export async function getAccess(userId: string, fileId: string, db: PrismaClient = prisma): Promise<Access> {
  if (!isUuid(fileId)) return "none";
  const file = await db.file.findUnique({
    where: { id: fileId },
    select: { userId: true, shares: { where: { sharedWithUserId: userId }, select: { id: true } } },
  });
  if (!file) return "none";
  if (file.userId === userId) return "owner";
  return file.shares.length > 0 ? "recipient" : "none";
}

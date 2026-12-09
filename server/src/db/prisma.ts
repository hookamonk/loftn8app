import { PrismaClient } from "@prisma/client";

export const prisma = new PrismaClient();

/** A write hit a unique index (Prisma P2002): two requests raced for the same value. */
export function isUniqueViolation(error: unknown) {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2002";
}

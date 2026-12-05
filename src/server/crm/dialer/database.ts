import type { Prisma, PrismaClient } from "@prisma/client";

export type DialerDatabase =
  | Prisma.TransactionClient
  | PrismaClient;

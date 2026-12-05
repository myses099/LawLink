import type { Prisma, PrismaClient } from "@prisma/client";
import {
  buildNameProbes,
  normalizeOrgName,
} from "@/lib/conflicts/name-normalize";
import { prisma } from "@/lib/prisma";

type DialerDatabase =
  | Prisma.TransactionClient
  | PrismaClient;

/**
 * 归一企业名相同、但不存在同一 Client ID/USCC 的档案，只用于自动外呼
 * 候选复核；调用方不得据此写入永久禁呼。
 */
export async function hasFuzzyCompanyDialConflict(
  clientId: string,
  db: DialerDatabase = prisma,
) {
  const source = await db.client.findUnique({
    where: { id: clientId },
    select: {
      id: true,
      name: true,
      type: true,
      idNumberBlind: true,
      deletedAt: true,
    },
  });
  if (
    !source ||
    source.deletedAt ||
    !["COMPANY", "ORGANIZATION"].includes(source.type)
  ) {
    return false;
  }

  const normalizedName = normalizeOrgName(source.name);
  if (!normalizedName) return false;
  const probes = [
    ...new Set([
      source.name.trim(),
      normalizedName,
      ...buildNameProbes(source.name),
    ]),
  ].filter(Boolean);
  if (probes.length === 0) return false;

  const candidates = await db.client.findMany({
    where: {
      id: { not: source.id },
      type: { in: ["COMPANY", "ORGANIZATION"] },
      deletedAt: null,
      OR: probes.map((probe) => ({
        name: { contains: probe, mode: "insensitive" as const },
      })),
    },
    select: {
      name: true,
      idNumberBlind: true,
    },
  });

  return candidates.some((candidate) => {
    if (
      source.idNumberBlind &&
      candidate.idNumberBlind === source.idNumberBlind
    ) {
      return false;
    }
    return normalizeOrgName(candidate.name) === normalizedName;
  });
}

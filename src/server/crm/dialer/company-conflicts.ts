import {
  buildNameProbes,
  normalizeOrgName,
} from "@/lib/conflicts/name-normalize";
import { prisma } from "@/lib/prisma";
import type { DialerDatabase } from "./database";

export const FUZZY_COMPANY_CONFLICT_BATCH_SIZE = 50;

export type FuzzyCompanyConflictSource = {
  id: string;
  name: string;
  type: string;
  idNumberBlind: string | null;
  deletedAt: Date | null;
};

const COMPANY_TYPES = new Set(["COMPANY", "ORGANIZATION"]);

export async function findFuzzyCompanyDialConflictClientIds(
  sources: FuzzyCompanyConflictSource[],
  db: DialerDatabase = prisma,
): Promise<Set<string>> {
  const prepared = [
    ...new Map(
      sources
        .filter(
          (source) =>
            !source.deletedAt &&
            COMPANY_TYPES.has(source.type),
        )
        .map((source) => {
          const normalizedName = normalizeOrgName(source.name);
          const probes = [
            ...new Set([
              source.name.trim(),
              normalizedName,
              ...buildNameProbes(source.name),
            ]),
          ].filter(Boolean);
          return [
            source.id,
            {
              source,
              normalizedName,
              probes,
            },
          ] as const;
        })
        .filter(
          ([, value]) =>
            Boolean(value.normalizedName) &&
            value.probes.length > 0,
        ),
    ).values(),
  ];
  const conflicts = new Set<string>();

  for (
    let start = 0;
    start < prepared.length;
    start += FUZZY_COMPANY_CONFLICT_BATCH_SIZE
  ) {
    const batch = prepared.slice(
      start,
      start + FUZZY_COMPANY_CONFLICT_BATCH_SIZE,
    );
    const probes = [
      ...new Set(batch.flatMap((item) => item.probes)),
    ];
    if (probes.length === 0) continue;

    const candidates = await db.client.findMany({
      where: {
        type: { in: ["COMPANY", "ORGANIZATION"] },
        deletedAt: null,
        OR: probes.map((probe) => ({
          name: { contains: probe, mode: "insensitive" as const },
        })),
      },
      select: {
        id: true,
        name: true,
        idNumberBlind: true,
      },
    });

    for (const source of batch) {
      if (
        candidates.some((candidate) => {
          if (candidate.id === source.source.id) return false;
          if (
            source.source.idNumberBlind &&
            candidate.idNumberBlind ===
              source.source.idNumberBlind
          ) {
            return false;
          }
          return (
            normalizeOrgName(candidate.name) ===
            source.normalizedName
          );
        })
      ) {
        conflicts.add(source.source.id);
      }
    }
  }

  return conflicts;
}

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

  return (
    await findFuzzyCompanyDialConflictClientIds(
      [source],
      db,
    )
  ).has(source.id);
}

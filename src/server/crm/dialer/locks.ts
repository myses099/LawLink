import { Prisma } from "@prisma/client";

export const DIALER_STATE_LOCK_KEY =
  "lawlink:crm-dialer:state-order:v1";

/**
 * Every dialer writer takes this lock before touching a block or client row.
 * The global gate makes the cross-object order deterministic even when a
 * reconciliation consists of several independently resolved block keys.
 */
export async function lockDialerStateTx(
  tx: Prisma.TransactionClient,
) {
  await tx.$executeRaw(Prisma.sql`
    SELECT pg_advisory_xact_lock(
      hashtextextended(${DIALER_STATE_LOCK_KEY}, 0)
    )
  `);
}

export async function setDialerTransactionLockTimeoutTx(
  tx: Prisma.TransactionClient,
  timeoutMs: number,
) {
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0
  ) {
    throw new Error("数据库锁超时预算无效");
  }
  await tx.$executeRaw(Prisma.sql`
    SELECT set_config(
      'lock_timeout',
      ${`${timeoutMs}ms`},
      true
    )
  `);
}

export function dialBlockLockKey(input: {
  scope: string;
  scopeKey: string;
  reason: string;
}) {
  return `${input.scope}:${input.scopeKey}:${input.reason}`;
}

export async function lockDialBlocksTx(
  tx: Prisma.TransactionClient,
  keys: string[],
) {
  await lockDialerStateTx(tx);
  const sortedKeys = [...new Set(keys.filter(Boolean))].sort();
  for (const key of sortedKeys) {
    await tx.$executeRaw(Prisma.sql`
      SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))
    `);
  }
}

export async function lockDialClientsTx(
  tx: Prisma.TransactionClient,
  clientIds: string[],
) {
  await lockDialerStateTx(tx);
  const sortedIds = [
    ...new Set(clientIds.filter(Boolean)),
  ].sort();
  if (sortedIds.length === 0) return [] as Array<{ id: string }>;

  return tx.$queryRaw<Array<{ id: string }>>(
    Prisma.sql`
      SELECT "id"
      FROM "Client"
      WHERE "id" IN (${Prisma.join(sortedIds)})
      ORDER BY "id"
      FOR UPDATE
    `,
  );
}

// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  ClientType,
  CrmDialCommandStatus,
  CrmDialSessionStatus,
  CrmPhoneRole,
  CrmPhoneType,
  Prisma,
  PrismaClient,
} from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const configuredUrl =
  process.env.CRM_DIALER_TEST_DATABASE_URL?.trim() ?? "";
const productionMarker =
  /(^|[-_.])(production|prod|live|shared)([-_.]|$)/i;

function databaseUrlFailure(value: string) {
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return "CRM_DIALER_TEST_DATABASE_URL 无效";
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    return "外呼设备合并测试必须使用 PostgreSQL URL";
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
    return "外呼设备合并测试只允许本地 PostgreSQL";
  }
  const schema = parsed.searchParams.get("schema") ?? "";
  if (!/^crm_dialer_test_[a-z0-9_]+$/.test(schema)) {
    return "外呼设备合并测试必须使用 crm_dialer_test_ 前缀的隔离 schema";
  }
  if (productionMarker.test(schema)) {
    return "外呼设备合并测试 schema 含生产标记";
  }
  return null;
}

const configFailure = databaseUrlFailure(configuredUrl);
if (configuredUrl && configFailure) {
  throw new Error(configFailure);
}

const consolidationMigrationPath = path.join(
  process.cwd(),
  "prisma/migrations/20261208181000_crm_dial_device_consolidation/migration.sql",
);
const frozenUpdatedAt = new Date("2026-01-01T00:00:00.000Z");
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

type Tx = Prisma.TransactionClient;

class RollbackResult<T> extends Error {
  constructor(readonly value: T) {
    super("rollback integration fixture");
    this.name = "RollbackResult";
  }
}

let prisma: PrismaClient;

async function withRolledBackTransaction<T>(
  work: (tx: Tx) => Promise<T>,
) {
  try {
    await prisma.$transaction(
      async (tx) => {
        const value = await work(tx);
        throw new RollbackResult(value);
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
  } catch (error) {
    if (error instanceof RollbackResult) {
      return error.value as T;
    }
    throw error;
  }
  throw new Error("回滚事务未返回结果");
}

async function dropActiveIndexes(tx: Tx) {
  await tx.$executeRawUnsafe(
    `DROP INDEX IF EXISTS "CrmDialDevice_fingerprint_active_key"`,
  );
  await tx.$executeRawUnsafe(
    `DROP INDEX IF EXISTS "CrmDialDevice_user_active_key"`,
  );
}

async function executeConsolidationMigration(tx: Tx) {
  const sql = await readFile(consolidationMigrationPath, "utf8");
  const statements = sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\r\n]*/g, " ")
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
  for (const statement of statements) {
    await tx.$executeRawUnsafe(statement);
  }
}

async function createUser(
  tx: PrismaClient | Tx,
  label: string,
) {
  const runId = randomUUID();
  return tx.user.create({
    data: {
      name: `设备合并测试${label}`,
      email: `dialer-consolidation-${runId}-${label}@example.invalid`,
      passwordHash: "TEST_ONLY",
    },
  });
}

type DeviceOrderingSpec = {
  label: string;
  online: boolean;
  heartbeat: Date | null;
  appVersion: string | null;
  createdAt: Date;
};

async function createDeviceCandidates(
  tx: Tx,
  userId: string,
  runId: string,
  specs: DeviceOrderingSpec[],
) {
  const devices: Array<{ id: string; label: string }> = [];
  for (const spec of specs) {
    const id = `${runId}-${spec.label}`;
    await tx.crmDialDevice.create({
      data: {
        id,
        userId,
        name: `排序设备${spec.label}`,
        tokenHash: hash(`device-token:${id}`),
        fingerprintHash: hash(`device-fingerprint:${id}`),
        online: spec.online,
        lastHeartbeatAt: spec.heartbeat,
        appVersion: spec.appVersion,
        createdAt: spec.createdAt,
      },
    });
    devices.push({ id, label: spec.label });
  }
  return devices;
}

async function runRankingScenario(input: {
  specs: DeviceOrderingSpec[];
  timeZone?: "UTC" | "Pacific/Kiritimati" | "America/Los_Angeles";
}) {
  return withRolledBackTransaction(async (tx) => {
    await dropActiveIndexes(tx);
    const runId = randomUUID();
    const user = await createUser(tx, "ranking");
    const devices = await createDeviceCandidates(
      tx,
      user.id,
      runId,
      input.specs,
    );
    const originalTimeZone = (
      await tx.$queryRaw<Array<{ timeZone: string }>>`
        SELECT current_setting('TimeZone') AS "timeZone"
      `
    )[0]?.timeZone;
    if (!originalTimeZone) {
      throw new Error("无法读取 PostgreSQL session TimeZone");
    }
    try {
      if (input.timeZone) {
        await tx.$executeRawUnsafe(
          `SET LOCAL TIME ZONE '${input.timeZone}'`,
        );
      }
      await executeConsolidationMigration(tx);
      const active = await tx.crmDialDevice.findMany({
        where: { userId: user.id, revokedAt: null },
        select: { id: true },
      });
      expect(active).toHaveLength(1);
      return devices.find(
        (device) => device.id === active[0]?.id,
      )?.label;
    } finally {
      await tx.$queryRawUnsafe(
        `SELECT set_config('TimeZone', $1, true) AS "timeZone"`,
        originalTimeZone,
      );
    }
  });
}

function sqlStateFromError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.match(/Code: `([0-9A-Z]{5})`/)?.[1] ?? null;
}

function expectSqlState(error: unknown, expected: string) {
  expect(sqlStateFromError(error)).toBe(expected);
}

async function insertIndexedDevice(
  tx: Tx,
  input: {
    id: string;
    userId: string;
    fingerprintHash: string | null;
    revoked?: boolean;
  },
) {
  await tx.$executeRawUnsafe(
    `INSERT INTO "CrmDialDevice" (
      "id", "userId", "name", "platform", "tokenHash", "appVersion",
      "fingerprintHash", "online", "lastHeartbeatAt", "revokedAt",
      "revocationReason", "createdAt", "updatedAt"
    ) VALUES (
      $1, $2, $3, 'ANDROID', $4, NULL,
      $5, false, NULL, $6,
      $7, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
    )`,
    input.id,
    input.userId,
    `索引设备${input.id}`,
    hash(`indexed-device-token:${input.id}`),
    input.fingerprintHash,
    input.revoked ? new Date() : null,
    input.revoked ? "TEST_REVOKED" : null,
  );
}

describe.skipIf(!configuredUrl)(
  "外呼设备重复活动记录合并迁移",
  () => {
    beforeAll(() => {
      prisma = new PrismaClient({
        datasources: { db: { url: configuredUrl } },
      });
    });

    afterAll(async () => {
      await prisma?.$disconnect();
    });

    it("按有效在线保留最近心跳设备并对其余设备执行完整的撤销状态收尾", async () => {
      await withRolledBackTransaction(async (tx) => {
        await dropActiveIndexes(tx);
        const runId = randomUUID();
        const heartbeatNow = Date.now();
        const user = await createUser(tx, "state");
        const client = await tx.client.create({
          data: {
            name: `设备合并客户-${runId}`,
            type: ClientType.COMPANY,
          },
        });
        const lead = await tx.salesLead.create({
          data: {
            clientId: client.id,
            title: `设备合并机会-${runId}`,
            ownerId: user.id,
            createdById: user.id,
          },
        });

        const devices = {
          winner: await tx.crmDialDevice.create({
            data: {
              id: `${runId}-online`,
              userId: user.id,
              name: "在线保留设备",
              tokenHash: hash(`state-online-${runId}`),
              fingerprintHash: hash(`state-online-fp-${runId}`),
              online: false,
              lastHeartbeatAt: new Date(heartbeatNow - 30_000),
              appVersion: "1.0.0",
            },
          }),
          first: await tx.crmDialDevice.create({
            data: {
              id: `${runId}-first`,
              userId: user.id,
              name: "重复设备甲",
              tokenHash: hash(`state-first-${runId}`),
              fingerprintHash: hash(`state-first-fp-${runId}`),
              online: true,
              lastHeartbeatAt: new Date(heartbeatNow - 120_000),
              appVersion: "1.3.0",
            },
          }),
          second: await tx.crmDialDevice.create({
            data: {
              id: `${runId}-second`,
              userId: user.id,
              name: "重复设备乙",
              tokenHash: hash(`state-second-${runId}`),
              fingerprintHash: hash(`state-second-fp-${runId}`),
              online: false,
              lastHeartbeatAt: new Date("2026-03-01T00:00:00.000Z"),
              appVersion: "1.2.0",
            },
          }),
          third: await tx.crmDialDevice.create({
            data: {
              id: `${runId}-third`,
              userId: user.id,
              name: "重复设备丙",
              tokenHash: hash(`state-third-${runId}`),
              fingerprintHash: hash(`state-third-fp-${runId}`),
              online: false,
              lastHeartbeatAt: null,
              appVersion: null,
            },
          }),
        };

        const sessions = {
          winner: await tx.crmDialSession.create({
            data: {
              startedById: user.id,
              deviceId: devices.winner.id,
              status: CrmDialSessionStatus.ACTIVE,
            },
          }),
          first: await tx.crmDialSession.create({
            data: {
              startedById: user.id,
              deviceId: devices.first.id,
              status: CrmDialSessionStatus.ACTIVE,
            },
          }),
          second: await tx.crmDialSession.create({
            data: {
              startedById: user.id,
              deviceId: devices.second.id,
              status: CrmDialSessionStatus.PAUSED,
              pauseReason: "LEGACY_PAUSE",
              pausedAt: new Date("2026-02-01T00:00:00.000Z"),
            },
          }),
          thirdDialing: await tx.crmDialSession.create({
            data: {
              startedById: user.id,
              deviceId: devices.third.id,
              status: CrmDialSessionStatus.PAUSED_WECHAT,
              pauseReason: "LEGACY_WECHAT",
              pausedAt: new Date("2026-02-02T00:00:00.000Z"),
            },
          }),
          thirdCallEnded: await tx.crmDialSession.create({
            data: {
              startedById: user.id,
              deviceId: devices.third.id,
              status: CrmDialSessionStatus.ACTIVE,
            },
          }),
          endedHistory: await tx.crmDialSession.create({
            data: {
              startedById: user.id,
              deviceId: devices.second.id,
              status: CrmDialSessionStatus.ENDED,
              endedAt: new Date("2026-02-03T00:00:00.000Z"),
            },
          }),
        };

        const expiresAt = new Date(Date.now() + 5 * 60_000);
        const commandSpecs = [
          {
            key: "pending",
            deviceId: devices.first.id,
            sessionId: sessions.first.id,
            status: CrmDialCommandStatus.PENDING,
          },
          {
            key: "received",
            deviceId: devices.second.id,
            sessionId: sessions.second.id,
            status: CrmDialCommandStatus.RECEIVED,
          },
          {
            key: "dialing",
            deviceId: devices.third.id,
            sessionId: sessions.thirdDialing.id,
            status: CrmDialCommandStatus.DIALING,
          },
          {
            key: "callEnded",
            deviceId: devices.third.id,
            sessionId: sessions.thirdCallEnded.id,
            status: CrmDialCommandStatus.CALL_ENDED,
          },
          {
            key: "completedHistory",
            deviceId: devices.second.id,
            sessionId: sessions.endedHistory.id,
            status: CrmDialCommandStatus.COMPLETED,
          },
        ] as const;
        const commands: Record<
          (typeof commandSpecs)[number]["key"],
          { id: string; companyKey: string; phoneKey: string }
        > = {} as never;

        for (const [index, spec] of commandSpecs.entries()) {
          const companyKey = hash(`state-company-${runId}-${spec.key}`);
          const phone = await tx.crmPhoneNumber.create({
            data: {
              clientId: client.id,
              companyKey,
              phoneKey: hash(`state-phone-${runId}-${spec.key}`),
              normalizedPhone: `1390000000${index}`,
              phoneLast4: String(index + 1).padStart(4, "0"),
              phoneType: CrmPhoneType.MOBILE,
              role: CrmPhoneRole.CONTACT,
              source: "INTEGRATION_TEST",
            },
          });
          commands[spec.key] = await tx.crmDialCommand.create({
            data: {
              sessionId: spec.sessionId,
              deviceId: spec.deviceId,
              requestedById: user.id,
              clientId: client.id,
              salesLeadId: lead.id,
              phoneNumberId: phone.id,
              clientNameSnapshot: client.name,
              salesLeadTitleSnapshot: lead.title,
              companyKey,
              phoneKey: phone.phoneKey,
              phoneType: CrmPhoneType.MOBILE,
              phoneRoleSnapshot: CrmPhoneRole.CONTACT,
              phoneLast4: phone.phoneLast4,
              operationId: `state-command-${runId}-${spec.key}`,
              expiresAt,
              status: spec.status,
            },
          });
        }

        for (const key of [
          "pending",
          "received",
          "dialing",
          "callEnded",
        ] as const) {
          const spec = commandSpecs.find((item) => item.key === key);
          if (!spec) throw new Error(`缺少命令夹具：${key}`);
          await tx.crmDialSession.update({
            where: { id: spec.sessionId },
            data: { currentCommandId: commands[key].id },
          });
        }
        await tx.crmDialSession.update({
          where: { id: sessions.endedHistory.id },
          data: { currentCommandId: commands.completedHistory.id },
        });

        for (const key of [
          "pending",
          "received",
          "dialing",
          "callEnded",
        ] as const) {
          const spec = commandSpecs.find((item) => item.key === key);
          if (!spec) throw new Error(`缺少命令夹具：${key}`);
          await tx.crmCompanyLease.create({
            data: {
              companyKey: commands[key].companyKey,
              sessionId: spec.sessionId,
              commandId: commands[key].id,
              expiresAt,
            },
          });
        }
        await tx.crmDialAttempt.create({
          data: {
            commandId: commands.completedHistory.id,
            companyKey: commands.completedHistory.companyKey,
            phoneKey: commands.completedHistory.phoneKey,
            operatorId: user.id,
            eventOperationId: `state-attempt-${runId}`,
          },
        });

        const allDeviceIds = Object.values(devices).map(
          (device) => device.id,
        );
        const allCommandIds = Object.values(commands).map(
          (command) => command.id,
        );
        const allSessionIds = Object.values(sessions).map(
          (session) => session.id,
        );
        for (const table of ["CrmDialDevice"]) {
          for (const id of allDeviceIds) {
            await tx.$executeRawUnsafe(
              `UPDATE "${table}" SET "updatedAt" = $1 WHERE "id" = $2`,
              frozenUpdatedAt,
              id,
            );
          }
        }
        for (const id of allCommandIds) {
          await tx.$executeRawUnsafe(
            `UPDATE "CrmDialCommand" SET "updatedAt" = $1 WHERE "id" = $2`,
            frozenUpdatedAt,
            id,
          );
        }
        for (const id of allSessionIds) {
          await tx.$executeRawUnsafe(
            `UPDATE "CrmDialSession" SET "updatedAt" = $1 WHERE "id" = $2`,
            frozenUpdatedAt,
            id,
          );
        }

        const beforeCommandCount = await tx.crmDialCommand.count({
          where: { deviceId: { in: allDeviceIds } },
        });
        const beforeSessionCount = await tx.crmDialSession.count({
          where: { deviceId: { in: allDeviceIds } },
        });
        const beforeAttemptCount = await tx.crmDialAttempt.count({
          where: { commandId: { in: allCommandIds } },
        });

        await executeConsolidationMigration(tx);

        const deviceRows = await tx.crmDialDevice.findMany({
          where: { id: { in: allDeviceIds } },
        });
        const activeDevices = deviceRows.filter(
          (device) => device.revokedAt === null,
        );
        expect(activeDevices.map((device) => device.id)).toEqual([
          devices.winner.id,
        ]);
        for (const duplicate of [
          devices.first,
          devices.second,
          devices.third,
        ]) {
          const row = deviceRows.find(
            (device) => device.id === duplicate.id,
          );
          expect(row).toMatchObject({
            online: false,
            revocationReason: "DUPLICATE_CONSOLIDATION",
          });
          expect(row?.revokedAt).not.toBeNull();
          expect(row?.updatedAt.getTime()).toBeGreaterThan(
            frozenUpdatedAt.getTime(),
          );
        }

        const commandRows = await tx.crmDialCommand.findMany({
          where: { id: { in: allCommandIds } },
        });
        for (const key of [
          "pending",
          "received",
          "dialing",
          "callEnded",
        ] as const) {
          expect(
            commandRows.find(
              (command) => command.id === commands[key].id,
            ),
          ).toMatchObject({
            status: CrmDialCommandStatus.CANCELED,
            failureCode: "DEVICE_REVOKED",
          });
        }
        expect(
          commandRows.find(
            (command) =>
              command.id === commands.completedHistory.id,
          ),
        ).toMatchObject({
          status: CrmDialCommandStatus.COMPLETED,
          failureCode: null,
        });
        expect(
          await tx.crmCompanyLease.count({
            where: {
              commandId: {
                in: [
                  commands.pending.id,
                  commands.received.id,
                  commands.dialing.id,
                  commands.callEnded.id,
                ],
              },
            },
          }),
        ).toBe(0);

        const sessionRows = await tx.crmDialSession.findMany({
          where: { id: { in: allSessionIds } },
        });
        for (const key of [
          "pending",
          "received",
          "dialing",
          "callEnded",
        ] as const) {
          const spec = commandSpecs.find((item) => item.key === key);
          if (!spec) throw new Error(`缺少命令夹具：${key}`);
          const session = sessionRows.find(
            (row) => row.id === spec.sessionId,
          );
          expect(session?.currentCommandId).toBeNull();
          expect(session).toMatchObject({
            status: CrmDialSessionStatus.PAUSED,
            pauseReason: "DEVICE_REVOKED",
          });
          expect(session?.pausedAt).not.toBeNull();
          expect(session?.updatedAt.getTime()).toBeGreaterThan(
            frozenUpdatedAt.getTime(),
          );
        }
        expect(
          sessionRows.find(
            (session) => session.id === sessions.winner.id,
          )?.status,
        ).toBe(CrmDialSessionStatus.ACTIVE);
        expect(
          sessionRows.find(
            (session) => session.id === sessions.endedHistory.id,
          ),
        ).toMatchObject({
          status: CrmDialSessionStatus.ENDED,
          pauseReason: null,
          currentCommandId: commands.completedHistory.id,
        });

        expect(
          await tx.crmDialCommand.count({
            where: { deviceId: { in: allDeviceIds } },
          }),
        ).toBe(beforeCommandCount);
        expect(
          await tx.crmDialSession.count({
            where: { deviceId: { in: allDeviceIds } },
          }),
        ).toBe(beforeSessionCount);
        expect(
          await tx.crmDialAttempt.count({
            where: { commandId: { in: allCommandIds } },
          }),
        ).toBe(beforeAttemptCount);
      });
    });

    it("心跳相同时按自然版本、创建时间和 id 确定顺序", async () => {
      const heartbeat = new Date("2026-06-01T00:00:00.000Z");
      const winner = await runRankingScenario({
        specs: [
          {
            label: "a",
            online: false,
            heartbeat,
            appVersion: "1.9.0",
            createdAt: new Date("2026-06-04T00:00:00.000Z"),
          },
          {
            label: "b",
            online: false,
            heartbeat,
            appVersion: "1.10.0",
            createdAt: new Date("2026-06-02T00:00:00.000Z"),
          },
          {
            label: "c",
            online: false,
            heartbeat,
            appVersion: "1.10.0",
            createdAt: new Date("2026-06-03T00:00:00.000Z"),
          },
          {
            label: "d",
            online: false,
            heartbeat,
            appVersion: "1.10.0",
            createdAt: new Date("2026-06-03T00:00:00.000Z"),
          },
        ],
      });

      expect(winner).toBe("d");
    });

    it("心跳全部为空时仍按版本和创建时间唯一保留设备", async () => {
      const winner = await runRankingScenario({
        specs: [
          {
            label: "a",
            online: false,
            heartbeat: null,
            appVersion: "1.2.0",
            createdAt: new Date("2026-06-04T00:00:00.000Z"),
          },
          {
            label: "b",
            online: false,
            heartbeat: null,
            appVersion: "1.3.0",
            createdAt: new Date("2026-06-01T00:00:00.000Z"),
          },
          {
            label: "c",
            online: false,
            heartbeat: null,
            appVersion: "1.3.0",
            createdAt: new Date("2026-06-03T00:00:00.000Z"),
          },
          {
            label: "d",
            online: false,
            heartbeat: null,
            appVersion: "1.2.0",
            createdAt: new Date("2026-06-02T00:00:00.000Z"),
          },
        ],
      });

      expect(winner).toBe("c");
    });

    it("心跳排序不依赖数据库会话时区", async () => {
      const specs: DeviceOrderingSpec[] = [
        {
          label: "old",
          online: false,
          heartbeat: new Date("2026-12-08T00:00:00.000Z"),
          appVersion: "1.2.0",
          createdAt: new Date("2026-12-01T00:00:00.000Z"),
        },
        {
          label: "new",
          online: false,
          heartbeat: new Date("2026-12-08T00:15:00.000Z"),
          appVersion: "1.2.0",
          createdAt: new Date("2026-12-01T00:00:00.000Z"),
        },
      ];

      await expect(
        runRankingScenario({
          specs,
          timeZone: "Pacific/Kiritimati",
        }),
      ).resolves.toBe("new");
      await expect(
        runRankingScenario({
          specs,
          timeZone: "America/Los_Angeles",
        }),
      ).resolves.toBe("new");
    });

    it("有效在线窗口在所有会话时区下均按同一 UTC 边界判断", async () => {
      const heartbeatNow = Date.now();
      const specs: DeviceOrderingSpec[] = [
        {
          label: "recent",
          online: false,
          heartbeat: new Date(heartbeatNow - 30_000),
          appVersion: "1.0.0",
          createdAt: new Date("2026-06-01T00:00:00.000Z"),
        },
        {
          label: "future",
          online: true,
          heartbeat: new Date(heartbeatNow + 5 * 60_000),
          appVersion: "9.0.0",
          createdAt: new Date("2026-06-03T00:00:00.000Z"),
        },
        {
          label: "expired",
          online: true,
          heartbeat: new Date(heartbeatNow - 120_000),
          appVersion: "8.0.0",
          createdAt: new Date("2026-06-02T00:00:00.000Z"),
        },
      ];

      for (const timeZone of [
        "UTC",
        "America/Los_Angeles",
        "Pacific/Kiritimati",
      ] as const) {
        await expect(
          runRankingScenario({ specs, timeZone }),
          timeZone,
        ).resolves.toBe("recent");
      }
    });

    it("活动设备部分唯一索引存在且谓词正确", async () => {
      await withRolledBackTransaction(async (tx) => {
        await dropActiveIndexes(tx);
        await executeConsolidationMigration(tx);
        const indexes = await tx.$queryRaw<
          Array<{
            indexName: string;
            isUnique: boolean;
            isValid: boolean;
            isReady: boolean;
            keyDefinition: string;
            predicate: string | null;
          }>
        >`
          SELECT
            index_class.relname AS "indexName",
            index_catalog.indisunique AS "isUnique",
            index_catalog.indisvalid AS "isValid",
            index_catalog.indisready AS "isReady",
            pg_get_indexdef(
              index_catalog.indexrelid,
              1,
              true
            ) AS "keyDefinition",
            pg_get_expr(
              index_catalog.indpred,
              index_catalog.indrelid
            ) AS "predicate"
          FROM pg_catalog.pg_class AS index_class
          INNER JOIN pg_catalog.pg_namespace AS index_namespace
            ON index_namespace.oid = index_class.relnamespace
          INNER JOIN pg_catalog.pg_index AS index_catalog
            ON index_catalog.indexrelid = index_class.oid
          WHERE index_namespace.nspname = current_schema()
            AND index_class.relname IN (
              'CrmDialDevice_fingerprint_active_key',
              'CrmDialDevice_user_active_key'
            )
          ORDER BY index_class.relname
        `;

        expect(indexes).toEqual([
          expect.objectContaining({
            indexName: "CrmDialDevice_fingerprint_active_key",
            isUnique: true,
            isValid: true,
            isReady: true,
            keyDefinition: '"fingerprintHash"',
            predicate: expect.stringContaining(
              `"fingerprintHash" IS NOT NULL`,
            ),
          }),
          expect.objectContaining({
            indexName: "CrmDialDevice_user_active_key",
            isUnique: true,
            isValid: true,
            isReady: true,
            keyDefinition: '"userId"',
            predicate: expect.stringContaining(`"revokedAt" IS NULL`),
          }),
        ]);
        for (const index of indexes) {
          expect(index.predicate).toContain(`"revokedAt" IS NULL`);
        }
      });
    });

    it("重复活动 fingerprint 插入返回 SQLSTATE 23505", async () => {
      await withRolledBackTransaction(async (tx) => {
        await dropActiveIndexes(tx);
        await executeConsolidationMigration(tx);
        const firstUser = await createUser(tx, "fingerprint-a");
        const secondUser = await createUser(tx, "fingerprint-b");
        const fingerprint = hash(`shared-fingerprint-${randomUUID()}`);
        await insertIndexedDevice(tx, {
          id: `indexed-${randomUUID()}`,
          userId: firstUser.id,
          fingerprintHash: fingerprint,
        });

        let rejection: unknown;
        try {
          await insertIndexedDevice(tx, {
            id: `indexed-${randomUUID()}`,
            userId: secondUser.id,
            fingerprintHash: fingerprint,
          });
        } catch (error) {
          rejection = error;
        }
        expectSqlState(rejection, "23505");
      });
    });

    it("重复活动 user 插入返回 SQLSTATE 23505", async () => {
      await withRolledBackTransaction(async (tx) => {
        await dropActiveIndexes(tx);
        await executeConsolidationMigration(tx);
        const user = await createUser(tx, "user-active");
        await insertIndexedDevice(tx, {
          id: `indexed-${randomUUID()}`,
          userId: user.id,
          fingerprintHash: hash(`user-first-${randomUUID()}`),
        });

        let rejection: unknown;
        try {
          await insertIndexedDevice(tx, {
            id: `indexed-${randomUUID()}`,
            userId: user.id,
            fingerprintHash: null,
          });
        } catch (error) {
          rejection = error;
        }
        expectSqlState(rejection, "23505");
      });
    });

    it("已撤销与空 fingerprint 不受活动 fingerprint 唯一索引限制", async () => {
      await withRolledBackTransaction(async (tx) => {
        await dropActiveIndexes(tx);
        await executeConsolidationMigration(tx);
        const firstUser = await createUser(tx, "exempt-a");
        const secondUser = await createUser(tx, "exempt-b");
        const thirdUser = await createUser(tx, "exempt-c");
        const fingerprint = hash(`exempt-fingerprint-${randomUUID()}`);
        await insertIndexedDevice(tx, {
          id: `indexed-${randomUUID()}`,
          userId: firstUser.id,
          fingerprintHash: fingerprint,
        });
        await insertIndexedDevice(tx, {
          id: `indexed-${randomUUID()}`,
          userId: firstUser.id,
          fingerprintHash: fingerprint,
          revoked: true,
        });
        await insertIndexedDevice(tx, {
          id: `indexed-${randomUUID()}`,
          userId: secondUser.id,
          fingerprintHash: null,
        });
        await insertIndexedDevice(tx, {
          id: `indexed-${randomUUID()}`,
          userId: thirdUser.id,
          fingerprintHash: null,
        });

        expect(
          await tx.crmDialDevice.count({
            where: {
              fingerprintHash: fingerprint,
              revokedAt: null,
            },
          }),
        ).toBe(1);
        expect(
          await tx.crmDialDevice.count({
            where: {
              userId: {
                in: [secondUser.id, thirdUser.id],
              },
              fingerprintHash: null,
              revokedAt: null,
            },
          }),
        ).toBe(2);
      });
    });

    it("SHARE ROW EXCLUSIVE 表锁会阻塞并发插入直到锁释放", async () => {
      const user = await createUser(prisma, "lock");
      let markLocked: () => void = () => undefined;
      let releaseLock: () => void = () => undefined;
      const lockAcquired = new Promise<void>((resolve) => {
        markLocked = resolve;
      });
      const holdLock = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      const holder = prisma
        .$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(
              `SET LOCAL lock_timeout = '5s'`,
            );
            await tx.$executeRawUnsafe(
              `LOCK TABLE "CrmDialDevice" IN SHARE ROW EXCLUSIVE MODE`,
            );
            markLocked();
            await holdLock;
          },
          { maxWait: 5_000, timeout: 10_000 },
        )
        .then(
          () => null,
          (error: unknown) => error,
        );

      await lockAcquired;
      let rejection: unknown;
      try {
        await prisma.$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(
              `SET LOCAL lock_timeout = '250ms'`,
            );
            await insertIndexedDevice(tx, {
              id: `blocked-${randomUUID()}`,
              userId: user.id,
              fingerprintHash: null,
            });
          },
          { maxWait: 5_000, timeout: 10_000 },
        );
      } catch (error) {
        rejection = error;
      } finally {
        releaseLock();
      }

      const holderError = await holder;
      expect(holderError).toBeNull();
      expectSqlState(rejection, "55P03");
    });
  },
);

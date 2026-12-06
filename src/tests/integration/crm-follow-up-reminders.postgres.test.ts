// @vitest-environment node
import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ActionError } from "@/lib/action-error";

const dbHolder = vi.hoisted(() => ({
  client: null as PrismaClient | null,
  managerId: "",
}));

vi.mock("@/lib/prisma", () => {
  const prisma = new Proxy(
    {},
    {
      get(_target, property) {
        const client = dbHolder.client;
        if (!client) {
          throw new Error("CRM 催办集成测试数据库尚未初始化");
        }
        const value = Reflect.get(client as object, property);
        return typeof value === "function" ? value.bind(client) : value;
      },
    },
  );
  return { prisma };
});
vi.mock("@/server/crm/management", () => ({
  requireCrmManagementSession: async () => ({
    user: { id: dbHolder.managerId },
  }),
}));

import { sendCrmFollowUpReminder } from "@/server/crm/follow-up-reminders";

const configuredUrl = process.env.TEST_DATABASE_URL?.trim() ?? "";
const isCi = process.env.CI === "true" || process.env.CI === "1";
const productionMarker =
  /(^|[-_.])(production|prod|live|shared)([-_.]|$)/i;
const testMarker = /(^|[-_])(test|ci|integration)([-_]|$)/i;

function validateDatabaseUrl(value: string) {
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return "TEST_DATABASE_URL 无效";
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    return "CRM 催办集成测试只允许 PostgreSQL";
  }
  const databaseName = decodeURIComponent(
    parsed.pathname.replace(/^\/+/, "").split("/")[0] ?? "",
  );
  const schemaName = parsed.searchParams.get("schema") ?? "";
  if (
    productionMarker.test(parsed.hostname) ||
    productionMarker.test(databaseName) ||
    productionMarker.test(schemaName)
  ) {
    return "TEST_DATABASE_URL 含明显的 production/live/shared 标记";
  }
  if (!testMarker.test(databaseName) && !testMarker.test(schemaName)) {
    return "测试数据库名或 schema 必须包含 test、ci 或 integration";
  }
  return null;
}

if (!configuredUrl && isCi) {
  throw new Error(
    "CI 必须设置 TEST_DATABASE_URL，禁止跳过 CRM 催办 PostgreSQL 集成测试",
  );
}

const configurationError = validateDatabaseUrl(configuredUrl);
if (configurationError) throw new Error(configurationError);

let prisma: PrismaClient;
let controlPrisma: PrismaClient;
let followUpIds: string[] = [];
let leadIds: string[] = [];
let clientIds: string[] = [];

type Deferred = {
  promise: Promise<void>;
  resolve: () => void;
};

type Fixture = {
  managerId: string;
  ownerId: string;
  otherOwnerId: string;
  clientId: string;
  leadId: string;
  followUpId: string;
};

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(signal: Promise<void>, label: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      signal,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`等待并发屏障超时：${label}`)),
          10_000,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitForLockWaiter(label: "ClientFollowUp" | "SalesLead") {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const rows = await controlPrisma.$queryRaw<{ waiting: boolean }[]>(
      Prisma.sql`
        SELECT EXISTS (
          SELECT 1
          FROM pg_stat_activity AS activity
          WHERE activity.datname = current_database()
            AND activity.pid <> pg_backend_pid()
            AND activity.wait_event_type = 'Lock'
            AND activity.state = 'active'
        ) AS "waiting"
      `,
    );
    if (rows[0]?.waiting) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`等待 ${label} 行锁竞争超时`);
}

async function createFixture(): Promise<Fixture> {
  const suffix = randomUUID();
  const manager = await prisma.user.create({
    data: {
      name: "CRM 催办主管",
      email: `crm-reminder-manager-${suffix}@example.test`,
      passwordHash: "integration-test",
      role: "PRINCIPAL_LAWYER",
      active: true,
    },
    select: { id: true },
  });
  const owner = await prisma.user.create({
    data: {
      name: "CRM 催办销售",
      email: `crm-reminder-owner-${suffix}@example.test`,
      passwordHash: "integration-test",
      role: "CLIENT_ADVISOR",
      active: true,
    },
    select: { id: true },
  });
  const otherOwner = await prisma.user.create({
    data: {
      name: "CRM 催办其他销售",
      email: `crm-reminder-other-${suffix}@example.test`,
      passwordHash: "integration-test",
      role: "CLIENT_ADVISOR",
      active: true,
    },
    select: { id: true },
  });
  const client = await prisma.client.create({
    data: {
      name: `CRM 催办集成客户 ${suffix}`,
      type: "COMPANY",
      tags: [],
    },
    select: { id: true },
  });
  const lead = await prisma.salesLead.create({
    data: {
      clientId: client.id,
      title: "CRM 催办并发集成机会",
      createdById: owner.id,
      ownerId: owner.id,
      poolStatus: "OWNED",
    },
    select: { id: true },
  });
  const followUp = await prisma.clientFollowUp.create({
    data: {
      salesLeadId: lead.id,
      assigneeId: owner.id,
      type: "CALL",
      title: "并发回访",
      dueAt: new Date(Date.now() - 60_000),
      createdById: manager.id,
    },
    select: { id: true },
  });

  dbHolder.managerId = manager.id;
  followUpIds.push(followUp.id);
  leadIds.push(lead.id);
  clientIds.push(client.id);
  return {
    managerId: manager.id,
    ownerId: owner.id,
    otherOwnerId: otherOwner.id,
    clientId: client.id,
    leadId: lead.id,
    followUpId: followUp.id,
  };
}

async function notificationCount(fixture: Fixture) {
  return prisma.notification.count({
    where: {
      refType: "CrmFollowUpManualReminder",
      refId: fixture.followUpId,
    },
  });
}

async function startFollowUpBlocker(fixture: Fixture) {
  const locked = deferred();
  const release = deferred();
  const promise = controlPrisma.$transaction(
    async (tx) => {
      await tx.$queryRaw(Prisma.sql`
        SELECT "id"
        FROM "ClientFollowUp"
        WHERE "id" = ${fixture.followUpId}
        FOR UPDATE
      `);
      await tx.clientFollowUp.update({
        where: { id: fixture.followUpId },
        data: {
          status: "DONE",
          completedAt: new Date(),
        },
      });
      locked.resolve();
      await release.promise;
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      timeout: 30_000,
    },
  );
  await waitFor(locked.promise, "完成事务锁定待办");
  return { promise, release };
}

async function startLeadBlocker(
  fixture: Fixture,
  data: Prisma.SalesLeadUpdateInput,
) {
  const locked = deferred();
  const release = deferred();
  const promise = controlPrisma.$transaction(
    async (tx) => {
      await tx.$queryRaw(Prisma.sql`
        SELECT "id"
        FROM "SalesLead"
        WHERE "id" = ${fixture.leadId}
        FOR UPDATE
      `);
      await tx.salesLead.update({
        where: { id: fixture.leadId },
        data,
      });
      locked.resolve();
      await release.promise;
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      timeout: 30_000,
    },
  );
  await waitFor(locked.promise, "机会事务锁定销售机会");
  return { promise, release };
}

async function expectBlockedReminder(
  fixture: Fixture,
  relation: "ClientFollowUp" | "SalesLead",
  blocker: {
    promise: Promise<unknown>;
    release: Deferred;
  },
) {
  const reminder = sendCrmFollowUpReminder({
    followUpId: fixture.followUpId,
  });
  try {
    await waitForLockWaiter(relation);
  } finally {
    blocker.release.resolve();
    await blocker.promise;
  }

  const caught = await reminder.catch((error: unknown) => error);
  expect(caught).toBeInstanceOf(ActionError);
  expect((caught as Error).message).toBe(
    "该跟进任务当前不可催办，请刷新后重试",
  );
  expect(await notificationCount(fixture)).toBe(0);
}

beforeAll(() => {
  if (!configuredUrl) return;
  prisma = new PrismaClient({
    datasources: { db: { url: configuredUrl } },
  });
  controlPrisma = new PrismaClient({
    datasources: { db: { url: configuredUrl } },
  });
  dbHolder.client = prisma;
});

beforeEach(() => {
  followUpIds = [];
  leadIds = [];
  clientIds = [];
  dbHolder.managerId = "";
});

afterEach(async () => {
  if (!prisma) return;
  await prisma.notification.deleteMany({
    where: {
      refType: "CrmFollowUpManualReminder",
      refId: { in: followUpIds },
    },
  });
  await prisma.clientFollowUp.deleteMany({
    where: { id: { in: followUpIds } },
  });
  await prisma.salesLead.deleteMany({
    where: { id: { in: leadIds } },
  });
  await prisma.client.deleteMany({
    where: { id: { in: clientIds } },
  });
});

afterAll(async () => {
  await prisma?.$disconnect();
  await controlPrisma?.$disconnect();
});

describe.skipIf(!configuredUrl)("CRM 催办 PostgreSQL 并发安全", () => {
  it("并发催办同一任务只产生一条通知", async () => {
    const fixture = await createFixture();

    const results = await Promise.allSettled([
      sendCrmFollowUpReminder({ followUpId: fixture.followUpId }),
      sendCrmFollowUpReminder({ followUpId: fixture.followUpId }),
    ]);

    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter(
        (result) =>
          result.status === "rejected" &&
          result.reason instanceof ActionError &&
          result.reason.message.includes("一小时内已催办"),
      ),
    ).toHaveLength(1);
    expect(await notificationCount(fixture)).toBe(1);
  }, 20_000);

  it("催办与完成并发时不向已失效待办发通知", async () => {
    const fixture = await createFixture();
    const blocker = await startFollowUpBlocker(fixture);

    await expectBlockedReminder(
      fixture,
      "ClientFollowUp",
      blocker,
    );
  }, 20_000);

  it("催办与负责人转移并发时不向原负责人发通知", async () => {
    const fixture = await createFixture();
    const blocker = await startLeadBlocker(fixture, {
      owner: { connect: { id: fixture.otherOwnerId } },
    });

    await expectBlockedReminder(fixture, "SalesLead", blocker);
  }, 20_000);

  it("催办与机会关闭并发时不向原负责人发通知", async () => {
    const fixture = await createFixture();
    const blocker = await startLeadBlocker(fixture, {
      closedAt: new Date(),
      poolStatus: "CLOSED",
    });

    await expectBlockedReminder(fixture, "SalesLead", blocker);
  }, 20_000);
});

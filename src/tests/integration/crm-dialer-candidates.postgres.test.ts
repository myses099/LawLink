// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companyKeyFromClientId } from "@/lib/crm/dialer/company-key";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";
import { queryDialCandidates } from "@/server/crm/dialer/candidates";

const configuredUrl =
  process.env.CRM_DIALER_TEST_DATABASE_URL?.trim() ?? "";
const productionMarker =
  /(^|[-_.])(production|prod|live|shared)([-_.]|$)/i;
const isolatedSchema = /^crm_dialer_test_[a-z0-9_]+$/;

function databaseUrlFailure(value: string) {
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return "CRM_DIALER_TEST_DATABASE_URL 无效";
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    return "外呼候选测试必须使用 PostgreSQL URL";
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
    return "外呼候选测试只允许本地 PostgreSQL";
  }
  const schema = parsed.searchParams.get("schema") ?? "";
  if (!isolatedSchema.test(schema)) {
    return "外呼候选测试必须使用 crm_dialer_test_ 前缀的隔离 schema";
  }
  if (
    productionMarker.test(parsed.hostname) ||
    productionMarker.test(schema)
  ) {
    return "外呼候选测试 schema 含生产标记";
  }
  return null;
}

const configFailure = databaseUrlFailure(configuredUrl);
if (configuredUrl && configFailure) {
  throw new Error(configFailure);
}

const NOW = new Date("2026-12-07T11:00:00+08:00");
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

let prisma: PrismaClient;

async function createActor() {
  const marker = randomUUID();
  return prisma.user.create({
    data: {
      name: `外呼候选测试${marker}`,
      email: `dialer-candidate-${marker}@example.invalid`,
      passwordHash: "TEST_ONLY",
    },
    select: { id: true },
  });
}

async function createPoolLead(input: {
  actorId: string;
  name: string;
  idNumberBlind?: string | null;
}) {
  const client = await prisma.client.create({
    data: {
      name: input.name,
      type: "COMPANY",
      idNumberBlind: input.idNumberBlind ?? `blind-${randomUUID()}`,
    },
    select: { id: true, name: true },
  });
  const lead = await prisma.salesLead.create({
    data: {
      clientId: client.id,
      title: `外呼候选-${randomUUID()}`,
      createdById: input.actorId,
      ownerId: null,
      poolStatus: "POOL",
      poolEnteredAt: new Date(NOW.getTime() - 86_400_000),
      closedAt: null,
    },
    select: { id: true },
  });
  return {
    clientId: client.id,
    clientName: client.name,
    salesLeadId: lead.id,
    companyKey: companyKeyFromClientId(client.id),
  };
}

async function createPhone(input: {
  clientId: string;
  phone: string;
  phoneType: "MOBILE" | "LANDLINE" | "UNKNOWN";
  role?: "DECISION_MAKER" | "CONTACT" | "SWITCHBOARD" | "OTHER";
  sourceConfidence?: number;
  isPrimary?: boolean;
  active?: boolean;
  autoDialAllowed?: boolean;
}) {
  const phoneKey = deriveDialPhoneKey(input.phone);
  if (!phoneKey) throw new Error("测试号码无法派生盲索引");
  return prisma.crmPhoneNumber.create({
    data: {
      clientId: input.clientId,
      companyKey: companyKeyFromClientId(input.clientId),
      phoneKey,
      normalizedPhone: input.phone,
      phoneLast4: input.phone.slice(-4),
      phoneType: input.phoneType,
      role: input.role ?? "CONTACT",
      source: "INTEGRATION_TEST",
      sourceConfidence: input.sourceConfidence ?? 70,
      isPrimary: input.isPrimary ?? false,
      active: input.active ?? true,
      autoDialAllowed:
        input.phoneType === "MOBILE"
          ? (input.autoDialAllowed ?? true)
          : false,
    },
    select: {
      id: true,
      phoneKey: true,
      phoneLast4: true,
    },
  });
}

async function createAttempt(input: {
  actorId: string;
  deviceId: string;
  sessionId: string;
  lead: Awaited<ReturnType<typeof createPoolLead>>;
  phone: Awaited<ReturnType<typeof createPhone>>;
  startedAt: Date;
}) {
  const command = await prisma.crmDialCommand.create({
    data: {
      sessionId: input.sessionId,
      deviceId: input.deviceId,
      requestedById: input.actorId,
      clientId: input.lead.clientId,
      salesLeadId: input.lead.salesLeadId,
      phoneNumberId: input.phone.id,
      clientNameSnapshot: input.lead.clientName,
      companyKey: input.lead.companyKey,
      phoneKey: input.phone.phoneKey,
      phoneType: "MOBILE",
      phoneRoleSnapshot: "CONTACT",
      phoneLast4: input.phone.phoneLast4,
      operationId: `history-${randomUUID()}`,
      expiresAt: new Date(input.startedAt.getTime() + 30_000),
    },
    select: { id: true },
  });
  await prisma.crmDialAttempt.create({
    data: {
      commandId: command.id,
      companyKey: input.lead.companyKey,
      phoneKey: input.phone.phoneKey,
      technicalResult: "NO_ANSWER",
      startedAt: input.startedAt,
      endedAt: input.startedAt,
      durationSeconds: 0,
      operatorId: input.actorId,
    },
  });
}

describe.skipIf(!configuredUrl)(
  "外呼候选隔离 PostgreSQL 查询",
  () => {
    beforeAll(async () => {
      prisma = new PrismaClient({
        datasources: { db: { url: configuredUrl } },
      });
    });

    afterAll(async () => {
      await prisma?.$disconnect();
    });

    it("只返回每企业排名最高的有效手机号，并记录所有淘汰原因", async () => {
      const actor = await createActor();
      const lead = await createPoolLead({
        actorId: actor.id,
        name: `候选手机筛选-${randomUUID()}`,
      });
      await createPhone({
        clientId: lead.clientId,
        phone: `138${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "LANDLINE",
      });
      await createPhone({
        clientId: lead.clientId,
        phone: `139${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "UNKNOWN",
      });
      const contactPhone = await createPhone({
        clientId: lead.clientId,
        phone: `137${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "MOBILE",
        role: "CONTACT",
      });
      const decisionMakerPhone = await createPhone({
        clientId: lead.clientId,
        phone: `136${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "MOBILE",
        role: "DECISION_MAKER",
      });

      const snapshot = await queryDialCandidates(prisma, {
        now: NOW,
      });
      const companyCandidates = snapshot.candidates.filter(
        (row) => row.clientId === lead.clientId,
      );
      const companyRejected = snapshot.rejected.filter(
        (row) => row.clientId === lead.clientId,
      );

      expect(companyCandidates).toHaveLength(1);
      expect(companyCandidates[0]).toMatchObject({
        phoneNumberId: decisionMakerPhone.id,
        phoneKey: decisionMakerPhone.phoneKey,
        role: "DECISION_MAKER",
      });
      expect(companyRejected).toContainEqual(
        expect.objectContaining({
          phoneNumberId: contactPhone.id,
          reasons: [
            {
              code: "LOWER_RANKED_WITHIN_COMPANY",
              scope: "COMPANY",
            },
          ],
        }),
      );
      expect(companyRejected).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            reasons: expect.arrayContaining([
              expect.objectContaining({
                code: "PHONE_NOT_MOBILE",
              }),
            ]),
          }),
          expect.objectContaining({
            reasons: expect.arrayContaining([
              expect.objectContaining({
                code: "PHONE_NOT_MOBILE",
              }),
            ]),
          }),
        ]),
      );
    });

    it("永久公司块、跨企业号码块和模糊同名都只阻止候选", async () => {
      const actor = await createActor();
      const blockedCompany = await createPoolLead({
        actorId: actor.id,
        name: `永久禁呼候选-${randomUUID()}`,
      });
      const blockedPhone = await createPhone({
        clientId: blockedCompany.clientId,
        phone: `135${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "MOBILE",
      });
      await prisma.crmDialBlock.createMany({
        data: [
          {
            scope: "COMPANY",
            scopeKey: blockedCompany.companyKey,
            type: "PERMANENT",
            reason: "DEAL_WON",
            effectiveFrom: new Date(NOW.getTime() - 86_400_000),
            expiresAt: null,
          },
          {
            scope: "COMPANY",
            scopeKey: blockedCompany.companyKey,
            type: "TEMPORARY",
            reason: "WECHAT_ADDED",
            effectiveFrom: new Date(NOW.getTime() - 60_000),
            expiresAt: new Date(NOW.getTime() + 86_400_000),
          },
        ],
      });

      const secondCompany = await createPoolLead({
        actorId: actor.id,
        name: `跨企业号码-${randomUUID()}`,
      });
      await createPhone({
        clientId: secondCompany.clientId,
        phone: `134${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "MOBILE",
      });
      const crossCompanyPhone = await prisma.crmPhoneNumber.findFirstOrThrow({
        where: { clientId: secondCompany.clientId },
      });
      await prisma.crmDialBlock.create({
        data: {
          scope: "PHONE",
          scopeKey: crossCompanyPhone.phoneKey,
          type: "PERMANENT",
          reason: "COMPLAINT",
          effectiveFrom: new Date(NOW.getTime() - 86_400_000),
          expiresAt: null,
        },
      });

      const fuzzyName = `星河同名企业-${randomUUID()}`;
      const fuzzyFirst = await createPoolLead({
        actorId: actor.id,
        name: fuzzyName,
      });
      const fuzzySecond = await createPoolLead({
        actorId: actor.id,
        name: fuzzyName,
      });
      await createPhone({
        clientId: fuzzyFirst.clientId,
        phone: `133${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "MOBILE",
      });
      await createPhone({
        clientId: fuzzySecond.clientId,
        phone: `132${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "MOBILE",
      });
      const blocksBefore = await prisma.crmDialBlock.count();

      const snapshot = await queryDialCandidates(prisma, {
        now: NOW,
      });

      expect(
        snapshot.candidates.some(
          (row) => row.clientId === blockedCompany.clientId,
        ),
      ).toBe(false);
      expect(snapshot.rejected).toContainEqual(
        expect.objectContaining({
          phoneNumberId: blockedPhone.id,
          reasons: [
            {
              code: "PERMANENT_COMPANY_BLOCK",
              scope: "COMPANY",
              blockReason: "DEAL_WON",
            },
          ],
        }),
      );
      expect(
        snapshot.rejected.find(
          (row) => row.clientId === secondCompany.clientId,
        )?.reasons,
      ).toContainEqual({
        code: "PERMANENT_PHONE_BLOCK",
        scope: "PHONE",
        blockReason: "COMPLAINT",
      });
      for (const company of [fuzzyFirst, fuzzySecond]) {
        expect(
          snapshot.rejected.find(
            (row) => row.clientId === company.clientId,
          )?.reasons,
        ).toContainEqual({
          code: "FUZZY_COMPANY_CONFLICT",
          scope: "COMPANY",
        });
      }
      expect(await prisma.crmDialBlock.count()).toBe(blocksBefore);
    });

    it("查询会读取 active lease 和接通后的企业冷却", async () => {
      const actor = await createActor();
      const leased = await createPoolLead({
        actorId: actor.id,
        name: `电话占用-${randomUUID()}`,
      });
      const leasedPhone = await createPhone({
        clientId: leased.clientId,
        phone: `131${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "MOBILE",
      });
      const device = await prisma.crmDialDevice.create({
        data: {
          userId: actor.id,
          name: "候选测试设备",
          tokenHash: hash(randomUUID()),
        },
        select: { id: true },
      });
      const session = await prisma.crmDialSession.create({
        data: {
          startedById: actor.id,
          deviceId: device.id,
        },
        select: { id: true },
      });
      const command = await prisma.crmDialCommand.create({
        data: {
          sessionId: session.id,
          deviceId: device.id,
          requestedById: actor.id,
          clientId: leased.clientId,
          salesLeadId: leased.salesLeadId,
          phoneNumberId: leasedPhone.id,
          clientNameSnapshot: leased.clientName,
          companyKey: leased.companyKey,
          phoneKey: leasedPhone.phoneKey,
          phoneType: "MOBILE",
          phoneRoleSnapshot: "CONTACT",
          phoneLast4: leasedPhone.phoneLast4,
          operationId: `lease-${randomUUID()}`,
          expiresAt: new Date(NOW.getTime() + 60_000),
        },
      });
      await prisma.crmCompanyLease.create({
        data: {
          companyKey: leased.companyKey,
          sessionId: session.id,
          commandId: command.id,
          expiresAt: new Date(NOW.getTime() + 120_000),
          createdAt: NOW,
        },
      });

      const cooldown = await createPoolLead({
        actorId: actor.id,
        name: `接通冷却-${randomUUID()}`,
      });
      const previousPhone = await createPhone({
        clientId: cooldown.clientId,
        phone: `130${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "MOBILE",
      });
      const candidatePhone = await createPhone({
        clientId: cooldown.clientId,
        phone: `189${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "MOBILE",
        role: "DECISION_MAKER",
      });
      const connectedCommand = await prisma.crmDialCommand.create({
        data: {
          sessionId: session.id,
          deviceId: device.id,
          requestedById: actor.id,
          clientId: cooldown.clientId,
          salesLeadId: cooldown.salesLeadId,
          phoneNumberId: previousPhone.id,
          clientNameSnapshot: cooldown.clientName,
          companyKey: cooldown.companyKey,
          phoneKey: previousPhone.phoneKey,
          phoneType: "MOBILE",
          phoneRoleSnapshot: "CONTACT",
          phoneLast4: previousPhone.phoneLast4,
          operationId: `connected-${randomUUID()}`,
          expiresAt: new Date(NOW.getTime() - 60_000),
        },
      });
      await prisma.crmDialAttempt.create({
        data: {
          commandId: connectedCommand.id,
          companyKey: cooldown.companyKey,
          phoneKey: previousPhone.phoneKey,
          technicalResult: "CONNECTED",
          startedAt: new Date(NOW.getTime() - 23 * 3_600_000),
          endedAt: new Date(NOW.getTime() - 23 * 3_600_000),
          durationSeconds: 30,
          operatorId: actor.id,
        },
      });

      const snapshot = await queryDialCandidates(prisma, {
        now: NOW,
      });

      expect(
        snapshot.rejected.find(
          (row) => row.clientId === leased.clientId,
        )?.reasons,
      ).toContainEqual({
        code: "COMPANY_ACTIVE_LEASE",
        scope: "COMPANY",
      });
      expect(
        snapshot.rejected.find(
          (row) => row.phoneNumberId === candidatePhone.id,
        )?.reasons,
      ).toContainEqual({
        code: "COMPANY_CONNECTED_COOLDOWN",
        scope: "COMPANY",
      });
    });

    it("查询保留滚出当前窗口的固定 7 天 cap 触发历史", async () => {
      const actor = await createActor();
      const device = await prisma.crmDialDevice.create({
        data: {
          userId: actor.id,
          name: "cap 历史测试设备",
          tokenHash: hash(randomUUID()),
        },
        select: { id: true },
      });
      const session = await prisma.crmDialSession.create({
        data: {
          startedById: actor.id,
          deviceId: device.id,
        },
        select: { id: true },
      });
      const triggerAt = new Date(
        NOW.getTime() - 7 * 86_400_000,
      );
      const retryAt = new Date(
        triggerAt.getTime() + 7 * 86_400_000,
      );

      const phoneCapped = await createPoolLead({
        actorId: actor.id,
        name: `号码cap历史-${randomUUID()}`,
      });
      const phoneCappedNumber = await createPhone({
        clientId: phoneCapped.clientId,
        phone: `188${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "MOBILE",
      });
      for (const offsetHours of [-70, -40, 0]) {
        await createAttempt({
          actorId: actor.id,
          deviceId: device.id,
          sessionId: session.id,
          lead: phoneCapped,
          phone: phoneCappedNumber,
          startedAt: new Date(
            triggerAt.getTime() + offsetHours * 3_600_000,
          ),
        });
      }

      const distinctCapped = await createPoolLead({
        actorId: actor.id,
        name: `企业distinct-cap历史-${randomUUID()}`,
      });
      const distinctPhoneA = await createPhone({
        clientId: distinctCapped.clientId,
        phone: `187${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "MOBILE",
      });
      const distinctPhoneB = await createPhone({
        clientId: distinctCapped.clientId,
        phone: `186${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "MOBILE",
      });
      const distinctPhoneC = await createPhone({
        clientId: distinctCapped.clientId,
        phone: `185${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "MOBILE",
      });
      await createAttempt({
        actorId: actor.id,
        deviceId: device.id,
        sessionId: session.id,
        lead: distinctCapped,
        phone: distinctPhoneA,
        startedAt: new Date(triggerAt.getTime() - 3_600_000),
      });
      await createAttempt({
        actorId: actor.id,
        deviceId: device.id,
        sessionId: session.id,
        lead: distinctCapped,
        phone: distinctPhoneB,
        startedAt: triggerAt,
      });

      const beforeRetry = await queryDialCandidates(prisma, {
        now: new Date(retryAt.getTime() - 1),
      });
      expect(
        beforeRetry.rejected.find(
          (row) => row.clientId === phoneCapped.clientId,
        )?.reasons,
      ).toContainEqual({
        code: "PHONE_ATTEMPT_LIMIT_72H",
        scope: "PHONE",
        retryAt,
      });
      expect(
        beforeRetry.rejected.find(
          (row) =>
            row.phoneNumberId === distinctPhoneC.id,
        )?.reasons,
      ).toContainEqual({
        code: "COMPANY_DISTINCT_NUMBER_LIMIT_24H",
        scope: "COMPANY",
        retryAt,
      });
      expect(
        beforeRetry.candidates.some(
          (row) =>
            row.clientId === distinctCapped.clientId &&
            [distinctPhoneA.id, distinctPhoneB.id].includes(
              row.phoneNumberId,
            ),
        ),
      ).toBe(true);

      const atRetry = await queryDialCandidates(prisma, {
        now: retryAt,
      });
      const eligibleClientIds = new Set(
        atRetry.candidates.map((row) => row.clientId),
      );
      expect(eligibleClientIds.has(phoneCapped.clientId)).toBe(true);
      expect(eligibleClientIds.has(distinctCapped.clientId)).toBe(true);
    });

    it("非 POOL、closed、deleted 客户不入快照，同客户多 Lead 仅出一个候选", async () => {
      const actor = await createActor();

      const nonPoolClient = await prisma.client.create({
        data: {
          name: `非POOL客户-${randomUUID()}`,
          type: "COMPANY",
          idNumberBlind: `blind-${randomUUID()}`,
        },
        select: { id: true },
      });
      await prisma.salesLead.create({
        data: {
          clientId: nonPoolClient.id,
          title: `非POOL机会-${randomUUID()}`,
          createdById: actor.id,
          ownerId: actor.id,
          poolStatus: "OWNED",
          closedAt: null,
        },
      });
      await createPhone({
        clientId: nonPoolClient.id,
        phone: `184${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "MOBILE",
      });

      const closedClient = await prisma.client.create({
        data: {
          name: `closed客户-${randomUUID()}`,
          type: "COMPANY",
          idNumberBlind: `blind-${randomUUID()}`,
        },
        select: { id: true },
      });
      await prisma.salesLead.create({
        data: {
          clientId: closedClient.id,
          title: `closed机会-${randomUUID()}`,
          createdById: actor.id,
          ownerId: actor.id,
          poolStatus: "CLOSED",
          closedAt: NOW,
        },
      });
      await createPhone({
        clientId: closedClient.id,
        phone: `183${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "MOBILE",
      });

      const deletedClient = await createPoolLead({
        actorId: actor.id,
        name: `deleted客户-${randomUUID()}`,
      });
      await prisma.client.update({
        where: { id: deletedClient.clientId },
        data: { deletedAt: NOW },
      });
      await createPhone({
        clientId: deletedClient.clientId,
        phone: `182${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "MOBILE",
      });

      const multipleLead = await createPoolLead({
        actorId: actor.id,
        name: `同客户多机会-${randomUUID()}`,
      });
      await expect(
        prisma.salesLead.create({
          data: {
            clientId: multipleLead.clientId,
            title: `第二机会-${randomUUID()}`,
            createdById: actor.id,
            ownerId: null,
            poolStatus: "POOL",
            poolEnteredAt: new Date(NOW.getTime() - 3_600_000),
            closedAt: null,
          },
        }),
      ).rejects.toMatchObject({ code: "P2002" });
      await createPhone({
        clientId: multipleLead.clientId,
        phone: `181${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
        phoneType: "MOBILE",
      });

      const snapshot = await queryDialCandidates(prisma, {
        now: NOW,
      });
      const allRows = [
        ...snapshot.candidates,
        ...snapshot.rejected,
      ];
      for (const excludedClientId of [
        nonPoolClient.id,
        closedClient.id,
        deletedClient.clientId,
      ]) {
        expect(
          allRows.some(
            (row) => row.clientId === excludedClientId,
          ),
        ).toBe(false);
      }
      expect(
        snapshot.candidates.filter(
          (row) => row.clientId === multipleLead.clientId,
        ),
      ).toHaveLength(1);
    });
  },
  30_000,
);

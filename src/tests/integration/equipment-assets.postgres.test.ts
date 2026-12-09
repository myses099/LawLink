// @vitest-environment node
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  beginHandover,
  decideHandover,
  recordEquipmentCheck,
  registerEquipment,
} from "@/server/equipment/workflow";
import { getEquipment, listEquipment } from "@/server/equipment/queries";
import { recordEquipmentOffboardingRisk } from "@/server/equipment/offboarding";

const databaseUrl = process.env.EQUIPMENT_TEST_DATABASE_URL;
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      !/^\/lmp_assets_test_[a-z\d_]+$/.test(url.pathname) ||
      url.searchParams.has("host") || url.searchParams.has("dbname")) {
    throw new Error("资产集成测试只允许使用本机 lmp_assets_test_* 独立测试库");
  }
}

describe.skipIf(!databaseUrl)("资产保管 · PostgreSQL", () => {
  let db: PrismaClient;
  let manager: string;
  let alice: string;
  let bob: string;
  let systemAdmin: string;
  let outsider: string;
  let former: string;
  const run = randomUUID().slice(0, 8);
  let seq = 0;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
    const [connection] = await db.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
    expect(connection?.db).toMatch(/^lmp_assets_test_[a-z\d_]+$/);
    const role = await db.roleDefinition.create({
      data: {
        name: `资产测试-${run}`,
        normalizedName: `资产测试-${run}`,
        permissions: { create: { permissionKey: "equipment.manage", scope: "ALL" } },
      },
    });
    const add = (name: string, fields: { roleDefinitionId?: string; systemRole?: "SUPER_ADMIN" } = {}) =>
      db.user.create({ data: {
        name, email: `${name}-${run}@example.test`, passwordHash: "fixture-not-a-password",
        role: fields.roleDefinitionId ? "CUSTOM" : "LAWYER", ...fields,
      } }).then(user => user.id);
    [manager, alice, bob, systemAdmin, outsider, former] = await Promise.all([
      add("行政", { roleDefinitionId: role.id }), add("甲"), add("乙"),
      add("系统管理员", { systemRole: "SUPER_ADMIN" }), add("旁人"), add("待停用"),
    ]);
  });

  afterAll(async () => { await db?.$disconnect(); });

  function registration() {
    return {
      tag: `IT-${run}-${++seq}`, name: "工作手机", category: "PHONE" as const,
      model: "测试型号", serial: "TEST-001", location: "设备柜",
      accessories: ["充电器", "数据线"], verified: true,
    };
  }

  async function issued(receiver = alice) {
    const asset = await registerEquipment(db, manager, registration());
    const order = await beginHandover(db, manager, {
      assetId: asset.id, version: asset.version, kind: "ISSUE", recipientId: receiver,
    });
    await decideHandover(db, receiver, { handoverId: order.id, outcome: "CONFIRMED", checked: true });
    return db.equipmentAsset.findUniqueOrThrow({ where: { id: asset.id } });
  }

  it("系统管理员和显式资产授权都可以建档", async () => {
    const adminAsset = await registerEquipment(db, systemAdmin, registration());
    expect(adminAsset.state).toBe("IN_STOCK");
    const asset = await registerEquipment(db, manager, registration());
    expect(asset.state).toBe("IN_STOCK");
    await expect(registerEquipment(db, manager, { ...registration(), tag: asset.tag.toLowerCase() }))
      .rejects.toThrow(/已存在/);
  });

  it("待接收不改保管人，只有接收人核对后能签收且不得重复落账", async () => {
    const asset = await issued();
    const order = await beginHandover(db, alice, {
      assetId: asset.id, version: asset.version, kind: "TRANSFER", recipientId: bob,
    });
    expect((await getEquipment(db, alice, asset.tag))?.holderId).toBe(alice);
    expect(await getEquipment(db, outsider, asset.tag)).toBeNull();
    await expect(decideHandover(db, manager, { handoverId: order.id, outcome: "CONFIRMED", checked: true }))
      .rejects.toThrow(/接收人/);
    await expect(decideHandover(db, bob, { handoverId: order.id, outcome: "CONFIRMED" }))
      .rejects.toThrow(/核对/);
    const signed = await Promise.allSettled(Array.from({ length: 2 }, () =>
      decideHandover(db, bob, { handoverId: order.id, outcome: "CONFIRMED", checked: true })));
    expect(signed.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect((await getEquipment(db, bob, asset.tag))?.holderId).toBe(bob);
    expect(await db.auditLog.count({ where: {
      targetType: "EquipmentAsset", targetId: asset.id, userId: bob, action: "EQUIPMENT_TRANSFER_CONFIRMED",
    } })).toBe(1);
  });

  it("并行发起时只有一笔待处理交接；拒绝后仍由原人保管且可以重发", async () => {
    const asset = await issued();
    const transfer = { assetId: asset.id, version: asset.version, kind: "TRANSFER" as const, recipientId: bob };
    const attempts = await Promise.allSettled([beginHandover(db, alice, transfer), beginHandover(db, alice, transfer)]);
    expect(attempts.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const order = await db.equipmentHandover.findFirstOrThrow({ where: { assetId: asset.id, state: "PENDING" } });
    await expect(db.equipmentHandover.create({ data: {
      kind: "TRANSFER", assetId: asset.id, initiatedById: alice, fromUserId: alice, toUserId: bob,
    } })).rejects.toMatchObject({ code: "P2002" });
    await decideHandover(db, bob, { handoverId: order.id, outcome: "REJECTED", note: "未收到设备" });
    const current = await db.equipmentAsset.findUniqueOrThrow({ where: { id: asset.id } });
    expect(current.holderId).toBe(alice);
    await expect(beginHandover(db, alice, { ...transfer, version: current.version })).resolves.toBeTruthy();
  });

  it("归还必须验收；配件不足进入异常清单，完整归还后才入库", async () => {
    const asset = await issued();
    const first = await beginHandover(db, alice, { assetId: asset.id, version: asset.version, kind: "RETURN" });
    await expect(decideHandover(db, alice, { handoverId: first.id, outcome: "CONFIRMED", checked: true }))
      .rejects.toThrow(/资产管理权限/);
    await decideHandover(db, manager, { handoverId: first.id, outcome: "REJECTED", note: "缺充电器" });
    const flagged = await getEquipment(db, manager, asset.tag);
    expect(flagged).toMatchObject({ state: "IN_USE", holderId: alice, issueNote: "缺充电器" });
    expect((await listEquipment(db, manager, { view: "exceptions", query: asset.tag })).items).toHaveLength(1);
    const second = await beginHandover(db, alice, { assetId: asset.id, version: flagged!.version, kind: "RETURN" });
    await decideHandover(db, manager, { handoverId: second.id, outcome: "CONFIRMED", checked: true });
    expect(await getEquipment(db, manager, asset.tag)).toMatchObject({ state: "IN_STOCK", holderId: null, issueNote: null });
  });

  it("报失保留最后保管人、作废未确认转交，核对找回后仍可追溯", async () => {
    const asset = await issued();
    const order = await beginHandover(db, alice, {
      assetId: asset.id, version: asset.version, kind: "TRANSFER", recipientId: bob,
    });
    const pending = await getEquipment(db, alice, asset.tag);
    await recordEquipmentCheck(db, alice, {
      assetId: asset.id, version: pending!.version, kind: "MISSING", note: "设备不在原位",
    });
    const missing = await getEquipment(db, manager, asset.tag);
    expect(missing).toMatchObject({ state: "MISSING", holderId: alice });
    expect(await db.equipmentHandover.findUnique({ where: { id: order.id } })).toMatchObject({ state: "CANCELLED" });
    await recordEquipmentCheck(db, manager, { assetId: asset.id, version: missing!.version, kind: "SEEN", note: "现场核对找到" });
    expect(await getEquipment(db, manager, asset.tag)).toMatchObject({ state: "IN_USE", holderId: alice, issueNote: null });
  });

  it("人员停用保留欠退、给资产管理员提示，行政可以记录实际归还", async () => {
    const asset = await issued(former);
    await db.$transaction(async tx => {
      await tx.user.update({ where: { id: former }, data: { active: false } });
      await recordEquipmentOffboardingRisk(tx, outsider, former);
    });
    expect((await listEquipment(db, manager, { view: "offboarding", query: asset.tag })).items).toHaveLength(1);
    expect(await db.notification.count({ where: { userId: manager, refType: "EquipmentOffboarding", refId: former } })).toBe(1);
    expect(await db.notification.count({ where: { userId: systemAdmin, refType: "EquipmentOffboarding", refId: former } })).toBe(1);
    await expect(beginHandover(db, former, { assetId: asset.id, version: asset.version, kind: "RETURN" })).rejects.toThrow(/停用/);
    const request = await beginHandover(db, manager, { assetId: asset.id, version: asset.version, kind: "RETURN" });
    await decideHandover(db, manager, { handoverId: request.id, outcome: "CONFIRMED", checked: true });
    expect(await getEquipment(db, manager, asset.tag)).toMatchObject({ holderId: null, state: "IN_STOCK" });
  });
});

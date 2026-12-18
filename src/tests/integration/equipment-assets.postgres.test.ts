// @vitest-environment node
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  beginHandover,
  cancelEquipmentRequest,
  decideHandover,
  decideEquipmentRequest,
  recordEquipmentCheck,
  registerEquipment,
  requestEquipmentLoan,
  resolveEquipmentLossCase,
  saveEquipmentCategory,
  updateEquipmentMetadata,
} from "@/server/equipment/workflow";
import { getEquipment, listAvailableEquipment, listEquipment } from "@/server/equipment/queries";
import { recordEquipmentOffboardingRisk } from "@/server/equipment/offboarding";
import { equipmentReferenceValueCents } from "@/lib/equipment/workflow";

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
      tag: `IT-${run}-${++seq}`, name: "工作手机", categoryId: "eqcat_phone", custodyMode: "ASSIGNED" as const,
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

  function futureDate(days = 7) {
    return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
  }

  async function loanAsset() {
    return registerEquipment(db, manager, {
      ...registration(),
      name: "临时路由器",
      categoryId: "eqcat_router",
      custodyMode: "LOAN" as const,
    });
  }

  it("系统管理员和显式资产授权都可以建档", async () => {
    const adminAsset = await registerEquipment(db, systemAdmin, registration());
    expect(adminAsset.state).toBe("IN_STOCK");
    const asset = await registerEquipment(db, manager, registration());
    expect(asset.state).toBe("IN_STOCK");
    await expect(registerEquipment(db, manager, { ...registration(), tag: asset.tag.toLowerCase() }))
      .rejects.toThrow(/已存在/);
  });

  it("登记设备保存保管方式、责任人和采购资料", async () => {
    const fixed = await registerEquipment(db, manager, {
      ...registration(),
      name: "休息区咖啡机",
      categoryId: "eqcat_coffee_machine",
      custodyMode: "FIXED",
      responsibleUserId: alice,
      department: "行政部",
      purchaseDate: "2026-01-15",
      purchasePriceCents: 300_000,
      supplier: "办公设备供应商",
      purchaseReference: "PO-2026-001",
      warrantyExpiresOn: "2027-01-15",
      usefulLifeMonths: 24,
      residualRateBps: 500,
    });
    expect(fixed).toMatchObject({
      categoryId: "eqcat_coffee_machine",
      custodyMode: "FIXED",
      responsibleUserId: alice,
      department: "行政部",
      purchasePriceCents: 300_000,
      residualRateBps: 500,
    });
    await expect(registerEquipment(db, manager, {
      ...registration(),
      custodyMode: "FIXED",
    })).rejects.toMatchObject({ name: "ZodError" });
  });

  it("管理员维护类别，停用类别不能用于新登记", async () => {
    const category = await saveEquipmentCategory(db, manager, {
      groupName: `测试类别-${run}`,
      name: `测试路由器-${run}`,
      defaultCustodyMode: "LOAN",
    });
    expect(category.normalizedName).toBe(`测试路由器-${run}`.toLowerCase());
    await expect(saveEquipmentCategory(db, outsider, {
      groupName: "未授权", name: "未授权类别", defaultCustodyMode: "LOAN",
    })).rejects.toThrow(/资产管理权限/);
    await expect(saveEquipmentCategory(db, manager, {
      groupName: "重复", name: `测试路由器-${run}`, defaultCustodyMode: "LOAN",
    })).rejects.toThrow(/已存在/);
    const disabled = await saveEquipmentCategory(db, manager, {
      id: category.id,
      version: category.version,
      groupName: category.groupName,
      name: category.name,
      defaultCustodyMode: "FIXED",
      active: false,
      sortOrder: 50,
    });
    expect(disabled).toMatchObject({ active: false, defaultCustodyMode: "FIXED" });
    await expect(registerEquipment(db, manager, {
      ...registration(), categoryId: disabled.id, custodyMode: "FIXED", responsibleUserId: alice,
    })).rejects.toThrow(/类别/);
  });

  it("管理员编辑设备资料和采购信息并记录审计，普通员工不能修改", async () => {
    const asset = await registerEquipment(db, manager, registration());
    const updated = await updateEquipmentMetadata(db, manager, {
      assetId: asset.id,
      version: asset.version,
      location: "新设备柜",
      purchaseDate: "2026-02-01",
      purchasePriceCents: 199_900,
      supplier: "通信供应商",
      warrantyExpiresOn: "2027-02-01",
      usefulLifeMonths: 24,
      residualRateBps: 500,
    });
    expect(updated).toMatchObject({
      location: "新设备柜",
      purchasePriceCents: 199_900,
      supplier: "通信供应商",
      version: asset.version + 1,
    });
    expect(await db.auditLog.count({
      where: { targetType: "EquipmentAsset", targetId: asset.id, action: "EQUIPMENT_METADATA_UPDATED" },
    })).toBe(1);
    await expect(updateEquipmentMetadata(db, alice, {
      assetId: asset.id,
      version: updated.version,
      location: "越权修改",
    })).rejects.toThrow(/资产管理权限/);
  });

  it("设备在用、待交接或有活动申请时不能直接修改保管方式", async () => {
    const asset = await issued();
    await expect(updateEquipmentMetadata(db, manager, {
      assetId: asset.id,
      version: asset.version,
      custodyMode: "LOAN",
    })).rejects.toThrow(/使用|交接|申请/);
  });

  it("员工借用申请经批准并由本人签收后才变更保管人，归还后释放设备", async () => {
    const asset = await loanAsset();
    expect((await listAvailableEquipment(db, alice)).items.map(item => item.id)).toContain(asset.id);
    expect(await getEquipment(db, alice, asset.tag)).not.toBeNull();
    expect(await getEquipment(db, bob, asset.tag)).not.toBeNull();
    const request = await requestEquipmentLoan(db, alice, {
      assetId: asset.id, version: asset.version, purpose: "外出演示网络", dueOn: futureDate(),
    });
    expect(request.state).toBe("PENDING");
    expect((await getEquipment(db, alice, asset.tag))?.activeRequest?.id).toBe(request.id);
    expect(await getEquipment(db, bob, asset.tag)).toBeNull();
    expect(await db.equipmentAsset.findUniqueOrThrow({ where: { id: asset.id } })).toMatchObject({
      state: "IN_STOCK", holderId: null,
    });
    await expect(decideEquipmentRequest(db, alice, {
      requestId: request.id, outcome: "APPROVED",
    })).rejects.toThrow(/资产管理权限/);

    const approved = await decideEquipmentRequest(db, manager, {
      requestId: request.id, outcome: "APPROVED",
    });
    expect(approved).toMatchObject({ state: "APPROVED" });
    const pending = await db.equipmentHandover.findFirstOrThrow({
      where: { assetId: asset.id, state: "PENDING" },
    });
    expect(pending).toMatchObject({ kind: "ISSUE", toUserId: alice });
    expect(await db.equipmentAsset.findUniqueOrThrow({ where: { id: asset.id } })).toMatchObject({
      state: "IN_STOCK", holderId: null,
    });
    await decideHandover(db, alice, { handoverId: pending.id, outcome: "CONFIRMED", checked: true });
    expect(await db.equipmentAsset.findUniqueOrThrow({ where: { id: asset.id } })).toMatchObject({
      state: "IN_USE", holderId: alice,
    });
    expect(await getEquipment(db, bob, asset.tag)).toBeNull();
    expect(await db.equipmentRequest.findUniqueOrThrow({ where: { id: request.id } })).toMatchObject({
      state: "COMPLETED", handoverId: pending.id,
    });

    const returning = await beginHandover(db, alice, {
      assetId: asset.id,
      version: (await db.equipmentAsset.findUniqueOrThrow({ where: { id: asset.id } })).version,
      kind: "RETURN",
    });
    await decideHandover(db, manager, { handoverId: returning.id, outcome: "CONFIRMED", checked: true });
    expect(await db.equipmentAsset.findUniqueOrThrow({ where: { id: asset.id } })).toMatchObject({
      state: "IN_STOCK", holderId: null, dueOn: null,
    });
    expect((await getEquipment(db, bob, asset.tag))?.id).toBe(asset.id);
  });

  it("同一临时设备只能有一笔活动借用申请，已有待交接时也不能申请", async () => {
    const asset = await loanAsset();
    const first = await requestEquipmentLoan(db, alice, {
      assetId: asset.id, version: asset.version, purpose: "外出演示", dueOn: futureDate(),
    });
    const current = await db.equipmentAsset.findUniqueOrThrow({ where: { id: asset.id } });
    await expect(requestEquipmentLoan(db, bob, {
      assetId: asset.id, version: current.version, purpose: "并行申请", dueOn: futureDate(),
    })).rejects.toThrow(/申请/);
    await expect(requestEquipmentLoan(db, bob, {
      assetId: asset.id, version: asset.version, purpose: "旧版本申请", dueOn: futureDate(),
    })).rejects.toThrow(/变化/);
    expect(await db.equipmentRequest.count({
      where: { assetId: asset.id, state: { in: ["PENDING", "APPROVED"] } },
    })).toBe(1);
    expect(first.state).toBe("PENDING");
  });

  it("拒绝或取消待审批申请会释放设备且不改变保管人", async () => {
    const asset = await loanAsset();
    const rejected = await requestEquipmentLoan(db, alice, {
      assetId: asset.id, version: asset.version, purpose: "外出演示", dueOn: futureDate(),
    });
    await expect(decideEquipmentRequest(db, manager, {
      requestId: rejected.id, outcome: "REJECTED", note: "",
    })).rejects.toBeTruthy();
    await decideEquipmentRequest(db, manager, {
      requestId: rejected.id, outcome: "REJECTED", note: "设备已有其他安排",
    });
    expect(await db.equipmentRequest.findUniqueOrThrow({ where: { id: rejected.id } })).toMatchObject({
      state: "REJECTED",
    });
    expect(await db.equipmentHandover.count({ where: { assetId: asset.id } })).toBe(0);

    const current = await db.equipmentAsset.findUniqueOrThrow({ where: { id: asset.id } });
    const cancelled = await requestEquipmentLoan(db, alice, {
      assetId: asset.id, version: current.version, purpose: "外出演示", dueOn: futureDate(),
    });
    await cancelEquipmentRequest(db, alice, { requestId: cancelled.id });
    expect(await db.equipmentRequest.findUniqueOrThrow({ where: { id: cancelled.id } })).toMatchObject({
      state: "CANCELLED",
    });
    expect(await db.equipmentAsset.findUniqueOrThrow({ where: { id: asset.id } })).toMatchObject({
      state: "IN_STOCK", holderId: null,
    });
  });

  it("借用被退回或取消时申请结束，设备可以重新申请", async () => {
    const asset = await loanAsset();
    const request = await requestEquipmentLoan(db, alice, {
      assetId: asset.id, version: asset.version, purpose: "上门服务", dueOn: futureDate(),
    });
    await decideEquipmentRequest(db, manager, { requestId: request.id, outcome: "APPROVED" });
    const handover = await db.equipmentHandover.findFirstOrThrow({
      where: { assetId: asset.id, state: "PENDING" },
    });
    await decideHandover(db, alice, {
      handoverId: handover.id, outcome: "REJECTED", note: "临时行程取消",
    });
    expect(await db.equipmentRequest.findUniqueOrThrow({ where: { id: request.id } })).toMatchObject({
      state: "CANCELLED",
    });
    const current = await db.equipmentAsset.findUniqueOrThrow({ where: { id: asset.id } });
    await expect(requestEquipmentLoan(db, bob, {
      assetId: asset.id, version: current.version, purpose: "重新借用", dueOn: futureDate(),
    })).resolves.toMatchObject({ state: "PENDING" });
  });

  it("临时借用必须约定归还日期，固定在用设备不能个人领用或申请借用", async () => {
    const loan = await loanAsset();
    await expect(beginHandover(db, manager, {
      assetId: loan.id, version: loan.version, kind: "ISSUE", recipientId: alice,
    })).rejects.toThrow(/归还日期/);
    const fixed = await registerEquipment(db, manager, {
      ...registration(),
      name: "大厅饮水机",
      categoryId: "eqcat_water_heater",
      custodyMode: "FIXED",
      responsibleUserId: manager,
    });
    await expect(requestEquipmentLoan(db, alice, {
      assetId: fixed.id, version: fixed.version, purpose: "尝试借用", dueOn: futureDate(),
    })).rejects.toThrow(/临时借用|固定/);
    await expect(beginHandover(db, manager, {
      assetId: fixed.id, version: fixed.version, kind: "ISSUE", recipientId: alice, dueOn: futureDate(),
    })).rejects.toThrow(/固定在用/);
  });

  it("报失自动保存采购快照，管理员处理决定后结案并写审计", async () => {
    const asset = await registerEquipment(db, manager, {
      ...registration(),
      name: "项目手机",
      purchaseDate: "2026-01-15",
      purchasePriceCents: 300_000,
      warrantyExpiresOn: "2027-01-15",
      usefulLifeMonths: 24,
      residualRateBps: 500,
    });
    const order = await beginHandover(db, manager, {
      assetId: asset.id, version: asset.version, kind: "ISSUE", recipientId: alice,
    });
    await decideHandover(db, alice, { handoverId: order.id, outcome: "CONFIRMED", checked: true });
    const held = await db.equipmentAsset.findUniqueOrThrow({ where: { id: asset.id } });
    await recordEquipmentCheck(db, alice, {
      assetId: asset.id, version: held.version, kind: "MISSING", note: "离开现场后发现遗失",
    });
    const loss = await db.equipmentLossCase.findFirstOrThrow({
      where: { assetId: asset.id, status: "OPEN" },
    });
    expect(loss).toMatchObject({
      snapshotPurchasePriceCents: 300_000,
      snapshotUsefulLifeMonths: 24,
      snapshotResidualRateBps: 500,
    });
    expect(loss.snapshotReferenceValueCents).toBe(equipmentReferenceValueCents({
      purchasePriceCents: 300_000,
      purchaseDate: "2026-01-15",
      usefulLifeMonths: 24,
      residualRateBps: 500,
      asOf: new Date(),
    }));
    await expect(resolveEquipmentLossCase(db, alice, {
      caseId: loss.id, lossType: "LOST", resolution: "WRITE_OFF",
      resolutionNote: "员工不能处理",
    })).rejects.toThrow(/资产管理权限/);
    const resolved = await resolveEquipmentLossCase(db, manager, {
      caseId: loss.id,
      lossType: "LOST",
      resolution: "COMPENSATION",
      resolutionNote: "经核对设备无法找回，员工确认按协商金额处理",
      compensationAmountCents: 50_000,
      bookNetValueCents: 120_000,
    });
    expect(resolved).toMatchObject({
      status: "CLOSED", resolution: "COMPENSATION",
      compensationAmountCents: 50_000, bookNetValueCents: 120_000, approvedById: manager,
    });
    expect(resolved.closedAt).toBeTruthy();
    expect(resolved.approvedAt).toBeTruthy();
    expect(await db.equipmentAsset.findUniqueOrThrow({ where: { id: asset.id } })).toMatchObject({
      state: "MISSING", holderId: alice,
    });
    expect(await db.auditLog.count({
      where: { targetType: "EquipmentAsset", targetId: asset.id, action: "EQUIPMENT_LOSS_RESOLVED" },
    })).toBe(1);
    expect((await getEquipment(db, manager, asset.tag))?.lossHistory[0]).toMatchObject({
      id: loss.id, status: "CLOSED", resolution: "COMPENSATION",
      compensationAmountCents: 50_000, bookNetValueCents: 120_000,
    });
    expect((await getEquipment(db, alice, asset.tag))?.lossHistory).toEqual([]);
  });

  it("设备找回自动以 FOUND 结案，重复报失被拒绝且历史保留", async () => {
    const asset = await registerEquipment(db, manager, {
      ...registration(),
      name: "找回测试手机",
      purchaseDate: "2026-01-15",
      purchasePriceCents: 200_000,
    });
    const order = await beginHandover(db, manager, {
      assetId: asset.id, version: asset.version, kind: "ISSUE", recipientId: alice,
    });
    await decideHandover(db, alice, { handoverId: order.id, outcome: "CONFIRMED", checked: true });
    const held = await db.equipmentAsset.findUniqueOrThrow({ where: { id: asset.id } });
    await recordEquipmentCheck(db, alice, {
      assetId: asset.id, version: held.version, kind: "MISSING", note: "暂时找不到",
    });
    const missing = await db.equipmentAsset.findUniqueOrThrow({ where: { id: asset.id } });
    await expect(recordEquipmentCheck(db, alice, {
      assetId: asset.id, version: missing.version, kind: "MISSING", note: "重复报失",
    })).rejects.toThrow(/已经/);
    await recordEquipmentCheck(db, manager, {
      assetId: asset.id, version: missing.version, kind: "SEEN", note: "同事交回前台",
    });
    expect(await db.equipmentAsset.findUniqueOrThrow({ where: { id: asset.id } })).toMatchObject({
      state: "IN_USE", holderId: alice, issueNote: null,
    });
    const cases = await db.equipmentLossCase.findMany({ where: { assetId: asset.id } });
    expect(cases).toHaveLength(1);
    expect(cases[0]).toMatchObject({
      status: "CLOSED", resolution: "FOUND", approvedById: manager,
    });
    expect(cases[0].snapshotPurchasePriceCents).toBe(200_000);
  });

  it("固定设备位置对员工开放，序列号和采购信息只对管理员返回", async () => {
    const fixed = await registerEquipment(db, manager, {
      ...registration(),
      name: "公共冰箱",
      categoryId: "eqcat_fridge",
      custodyMode: "FIXED",
      responsibleUserId: manager,
      department: "行政部",
      serial: "FRIDGE-SECRET-001",
      purchasePriceCents: 450_000,
    });
    const employeeView = await getEquipment(db, alice, fixed.tag);
    expect(employeeView).toMatchObject({
      name: "公共冰箱", custodyMode: "FIXED", location: "设备柜",
      category: { id: "eqcat_fridge", name: "冰箱" },
      responsibleUser: { id: manager },
    });
    expect(employeeView && "serial" in employeeView).toBe(false);
    expect(employeeView && "purchasePriceCents" in employeeView).toBe(false);
    const managerView = await getEquipment(db, manager, fixed.tag);
    expect(managerView).toMatchObject({
      serial: "FRIDGE-SECRET-001", purchasePriceCents: 450_000,
    });
    const privateAsset = await issued(bob);
    expect(await getEquipment(db, alice, privateAsset.tag)).toBeNull();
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

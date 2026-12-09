import bcrypt from "bcryptjs";
import { PrismaClient } from "@prisma/client";

const pilotUsers = {
  "equipment-manager@example.test": { name: "试点行政", role: "CUSTOM", systemRole: "NONE" },
  "equipment-alice@example.test": { name: "试点同事甲", role: "LAWYER", systemRole: "NONE" },
  "equipment-bob@example.test": { name: "试点同事乙", role: "LAWYER", systemRole: "NONE" },
  "equipment-system@example.test": { name: "试点系统管理员", role: "LAWYER", systemRole: "SUPER_ADMIN" },
} as const;

async function main() {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (url.protocol !== "postgresql:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.pathname !== "/lmp_assets_pilot" || url.search || url.hash) {
    throw new Error("试点账号只能写入本机回环地址的 lmp_assets_pilot 独立库。");
  }
  const password = process.env.EQUIPMENT_PILOT_PASSWORD;
  if (!password || password.length < 14) throw new Error("请为合成账号设置至少十四字符的专用试用密码。");
  const passwordHash = await bcrypt.hash(password, 12);
  const db = new PrismaClient({ datasources: { db: { url: url.href } } });
  try {
    await db.$transaction(async tx => {
      const [conn] = await tx.$queryRaw<{ name: string; host: string }[]>`
        SELECT current_database() AS name, host(inet_server_addr()) AS host`;
      if (conn?.name !== "lmp_assets_pilot" || !["127.0.0.1", "::1"].includes(conn.host) ||
          await tx.user.count({ where: { email: { notIn: Object.keys(pilotUsers) } } })) {
        throw new Error("未能确认是仅含合成员工的本机试点库，未写入。");
      }
      const role = await tx.roleDefinition.upsert({
        where: { normalizedName: "试点资产管理员" },
        create: {
          name: "试点资产管理员", normalizedName: "试点资产管理员",
          permissions: { create: { permissionKey: "equipment.manage", scope: "ALL" } },
        },
        update: {},
      });
      for (const [email, fields] of Object.entries(pilotUsers)) {
        await tx.user.upsert({
          where: { email },
          update: {},
          create: { email, ...fields, passwordHash, roleDefinitionId: fields.role === "CUSTOM" ? role.id : undefined },
        });
      }
    });
    console.log("独立试点库合成账号就绪。已存在的账号未重置。");
  } finally {
    await db.$disconnect();
  }
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : "试点初始化失败");
  process.exitCode = 1;
});

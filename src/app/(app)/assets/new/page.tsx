import { notFound } from "next/navigation";
import { PageHeader, Panel } from "@/components/patterns/moan";
import { TopbarLinkAction } from "@/components/layout/topbar-link-action";
import { requireSession } from "@/lib/auth/session";
import { canManageEquipment } from "@/lib/equipment/workflow";
import { prisma } from "@/lib/prisma";
import { unavailableEquipmentAccount } from "@/server/equipment/access";
import { RegisterEquipmentForm } from "./register-equipment-form";

export default async function AddEquipmentPage() {
  const { user } = await requireSession("personal");
  if (!canManageEquipment(user)) notFound();
  const [categories, users] = await Promise.all([
    prisma.equipmentCategoryOption.findMany({
      where: { active: true },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      select: { id: true, groupName: true, name: true, defaultCustodyMode: true },
    }),
    prisma.user.findMany({
      where: { active: true, NOT: unavailableEquipmentAccount },
      select: { id: true, name: true },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    }),
  ]);
  return <div className="mx-auto w-full max-w-3xl space-y-5">
    <TopbarLinkAction label="" href={null} />
    <PageHeader title="登记设备" back={{ href: "/assets", label: "资产管理" }}
      sub="为手机、耳机、网络设备、会议设备、办公设备和公共电器建立固定台账。" />
    <Panel title="设备资料"><RegisterEquipmentForm categories={categories} users={users} /></Panel>
  </div>;
}

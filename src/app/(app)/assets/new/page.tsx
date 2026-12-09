import { notFound } from "next/navigation";
import { PageHeader, Panel } from "@/components/patterns/moan";
import { TopbarLinkAction } from "@/components/layout/topbar-link-action";
import { requireSession } from "@/lib/auth/session";
import { canManageEquipment } from "@/lib/equipment/workflow";
import { RegisterEquipmentForm } from "./register-equipment-form";

export default async function AddEquipmentPage() {
  const { user } = await requireSession("personal");
  if (!canManageEquipment(user)) notFound();
  return <div className="mx-auto w-full max-w-3xl space-y-5">
    <TopbarLinkAction label="" href={null} />
    <PageHeader title="登记设备" back={{ href: "/assets", label: "资产管理" }}
      sub="为每台手机或每套耳机分配一个固定编号。" />
    <Panel title="设备资料"><RegisterEquipmentForm /></Panel>
  </div>;
}

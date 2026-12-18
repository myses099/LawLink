import { notFound } from "next/navigation";
import { TopbarLinkAction } from "@/components/layout/topbar-link-action";
import { PageHeader } from "@/components/patterns/moan";
import { requireSession } from "@/lib/auth/session";
import { canManageEquipment } from "@/lib/equipment/workflow";
import { prisma } from "@/lib/prisma";
import { CategoryManager } from "./_components/category-manager";

export default async function EquipmentCategoriesPage() {
  const { user } = await requireSession("personal");
  if (!canManageEquipment(user)) notFound();
  const categories = await prisma.equipmentCategoryOption.findMany({
    orderBy: [{ active: "desc" }, { groupName: "asc" }, { sortOrder: "asc" }, { name: "asc" }],
    include: { _count: { select: { assets: true } } },
  });
  return <div className="mx-auto w-full max-w-5xl space-y-5">
    <TopbarLinkAction label="" href={null} />
    <PageHeader title="设备类别" back={{ href: "/assets", label: "资产管理" }}
      sub="维护办公设备类别和默认保管方式；已有设备保存自己的保管方式，不随类别默认值改变。" />
    <CategoryManager categories={categories.map(category => ({
      id: category.id,
      version: category.version,
      groupName: category.groupName,
      name: category.name,
      defaultCustodyMode: category.defaultCustodyMode,
      active: category.active,
      sortOrder: category.sortOrder,
      assetCount: category._count.assets,
    }))} />
  </div>;
}

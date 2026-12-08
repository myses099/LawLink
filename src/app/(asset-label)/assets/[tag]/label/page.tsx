import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Button } from "@/components/ui/button";
import { requireSession } from "@/lib/auth/session";
import { canManageEquipment, equipmentHref } from "@/lib/equipment/workflow";
import { prisma } from "@/lib/prisma";
import { makeEquipmentLabel } from "@/server/equipment/label";
import { getEquipment } from "@/server/equipment/queries";
import { PrintLabelButton } from "./print-label-button";

export default async function EquipmentLabelPage({ params }: { params: Promise<{ tag: string }> }) {
  const { user } = await requireSession("personal");
  if (!canManageEquipment(user)) notFound();
  const { tag } = await params;
  const asset = await getEquipment(prisma, user.id, tag);
  if (!asset?.actor.manager) notFound();
  const label = await makeEquipmentLabel(asset.tag);
  if (!label) notFound();
  return <main className="mx-auto max-w-md space-y-4 p-5 print:m-0 print:p-0">
    <div className="space-y-3 print:hidden">
      <h1 className="text-xl font-semibold">打印资产标签</h1>
      <div className="flex flex-wrap gap-2">
        <PrintLabelButton />
        <Button asChild variant="outline"><Link href={equipmentHref(asset.tag)}>返回设备详情</Link></Button>
      </div>
      <p className="break-all text-sm text-muted-foreground">
        扫码地址：<Link href={label.href} className="underline">{label.href}</Link>
      </p>
      {label.localOnly && <p className="text-sm text-destructive">仅本机试用，不能作为正式贴纸。</p>}
    </div>
    <div className="inline-flex w-[45mm] max-w-full flex-col items-center break-inside-avoid border border-black bg-white p-1 text-center text-black">
      <Image src={label.image} alt={`${asset.tag} 的二维码`} width={144} height={144}
        className="h-auto w-[32mm]" unoptimized />
      <p className="max-w-full break-all font-mono text-sm font-bold">{asset.tag}</p>
      <p className="text-xs">{label.localOnly ? "本机试用码" : "扫码登录 LMP 查看设备"}</p>
    </div>
  </main>;
}

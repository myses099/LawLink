import "server-only";
import QRCode from "qrcode";
import { equipmentLabelTarget } from "@/lib/equipment/label";

export async function makeEquipmentLabel(tag: string) {
  const target = equipmentLabelTarget(process.env.NEXTAUTH_URL, tag);
  if (!target) return null;
  return {
    ...target,
    image: await QRCode.toDataURL(target.href, { margin: 4, scale: 8, errorCorrectionLevel: "M" }),
  };
}

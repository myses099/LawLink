"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { z } from "zod";
import { requireSession } from "@/lib/auth/session";
import { prisma } from "@/lib/prisma";
import {
  canManageEquipment, equipmentHref, type equipmentCategorySaveInput, type equipmentMetadataUpdate,
  type equipmentRegistration, type handoverRequest, type handoverDecision, type equipmentCheck,
} from "@/lib/equipment/workflow";
import {
  beginHandover, decideHandover, recordEquipmentCheck, registerEquipment, saveEquipmentCategory,
  updateEquipmentMetadata,
} from "./workflow";

function refreshEquipment(tag?: string) {
  revalidatePath("/assets");
  if (tag) revalidatePath(equipmentHref(tag));
}

export async function addEquipment(input: z.input<typeof equipmentRegistration>) {
  const { user } = await requireSession("personal");
  const asset = await registerEquipment(prisma, user.id, input);
  refreshEquipment();
  return { href: equipmentHref(asset.tag) };
}

export async function updateEquipmentDetails(input: z.input<typeof equipmentMetadataUpdate>) {
  const { user } = await requireSession("personal");
  const asset = await updateEquipmentMetadata(prisma, user.id, input);
  refreshEquipment(asset.tag);
  return { ok: true };
}

export async function saveEquipmentCategoryOption(input: z.input<typeof equipmentCategorySaveInput>) {
  const { user } = await requireSession("personal");
  const category = await saveEquipmentCategory(prisma, user.id, input);
  refreshEquipment();
  revalidatePath("/assets/categories");
  return { id: category.id };
}

export async function requestEquipmentHandover(input: z.input<typeof handoverRequest>) {
  const { user } = await requireSession("personal");
  const order = await beginHandover(prisma, user.id, input);
  refreshEquipment(order.assetTag);
}

export async function handleEquipmentHandover(input: z.input<typeof handoverDecision>) {
  const { user } = await requireSession("personal");
  const asset = await decideHandover(prisma, user.id, input);
  refreshEquipment(asset.tag);
  if (!canManageEquipment(user) && asset.holderId !== user.id) {
    redirect(input.outcome === "REJECTED" ? "/assets?result=returned" : "/assets");
  }
}

export async function checkEquipment(input: z.input<typeof equipmentCheck>) {
  const { user } = await requireSession("personal");
  const asset = await recordEquipmentCheck(prisma, user.id, input);
  refreshEquipment(asset.tag);
}

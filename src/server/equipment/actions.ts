"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { z } from "zod";
import { requireSession } from "@/lib/auth/session";
import { prisma } from "@/lib/prisma";
import {
  canManageEquipment, equipmentHref, type equipmentCategorySaveInput, type equipmentMetadataUpdate,
  type equipmentLoanDecisionInput, type equipmentLoanRequestInput, type equipmentLossDecisionInput, type equipmentRegistration,
  type equipmentRequestCancelInput, type handoverRequest, type handoverDecision, type equipmentCheck,
} from "@/lib/equipment/workflow";
import {
  beginHandover, cancelEquipmentRequest, decideEquipmentRequest, decideHandover,
  recordEquipmentCheck, registerEquipment, requestEquipmentLoan, resolveEquipmentLossCase, saveEquipmentCategory,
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

export async function submitEquipmentLoanRequest(input: z.input<typeof equipmentLoanRequestInput>) {
  const { user } = await requireSession("personal");
  const request = await requestEquipmentLoan(prisma, user.id, input);
  refreshEquipment();
  revalidatePath("/assets/available");
  revalidatePath("/assets/requests");
  return { id: request.id };
}

export async function handleEquipmentLoanRequest(input: z.input<typeof equipmentLoanDecisionInput>) {
  const { user } = await requireSession("personal");
  const request = await decideEquipmentRequest(prisma, user.id, input);
  refreshEquipment();
  revalidatePath("/assets/requests");
  revalidatePath("/assets/available");
  return { state: request.state };
}

export async function withdrawEquipmentLoanRequest(input: z.input<typeof equipmentRequestCancelInput>) {
  const { user } = await requireSession("personal");
  const request = await cancelEquipmentRequest(prisma, user.id, input);
  refreshEquipment();
  revalidatePath("/assets/requests");
  revalidatePath("/assets/available");
  return { state: request.state };
}

export async function resolveEquipmentLoss(input: z.input<typeof equipmentLossDecisionInput>) {
  const { user } = await requireSession("personal");
  const loss = await resolveEquipmentLossCase(prisma, user.id, input);
  const asset = await prisma.equipmentAsset.findUniqueOrThrow({
    where: { id: loss.assetId }, select: { tag: true },
  });
  refreshEquipment(asset.tag);
  revalidatePath("/assets/requests");
  return { id: loss.id, status: loss.status };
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

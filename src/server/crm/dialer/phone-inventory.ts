import type {
  CrmPhoneRole,
  CrmPhoneType,
  Prisma,
  PrismaClient,
} from "@prisma/client";
import { ActionError } from "@/lib/action-error";
import { companyKeyFromClientId } from "@/lib/crm/dialer/company-key";
import {
  classifyDialPhone,
  deriveDialPhoneKey,
} from "@/lib/crm/dialer/phone";
import { normalizeDialableContactPhone } from "@/lib/enterprise/contact-phone";
import { decryptEnterpriseContact } from "@/lib/enterprise/contact-crypto";
import {
  lockDialClientsTx,
  lockDialerStateTx,
} from "./locks";
import type { DialerDatabase } from "./database";

const MANAGED_PHONE_SOURCES = [
  "CLIENT",
  "CONTACT",
  "SALES_LEAD",
  "ENTERPRISE",
] as const;

export type CrmPhoneInventorySource =
  (typeof MANAGED_PHONE_SOURCES)[number];

export type PlannedCrmPhoneNumber = {
  contactId: string | null;
  companyKey: string;
  phoneKey: string;
  normalizedPhone: string;
  phoneLast4: string;
  phoneType: CrmPhoneType;
  role: CrmPhoneRole;
  source: CrmPhoneInventorySource;
  sourceConfidence: number;
  isPrimary: boolean;
  autoDialAllowed: boolean;
  active: true;
};

type PhoneInventoryCandidate = PlannedCrmPhoneNumber & {
  priority: number;
};

type InventoryClient = {
  id: string;
  deletedAt?: Date | null;
  phone: string | null;
  contacts: Array<{
    id: string;
    phone: string | null;
    isPrimary: boolean;
  }>;
  salesLeads: Array<{
    id: string;
    contactPhone: string | null;
  }>;
  enterprisePhones?: string[];
};

export type PhoneInventorySyncResult = {
  planned: number;
  created: number;
  updated: number;
  deactivated: number;
  mobile: number;
  landline: number;
};

export type PhoneInventoryBackfillOptions = {
  dryRun: boolean;
  batchSize?: number;
};

export type PhoneInventoryBackfillResult = {
  applied: boolean;
  scannedClients: number;
  plannedNumbers: number;
  mobileNumbers: number;
  landlineNumbers: number;
  created: number;
  updated: number;
  deactivated: number;
};

export async function lockClientForPhoneInventoryTx(
  tx: Prisma.TransactionClient,
  clientId: string,
) {
  await lockDialerStateTx(tx);
  const locked = await lockDialClientsTx(tx, [clientId]);
  if (!locked.some((row) => row.id === clientId)) {
    throw new ActionError("客户不存在，无法同步外呼号码库存");
  }
}

function normalizeBatchSize(value: number | undefined) {
  const batchSize = value ?? 100;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) {
    throw new ActionError("batchSize 必须是 1 到 100 的整数");
  }
  return batchSize;
}

function normalizedPhoneMain(value: string | null | undefined) {
  return normalizeDialableContactPhone(value)?.split(";ext=", 1)[0] ?? null;
}

export function planPhoneInventory(
  client: InventoryClient,
): PlannedCrmPhoneNumber[] {
  const companyKey = companyKeyFromClientId(client.id);
  const candidates: PhoneInventoryCandidate[] = [];

  const addCandidate = (input: {
    value: string | null | undefined;
    contactId: string | null;
    source: CrmPhoneInventorySource;
    sourceConfidence: number;
    isPrimary: boolean;
    role: CrmPhoneRole;
  }) => {
    const normalizedPhone = normalizedPhoneMain(input.value);
    if (!normalizedPhone) return;
    const phoneKey = deriveDialPhoneKey(input.value);
    if (!phoneKey) return;
    const phoneType = classifyDialPhone(input.value);
    const digits = normalizedPhone.replace(/\D/g, "");
    if (digits.length < 4) return;

    candidates.push({
      contactId: input.contactId,
      companyKey,
      phoneKey,
      normalizedPhone,
      phoneLast4: digits.slice(-4),
      phoneType,
      role: input.role,
      source: input.source,
      sourceConfidence: input.sourceConfidence,
      isPrimary: input.isPrimary,
      autoDialAllowed: phoneType === "MOBILE",
      active: true,
      priority: input.sourceConfidence,
    });
  };

  addCandidate({
    value: client.phone,
    contactId: null,
    source: "CLIENT",
    sourceConfidence: 80,
    isPrimary: true,
    role: "OTHER",
  });

  for (const contact of client.contacts) {
    addCandidate({
      value: contact.phone,
      contactId: contact.id,
      source: "CONTACT",
      sourceConfidence: contact.isPrimary ? 90 : 70,
      isPrimary: contact.isPrimary,
      role: "CONTACT",
    });
  }

  for (const lead of client.salesLeads) {
    addCandidate({
      value: lead.contactPhone,
      contactId: null,
      source: "SALES_LEAD",
      sourceConfidence: 60,
      isPrimary: false,
      role: "CONTACT",
    });
  }

  for (const phone of client.enterprisePhones ?? []) {
    addCandidate({
      value: phone,
      contactId: null,
      source: "ENTERPRISE",
      sourceConfidence: 75,
      isPrimary: false,
      role: "OTHER",
    });
  }

  const deduplicated = new Map<string, PhoneInventoryCandidate>();
  for (const candidate of candidates) {
    const current = deduplicated.get(candidate.phoneKey);
    if (
      !current ||
      candidate.priority > current.priority ||
      (candidate.priority === current.priority &&
        candidate.contactId &&
        candidate.contactId < (current.contactId ?? "\uffff"))
    ) {
      deduplicated.set(candidate.phoneKey, candidate);
    }
  }

  return [...deduplicated.values()]
    .sort((left, right) =>
      left.phoneKey.localeCompare(right.phoneKey),
    )
    .map((candidate) => {
      const { priority, ...row } = candidate;
      void priority;
      return row;
    });
}

function countPhoneTypes(rows: PlannedCrmPhoneNumber[]) {
  return {
    mobile: rows.filter((row) => row.phoneType === "MOBILE").length,
    landline: rows.filter((row) => row.phoneType === "LANDLINE").length,
  };
}

export async function syncPhoneInventoryForClient(
  db: DialerDatabase,
  clientId: string,
): Promise<PhoneInventorySyncResult> {
  if ("$transaction" in db) {
    return db.$transaction(
      (tx) => syncPhoneInventoryForClientTx(tx, clientId),
      { timeout: 15_000 },
    );
  }
  return syncPhoneInventoryForClientTx(db, clientId);
}

export async function syncPhoneInventoryForClientTx(
  tx: Prisma.TransactionClient,
  clientId: string,
): Promise<PhoneInventorySyncResult> {
  await lockDialerStateTx(tx);
  await lockClientForPhoneInventoryTx(tx, clientId);
  const client = await tx.client.findUnique({
    where: { id: clientId },
    select: {
      id: true,
      deletedAt: true,
      phone: true,
      contacts: {
        orderBy: [{ isPrimary: "desc" }, { id: "asc" }],
        select: {
          id: true,
          phone: true,
          isPrimary: true,
        },
      },
      salesLeads: {
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          contactPhone: true,
        },
      },
      enterpriseArchive: {
        select: {
          phones: {
            orderBy: [{ kind: "desc" }, { sourceIndex: "asc" }, { id: "asc" }],
            select: { encryptedValue: true },
          },
        },
      },
    },
  });
  if (!client) {
    throw new ActionError("客户不存在，无法同步外呼号码库存");
  }

  const enterprisePhones =
    client.enterpriseArchive?.phones.flatMap((phone) => {
      try {
        return [
          decryptEnterpriseContact("PHONE", phone.encryptedValue),
        ];
      } catch {
        return [];
      }
    }) ?? [];
  const rows = client.deletedAt
    ? []
    : planPhoneInventory({ ...client, enterprisePhones });
  const existing = await tx.crmPhoneNumber.findMany({
    where: { clientId },
    select: {
      phoneKey: true,
      contactId: true,
      companyKey: true,
      normalizedPhone: true,
      phoneLast4: true,
      phoneType: true,
      role: true,
      source: true,
      sourceConfidence: true,
      isPrimary: true,
      autoDialAllowed: true,
      active: true,
    },
  });
  const existingByKey = new Map(
    existing.map((row) => [row.phoneKey, row]),
  );
  let created = 0;
  let updated = 0;

  for (const row of rows) {
    const current = existingByKey.get(row.phoneKey);
    if (!current) {
      await tx.crmPhoneNumber.create({
        data: {
          clientId,
          ...row,
        },
      });
      created += 1;
      continue;
    }

    if (
      current.contactId !== row.contactId ||
      current.companyKey !== row.companyKey ||
      current.normalizedPhone !== row.normalizedPhone ||
      current.phoneLast4 !== row.phoneLast4 ||
      current.phoneType !== row.phoneType ||
      current.role !== row.role ||
      current.source !== row.source ||
      current.sourceConfidence !== row.sourceConfidence ||
      current.isPrimary !== row.isPrimary ||
      current.autoDialAllowed !== row.autoDialAllowed ||
      !current.active
    ) {
      await tx.crmPhoneNumber.update({
        where: {
          clientId_phoneKey: {
            clientId,
            phoneKey: row.phoneKey,
          },
        },
        data: {
          contactId: row.contactId,
          companyKey: row.companyKey,
          normalizedPhone: row.normalizedPhone,
          phoneLast4: row.phoneLast4,
          phoneType: row.phoneType,
          role: row.role,
          source: row.source,
          sourceConfidence: row.sourceConfidence,
          isPrimary: row.isPrimary,
          autoDialAllowed: row.autoDialAllowed,
          active: true,
        },
      });
      updated += 1;
    }
  }

  const activeKeys = rows.map((row) => row.phoneKey);
  const deactivated = await tx.crmPhoneNumber.updateMany({
    where: {
      clientId,
      ...(client.deletedAt
        ? {}
        : { source: { in: [...MANAGED_PHONE_SOURCES] } }),
      active: true,
      ...(activeKeys.length > 0
        ? { phoneKey: { notIn: activeKeys } }
        : {}),
    },
    data: { active: false, autoDialAllowed: false },
  });
  const types = countPhoneTypes(rows);

  return {
    planned: rows.length,
    created,
    updated,
    deactivated: deactivated.count,
    mobile: types.mobile,
    landline: types.landline,
  };
}

export async function backfillCrmPhoneInventory(
  db: PrismaClient,
  options: PhoneInventoryBackfillOptions,
): Promise<PhoneInventoryBackfillResult> {
  const batchSize = normalizeBatchSize(options.batchSize);
  const result: PhoneInventoryBackfillResult = {
    applied: !options.dryRun,
    scannedClients: 0,
    plannedNumbers: 0,
    mobileNumbers: 0,
    landlineNumbers: 0,
    created: 0,
    updated: 0,
    deactivated: 0,
  };
  let cursor: string | undefined;

  for (;;) {
    const clients = await db.client.findMany({
      where: { deletedAt: null },
      orderBy: { id: "asc" },
      take: batchSize,
      ...(cursor
        ? { cursor: { id: cursor }, skip: 1 }
        : {}),
      select: {
        id: true,
        deletedAt: true,
        phone: true,
        contacts: {
          orderBy: [{ isPrimary: "desc" }, { id: "asc" }],
          select: {
            id: true,
            phone: true,
            isPrimary: true,
          },
        },
        salesLeads: {
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            contactPhone: true,
          },
        },
      },
    });

    result.scannedClients += clients.length;
    if (options.dryRun) {
      for (const client of clients) {
        const rows = planPhoneInventory(client);
        const types = countPhoneTypes(rows);
        result.plannedNumbers += rows.length;
        result.mobileNumbers += types.mobile;
        result.landlineNumbers += types.landline;
      }
    } else if (clients.length > 0) {
      for (const client of clients) {
        const synced = await db.$transaction(
          (tx) => syncPhoneInventoryForClientTx(tx, client.id),
          { timeout: 15_000 },
        );
        result.plannedNumbers += synced.planned;
        result.mobileNumbers += synced.mobile;
        result.landlineNumbers += synced.landline;
        result.created += synced.created;
        result.updated += synced.updated;
        result.deactivated += synced.deactivated;
      }
    }

    if (clients.length < batchSize) break;
    cursor = clients.at(-1)?.id;
    if (!cursor) break;
  }

  return result;
}

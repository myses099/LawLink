import Link from "next/link";
import { ArrowRightLeft, Waves } from "lucide-react";
import { isSystemAdmin } from "@/lib/auth/system-role";
import { isCrmOwnerCandidate } from "@/lib/crm/access";
import { requireCrmSession } from "@/lib/crm/session";
import { prisma } from "@/lib/prisma";
import { crmScopeFor } from "@/lib/roles/catalog";
import { resolveRoleUser } from "@/lib/roles/service";
import { countAvailablePoolLeads } from "@/server/crm/pool";
import { PoolLeadCard } from "../_components/pool-lead-card";
import { PoolManagerControls } from "../_components/pool-manager-controls";
import { CrmPoolEmptyState } from "../_components/pool-empty-state";

export default async function CrmPoolPage() {
  const { session } = await requireCrmSession("crm.read");
  const canClaim = crmScopeFor(session.user, "crm.write") === "OWN";
  const canManage = crmScopeFor(session.user, "crm.pool.assign") === "ALL";
  const canBridge = isSystemAdmin(session.user);
  const [leads, rule, users, poolCount] = await Promise.all([
    prisma.salesLead.findMany({
      where: {
        poolStatus: "POOL",
        ownerId: null,
        closedAt: null,
      },
      orderBy: [{ poolEnteredAt: "asc" }, { updatedAt: "desc" }],
      take: 100,
      include: {
        client: {
          select: { name: true },
        },
        source: {
          select: { name: true, category: true },
        },
      },
    }),
    prisma.leadPoolRule.findUnique({
      where: { id: "default" },
      select: { firstFollowUpHours: true, maxActiveLeads: true },
    }),
    canManage
      ? prisma.user.findMany({
          where: { active: true },
          orderBy: { name: "asc" },
          select: { id: true, name: true, role: true, active: true },
        })
      : Promise.resolve([]),
    countAvailablePoolLeads(),
  ]);
  const owners = canManage
    ? (
        await Promise.all(
          users.map(async (user) => {
            const resolved = await resolveRoleUser(user.id, user.role);
            return resolved.enabled &&
              isCrmOwnerCandidate({
                active: user.active,
                role: user.role,
                rolePermissions: resolved.rolePermissions,
                managerAuthorized: resolved.managerAuthorized,
              })
              ? { id: user.id, name: user.name }
              : null;
          }),
        )
      ).filter((owner): owner is { id: string; name: string } => Boolean(owner))
    : [];
  const activeLeadCounts =
    canManage && owners.length > 0
      ? await prisma.salesLead.groupBy({
          by: ["ownerId"],
          where: {
            ownerId: { in: owners.map((owner) => owner.id) },
            closedAt: null,
          },
          _count: { _all: true },
        })
      : [];
  const activeLeadCountByOwner = new Map(
    activeLeadCounts
      .filter(
        (
          row,
        ): row is typeof row & {
          ownerId: string;
        } => row.ownerId !== null,
      )
      .map((row) => [row.ownerId, row._count._all]),
  );
  const ownerOptions = owners.map((owner) => ({
    ...owner,
    activeLeadCount: activeLeadCountByOwner.get(owner.id) ?? 0,
    capacity: rule?.maxActiveLeads ?? null,
  }));

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="flex items-center gap-1.5 text-xs font-medium text-[var(--teal)]">
            <Waves aria-hidden="true" size={14} />
            公海
          </p>
          <h1 className="mt-1 text-2xl font-semibold text-foreground">
            可领取客户
          </h1>
          <p className="mt-1 text-sm text-[var(--t-muted)]">
            共 {poolCount} 个客户。领取前请确认能在规定时间内完成首次有效跟进。
          </p>
        </div>
        {canBridge ? (
          <Link
            href="/admin/crm-pool-source"
            className="inline-flex min-h-11 items-center justify-center gap-2 rounded-[9px] border border-[var(--bd-default)] bg-card px-4 text-sm font-medium text-foreground"
          >
            <ArrowRightLeft aria-hidden="true" size={15} />
            自动同步状态
          </Link>
        ) : null}
      </header>

      {canManage && leads.length > 0 ? (
        <PoolManagerControls
          leads={leads.map((lead) => ({
            id: lead.id,
            clientName: lead.client.name,
          }))}
          availableCount={poolCount}
          owners={ownerOptions}
        />
      ) : null}

      {leads.length === 0 ? (
        <CrmPoolEmptyState canBridge={canBridge} />
      ) : (
        <div className="grid gap-3">
          {leads.map((lead) => (
            <PoolLeadCard
              key={lead.id}
              canClaim={canClaim}
              firstFollowUpHours={rule?.firstFollowUpHours ?? 24}
              lead={{
                id: lead.id,
                clientName: lead.client.name,
                title: lead.title,
                intentLevel: lead.intentLevel,
                sourceName: lead.source?.name ?? null,
                sourceCategory: lead.source?.category ?? null,
                lastEffectiveFollowUpAt:
                  lead.lastEffectiveFollowUpAt?.toISOString() ?? null,
                poolEnteredAt: lead.poolEnteredAt?.toISOString() ?? null,
                returnReason: lead.returnReason,
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

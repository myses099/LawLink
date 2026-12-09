import type { Prisma, PrismaClient } from "@prisma/client";
import { isDeviceOnline } from "./devices";
import {
  OPEN_DEVICE_SESSION_ORDER,
  openDeviceSessionWhere,
} from "./sessions";

const currentDeviceSelect = {
  id: true,
  name: true,
  platform: true,
  appVersion: true,
  lastHeartbeatAt: true,
} satisfies Prisma.CrmDialDeviceSelect;

const currentSessionSelect = {
  id: true,
  deviceId: true,
  status: true,
  pauseReason: true,
  pausedAt: true,
  processedCount: true,
  connectedCount: true,
  wechatCount: true,
} satisfies Prisma.CrmDialSessionSelect;

type CurrentDeviceRow = Prisma.CrmDialDeviceGetPayload<{
  select: typeof currentDeviceSelect;
}>;

type CurrentSessionRow = Prisma.CrmDialSessionGetPayload<{
  select: typeof currentSessionSelect;
}>;

export type CallConsoleDevice = {
  id: string;
  name: string;
  platform: string;
  appVersion: string | null;
  online: boolean;
  lastHeartbeatAt: string | null;
};

export type CallConsoleLoaderDatabase = Pick<
  PrismaClient,
  "crmDialDevice" | "crmDialSession"
>;

export type CallConsoleLoaderResult =
  | {
      deviceState: "NONE";
      device: null;
      session: null;
    }
  | {
      deviceState: "CURRENT";
      device: CallConsoleDevice;
      session: CurrentSessionRow | null;
    }
  | {
      deviceState: "CONFLICT";
      device: null;
      session: null;
    };

function toCallConsoleDevice(
  row: CurrentDeviceRow,
  now: Date,
): CallConsoleDevice {
  return {
    id: row.id,
    name: row.name,
    platform: row.platform,
    appVersion: row.appVersion,
    online: isDeviceOnline(row.lastHeartbeatAt, now),
    lastHeartbeatAt: row.lastHeartbeatAt?.toISOString() ?? null,
  };
}

export async function loadCallConsoleData(
  db: CallConsoleLoaderDatabase,
  user: { id: string },
  now = new Date(),
): Promise<CallConsoleLoaderResult> {
  const rows = await db.crmDialDevice.findMany({
    where: {
      userId: user.id,
      revokedAt: null,
    },
    orderBy: [
      { lastHeartbeatAt: "desc" },
      { updatedAt: "desc" },
      { id: "asc" },
    ],
    take: 2,
    select: currentDeviceSelect,
  });

  if (rows.length === 0) {
    return {
      deviceState: "NONE",
      device: null,
      session: null,
    };
  }

  if (rows.length > 1) {
    return {
      deviceState: "CONFLICT",
      device: null,
      session: null,
    };
  }

  const device = toCallConsoleDevice(rows[0], now);
  const session = await db.crmDialSession.findFirst({
    where: openDeviceSessionWhere({
      userId: user.id,
      deviceId: device.id,
    }),
    orderBy: OPEN_DEVICE_SESSION_ORDER,
    select: currentSessionSelect,
  });

  return {
    deviceState: "CURRENT",
    device,
    session,
  };
}

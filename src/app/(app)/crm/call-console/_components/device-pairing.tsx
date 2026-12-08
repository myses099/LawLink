"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  KeyRound,
  RefreshCw,
  Smartphone,
  Trash2,
  Wifi,
  WifiOff,
} from "lucide-react";
import QRCode from "qrcode";
import { confirmDialog } from "@/components/patterns/confirm-dialog";
import { Button } from "@/components/ui/button";
import { ActionError, actionErrorMessage } from "@/lib/action-error";
import { formatCrmDateTime } from "@/lib/crm/display";
import {
  createDialDevicePairingCodeAction,
  revokeDialDeviceAction,
} from "@/server/crm/dialer/actions";

export type DialConsoleDevice = {
  id: string;
  name: string;
  platform: string;
  appVersion: string | null;
  online: boolean;
  lastHeartbeatAt: string | null;
};

export function DevicePairing({
  devices,
  canWrite,
}: {
  devices: DialConsoleDevice[];
  canWrite: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [pairing, setPairing] = useState<{
    qrDataUrl: string;
    expiresAt: string;
  } | null>(null);
  const [error, setError] = useState("");

  function createPairingQr() {
    setError("");
    startTransition(async () => {
      try {
        const result =
          await createDialDevicePairingCodeAction();
        const qrDataUrl = await QRCode.toDataURL(
          result.qrPayload,
          {
            errorCorrectionLevel: "M",
            margin: 2,
            width: 320,
          },
        );
        setPairing({
          qrDataUrl,
          expiresAt: result.expiresAt.toISOString(),
        });
      } catch (caught) {
        setError(
          caught instanceof ActionError
            ? caught.message
            : actionErrorMessage(caught) ||
                "二维码生成失败，请稍后重试",
        );
      }
    });
  }

  async function revoke(deviceId: string, name: string) {
    const confirmed = await confirmDialog({
      title: `撤销${name}？`,
      description: "该设备上的当前外呼会被停止，需要重新配对后才能使用。",
      confirmText: "撤销设备",
      danger: true,
    });
    if (!confirmed) {
      return;
    }
    setError("");
    startTransition(async () => {
      try {
        await revokeDialDeviceAction({ deviceId });
        router.refresh();
      } catch (caught) {
        setError(
          caught instanceof ActionError
            ? caught.message
            : actionErrorMessage(caught) ||
                "设备撤销失败，请稍后重试",
        );
      }
    });
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-2">
        {devices.length === 0 ? (
          <div className="rounded-[10px] border border-dashed border-[var(--bd-default)] bg-[var(--bg-sunken)] px-4 py-6 text-center">
            <Smartphone
              aria-hidden="true"
              className="mx-auto text-[var(--t-faint)]"
              size={24}
            />
            <p className="mt-2 text-sm font-medium text-foreground">
              尚未绑定外呼手机
            </p>
            <p className="mt-1 text-xs text-[var(--t-muted)]">
              生成绑定二维码，在安卓外呼 App 中扫码即可绑定。
            </p>
          </div>
        ) : (
          devices.map((device) => (
            <div
              key={device.id}
              className="flex items-center gap-3 rounded-[10px] border border-[var(--bd-default)] bg-card px-3 py-3"
            >
              {device.online ? (
                <Wifi
                  aria-hidden="true"
                  className="text-[var(--teal)]"
                  size={18}
                />
              ) : (
                <WifiOff
                  aria-hidden="true"
                  className="text-[var(--t-faint)]"
                  size={18}
                />
              )}
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-foreground">
                  {device.name}
                </p>
                <p className="mt-0.5 text-xs text-[var(--t-muted)]">
                  {device.online ? "在线" : "离线"}
                  {" · "}
                  设备 {device.id.slice(-6).toUpperCase()}
                  {" · "}
                  最近心跳{" "}
                  {formatCrmDateTime(device.lastHeartbeatAt)}
                  {device.appVersion
                    ? ` · v${device.appVersion}`
                    : ""}
                </p>
              </div>
              {canWrite ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="min-h-11 min-w-11"
                  aria-label={`撤销 ${device.name}`}
                  disabled={pending}
                  onClick={() => revoke(device.id, device.name)}
                >
                  <Trash2 aria-hidden="true" />
                </Button>
              ) : null}
            </div>
          ))
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        {canWrite ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={createPairingQr}
            disabled={pending}
          >
            <KeyRound aria-hidden="true" />
            生成绑定二维码
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          className="min-h-11"
          onClick={() => router.refresh()}
          disabled={pending}
        >
          <RefreshCw aria-hidden="true" />
          刷新设备状态
        </Button>
      </div>

      {pairing ? (
        <div
          role="status"
          className="rounded-[10px] border border-[var(--teal-line)] bg-[var(--teal-soft)] p-3"
        >
          <div className="grid gap-3 sm:grid-cols-[240px_minmax(0,1fr)] sm:items-center">
            {/* eslint-disable-next-line @next/next/no-img-element -- QR data URL is generated in-browser and must not be transformed. */}
            <img
              src={pairing.qrDataUrl}
              alt="设备绑定二维码"
              width={240}
              height={240}
              className="size-60 rounded-[8px] bg-white p-2"
            />
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                设备绑定二维码
              </p>
              <p className="mt-2 text-xs leading-5 text-[var(--t-muted)]">
                请使用安卓外呼 App 扫码绑定。二维码仅可使用一次，
                不要转发或截图分享。
              </p>
              <p className="mt-3 text-xs text-[var(--t-muted)]">
                有效至 {formatCrmDateTime(pairing.expiresAt)}
              </p>
            </div>
          </div>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-sm text-[var(--red)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}

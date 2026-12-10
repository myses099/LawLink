"use client";

import { useState, useTransition } from "react";
import {
  CloudDownload,
  Eye,
  LoaderCircle,
  RefreshCw,
  Save,
  ShieldCheck,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  previewAiOutboundLeadsAction,
  saveAiOutboundSettingsAction,
  syncAiOutboundLeadsAction,
  testAiOutboundConnectionAction,
} from "@/server/crm/ai-outbound/actions";

type Initial = {
  enabled: boolean;
  autoSyncEnabled: boolean;
  mcpUrl: string;
  configured: boolean;
  apiKeyMasked: string;
};

type Preview = Awaited<
  ReturnType<typeof previewAiOutboundLeadsAction>
>;
type SyncResult = Awaited<
  ReturnType<typeof syncAiOutboundLeadsAction>
>;

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "操作失败，请稍后重试";
}

function formatTime(value: string) {
  return new Date(value).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Shanghai",
  });
}

export function AiOutboundSettingsForm({
  initial,
}: {
  initial: Initial;
}) {
  const [enabled, setEnabled] = useState(initial.enabled);
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(
    initial.autoSyncEnabled,
  );
  const [mcpUrl, setMcpUrl] = useState(initial.mcpUrl);
  const [apiKey, setApiKey] = useState("");
  const [configured, setConfigured] = useState(initial.configured);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [syncResult, setSyncResult] = useState<SyncResult | null>(
    null,
  );
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [pending, startTransition] = useTransition();

  function run(
    task: () => Promise<void>,
  ) {
    setMessage("");
    setError("");
    startTransition(async () => {
      try {
        await task();
      } catch (caught) {
        setError(errorMessage(caught));
      }
    });
  }

  function save() {
    run(async () => {
      await saveAiOutboundSettingsAction({
        apiKey: apiKey.trim(),
        enabled,
        autoSyncEnabled,
        mcpUrl: mcpUrl.trim(),
      });
      if (apiKey.trim()) setConfigured(true);
      setApiKey("");
      setMessage("配置已保存");
    });
  }

  function testConnection() {
    run(async () => {
      const result = await testAiOutboundConnectionAction();
      setMessage(
        `连接成功，当前凭据可用 ${result.toolCount} 个工具`,
      );
    });
  }

  function loadPreview() {
    run(async () => {
      const result = await previewAiOutboundLeadsAction({
        limit: 500,
        maxPages: 5,
      });
      setPreview(result);
      setSyncResult(null);
      setMessage(
        `已读取 ${result.taskCount} 个任务，发现 ${result.candidateCount} 条 A/B 候选`,
      );
    });
  }

  function syncLeads() {
    run(async () => {
      const result = await syncAiOutboundLeadsAction({
        limit: 500,
        maxPages: 5,
      });
      setSyncResult(result);
      setMessage(
        `同步完成：新增 ${result.imported}，已存在 ${result.alreadyImported}，跳过 ${result.skipped}，失败 ${result.failed}`,
      );
    });
  }

  const actionsDisabled = pending || !enabled || !configured;

  return (
    <div className="space-y-5">
      <section className="rounded-[14px] border border-[var(--bd-default)] bg-card p-4 sm:p-5">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-foreground">
              MCP 只读接入
            </h2>
            <p className="mt-1 text-xs leading-5 text-[var(--t-muted)]">
              使用外呼平台签发的只读凭据读取 A/B 级通话。第一版不会修改外呼任务、号码或 CRM。
            </p>
          </div>
          <span
            className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] ${
              configured
                ? "bg-[var(--green-bg)] text-[var(--green)]"
                : "bg-[var(--amber-bg)] text-[var(--amber)]"
            }`}
          >
            {configured ? "已配置" : "未配置"}
          </span>
        </div>

        <div className="mt-4 grid gap-3">
          <div>
            <Label htmlFor="ai-outbound-url">MCP 地址</Label>
            <Input
              id="ai-outbound-url"
              value={mcpUrl}
              onChange={(event) => setMcpUrl(event.target.value)}
              className="mt-1 font-mono text-xs"
              autoComplete="off"
            />
          </div>
          <div>
            <Label htmlFor="ai-outbound-key">MCP 访问 Key</Label>
            <Input
              id="ai-outbound-key"
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder={
                configured
                  ? `${initial.apiKeyMasked}（留空保持不变）`
                  : "粘贴外呼平台只读凭据"
              }
              className="mt-1 font-mono"
              autoComplete="new-password"
            />
          </div>
        </div>

        <div className="mt-4 grid gap-2 sm:grid-cols-2">
          <label className="flex min-h-11 items-center justify-between gap-3 rounded-[9px] border border-[var(--bd-default)] px-3">
            <span>
              <span className="block text-sm font-medium">启用接入</span>
              <span className="block text-[11px] text-[var(--t-muted)]">
                关闭后手工与自动同步都会停止
              </span>
            </span>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(event) => setEnabled(event.target.checked)}
              className="size-5 accent-[var(--teal)]"
            />
          </label>
          <label className="flex min-h-11 items-center justify-between gap-3 rounded-[9px] border border-[var(--bd-default)] px-3">
            <span>
              <span className="block text-sm font-medium">
                每 5 分钟自动同步
              </span>
              <span className="block text-[11px] text-[var(--t-muted)]">
                重复通话 ID 自动跳过
              </span>
            </span>
            <input
              type="checkbox"
              checked={autoSyncEnabled}
              onChange={(event) =>
                setAutoSyncEnabled(event.target.checked)
              }
              className="size-5 accent-[var(--teal)]"
            />
          </label>
        </div>

        <div className="mt-4 flex flex-wrap gap-2">
          <Button onClick={save} disabled={pending} className="gap-1.5">
            {pending ? (
              <LoaderCircle className="size-3.5 animate-spin" />
            ) : (
              <Save className="size-3.5" />
            )}
            保存配置
          </Button>
          <Button
            variant="outline"
            onClick={testConnection}
            disabled={actionsDisabled}
            className="gap-1.5"
          >
            <ShieldCheck className="size-3.5" />
            测试 MCP 连接
          </Button>
          <Button
            variant="outline"
            onClick={loadPreview}
            disabled={actionsDisabled}
            className="gap-1.5"
          >
            <Eye className="size-3.5" />
            预览 A/B 线索
          </Button>
          <Button
            onClick={syncLeads}
            disabled={actionsDisabled}
            className="gap-1.5"
          >
            <CloudDownload className="size-3.5" />
            同步到客户公海
          </Button>
        </div>

        {error ? (
          <p role="alert" className="mt-3 text-sm text-[var(--red)]">
            {error}
          </p>
        ) : null}
        {message ? (
          <p role="status" className="mt-3 text-sm text-[var(--green)]">
            {message}
          </p>
        ) : null}
      </section>

      {preview ? (
        <section className="rounded-[14px] border border-[var(--bd-default)] bg-card p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold">A/B 意向预览</h2>
              <p className="mt-1 text-xs text-[var(--t-muted)]">
                仅显示手机号后四位。已导入 {preview.alreadyImportedCount} 条，无效 {preview.rejectedCount} 条。
              </p>
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={loadPreview}
              disabled={pending}
              className="gap-1"
            >
              <RefreshCw className="size-3" />
              刷新
            </Button>
          </div>

          {preview.items.length === 0 ? (
            <p className="mt-4 text-sm text-[var(--t-muted)]">
              当前没有新的 A/B 意向线索。
            </p>
          ) : (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[760px] text-left text-xs">
                <thead className="border-b border-[var(--bd-default)] text-[var(--t-muted)]">
                  <tr>
                    <th className="py-2 pr-3 font-medium">任务</th>
                    <th className="py-2 pr-3 font-medium">手机号</th>
                    <th className="py-2 pr-3 font-medium">意向</th>
                    <th className="py-2 pr-3 font-medium">AI 摘要</th>
                    <th className="py-2 pr-3 font-medium">通话时间</th>
                    <th className="py-2 font-medium">状态</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.items.map((item) => (
                    <tr
                      key={item.externalRecordId}
                      className="border-b border-[var(--bd-subtle)] last:border-0"
                    >
                      <td className="py-2.5 pr-3">
                        {item.externalTaskName}
                      </td>
                      <td className="py-2.5 pr-3 font-mono">
                        •••• {item.phoneLast4}
                      </td>
                      <td className="py-2.5 pr-3">
                        {item.intentLevel}级
                      </td>
                      <td className="max-w-[340px] py-2.5 pr-3">
                        <div className="line-clamp-2">
                          {item.summary}
                        </div>
                        <div className="mt-1 text-[10px] text-[var(--t-muted)]">
                          {item.tags.join(" · ") || "无 AI 标签"}
                        </div>
                      </td>
                      <td className="py-2.5 pr-3 text-[var(--t-muted)]">
                        {formatTime(item.callStartedAt)}
                      </td>
                      <td className="py-2.5">
                        {item.alreadyImported ? "已导入" : "待同步"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}

      {syncResult ? (
        <section className="rounded-[14px] border border-[var(--bd-default)] bg-card p-4">
          <h2 className="text-sm font-semibold">最近一次手工同步</h2>
          <div className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-5">
            <div className="rounded-[9px] bg-[var(--bg-sunken)] p-3">
              扫描 {syncResult.scanned}
            </div>
            <div className="rounded-[9px] bg-[var(--green-bg)] p-3 text-[var(--green)]">
              新增 {syncResult.imported}
            </div>
            <div className="rounded-[9px] bg-[var(--bg-sunken)] p-3">
              已存在 {syncResult.alreadyImported}
            </div>
            <div className="rounded-[9px] bg-[var(--amber-bg)] p-3 text-[var(--amber)]">
              跳过 {syncResult.skipped}
            </div>
            <div className="rounded-[9px] bg-[var(--red-bg)] p-3 text-[var(--red)]">
              失败 {syncResult.failed}
            </div>
          </div>
        </section>
      ) : null}
    </div>
  );
}

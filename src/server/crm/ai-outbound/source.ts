import "server-only";

import { z } from "zod/v3";
import { ActionError } from "@/lib/action-error";
import {
  parseAiOutboundToolResult,
  type AiOutboundMcpSession,
} from "@/lib/crm/ai-outbound/mcp-client";
import type { AiOutboundLeadCandidate } from "@/lib/crm/ai-outbound/mapper";

const toolEnvelopeSchema = z
  .object({
    success: z.boolean(),
    data: z.unknown(),
    message: z.string().optional(),
  })
  .passthrough();

const taskListSchema = z
  .object({
    data: z.array(
      z
        .object({
          uuid: z.string().min(1),
          name: z.string(),
          is_call_in: z.coerce.number(),
          is_test: z.coerce.number(),
          status_str: z.string().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const recordSchema = z
  .object({
    id: z.string().min(1),
    task_id: z.string().min(1),
    callee: z.string().min(1),
    intention_results: z.union([z.string(), z.number()]),
    calldate: z.string().min(1),
    answerdate: z.string().nullable().optional(),
    duration: z.union([z.string(), z.number()]).optional(),
  })
  .passthrough();

const recordPageSchema = z
  .object({
    items: z.array(recordSchema),
    page: z.number(),
    page_size: z.number(),
    returned_count: z.number(),
    may_have_more: z.boolean(),
  })
  .passthrough();

const qualitySchema = z
  .object({
    intention_tag_log: z
      .object({
        display: z.string().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    record_llm_intention_tag: z
      .array(
        z
          .object({
            llm_intention_tag: z
              .object({
                name: z.string().optional(),
              })
              .passthrough()
              .nullable()
              .optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

export type AiOutboundTaskSource = {
  taskId: string;
  taskName: string;
  status: string;
};

export type AiOutboundRecordSource = z.infer<typeof recordSchema>;
export type AiOutboundQualitySource = z.infer<typeof qualitySchema>;

async function callToolJson(
  session: AiOutboundMcpSession,
  name: string,
  args: Record<string, unknown>,
) {
  const raw = parseAiOutboundToolResult(
    await session.callTool(name, args),
  );
  const envelope = toolEnvelopeSchema.parse(raw);
  if (!envelope.success) {
    throw new ActionError(
      `AI 外呼平台查询失败：${envelope.message ?? "未知错误"}`,
    );
  }
  return envelope.data;
}

export async function discoverAiOutboundTasks(
  session: AiOutboundMcpSession,
) {
  const data = taskListSchema.parse(
    await callToolJson(session, "task_list", {
      page: 1,
      size: 100,
    }),
  );
  return data.data
    .filter(
      (task) => task.is_call_in === 0 && task.is_test === 0,
    )
    .map(
      (task): AiOutboundTaskSource => ({
        taskId: task.uuid,
        taskName: task.name,
        status: task.status_str ?? "",
      }),
    );
}

export async function listAiOutboundRecords(
  session: AiOutboundMcpSession,
  taskId: string,
  options: { maxPages?: number } = {},
) {
  const maxPages = Math.max(1, Math.min(5, options.maxPages ?? 5));
  const records: AiOutboundRecordSource[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const data = recordPageSchema.parse(
      await callToolJson(session, "task_records_list", {
        task_id: taskId,
        page,
        page_size: 100,
        intention_tags: ["1", "2"],
        sort: "calldate",
        order: "desc",
      }),
    );
    records.push(...data.items);
    if (!data.may_have_more || data.items.length === 0) break;
  }
  return records;
}

export async function getAiOutboundQuality(
  session: AiOutboundMcpSession,
  taskId: string,
  recordId: string,
) {
  try {
    return qualitySchema.parse(
      await callToolJson(
        session,
        "task_records_quality_check",
        {
          task_id: taskId,
          record_id: recordId,
        },
      ),
    );
  } catch {
    return null;
  }
}

export async function collectAiOutboundLeads(
  session: AiOutboundMcpSession,
  options: {
    mapRecord: (input: {
      externalTaskId: string;
      externalTaskName: string;
      record: AiOutboundRecordSource;
      quality: AiOutboundQualitySource | null;
    }) => {
      ok: boolean;
      lead?: AiOutboundLeadCandidate;
      code?: string;
      message?: string;
    };
    maxPages?: number;
    maxLeads?: number;
  },
) {
  const maxLeads = Math.max(
    1,
    Math.min(500, options.maxLeads ?? 500),
  );
  const tasks = await discoverAiOutboundTasks(session);
  const mapped: AiOutboundLeadCandidate[] = [];
  const rejected: Array<{
    taskId: string;
    taskName: string;
    recordId: string;
    code: string;
    message: string;
  }> = [];

  for (const task of tasks) {
    if (mapped.length >= maxLeads) break;
    const records = await listAiOutboundRecords(session, task.taskId, {
      maxPages: options.maxPages,
    });
    for (const record of records) {
      if (mapped.length >= maxLeads) break;
      const quality = await getAiOutboundQuality(
        session,
        task.taskId,
        record.id,
      );
      const result = options.mapRecord({
        externalTaskId: task.taskId,
        externalTaskName: task.taskName,
        record,
        quality,
      });
      if (result.ok && result.lead) {
        mapped.push(result.lead);
      } else {
        rejected.push({
          taskId: task.taskId,
          taskName: task.taskName,
          recordId: record.id,
          code: result.code ?? "INVALID_RECORD",
          message: result.message ?? "记录无效",
        });
      }
    }
  }

  return { tasks, leads: mapped, rejected };
}

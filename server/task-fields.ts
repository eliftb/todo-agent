import { z } from "zod";
import { efforts, extrasOf, priorities, type TaskStore } from "./task-store.ts";

// HTTP API 和智能体工具共用同一套字段规则，避免两边校验不一致。

export const titleSchema = z.string().trim().min(1).max(200);

export const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式应为 YYYY-MM-DD")
  .refine((value) => {
    // 拒绝 2026-02-30 这类格式正确但不存在的日期。
    const date = new Date(value + "T00:00:00Z");
    return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
  }, "日期不存在");

export const prioritySchema = z.enum(priorities);
export const effortSchema = z.enum(efforts);

/** 子任务只支持一层：父任务必须存在，且本身不是子任务。返回错误信息或 undefined。 */
export function checkParent(tasks: TaskStore, parentId: string): string | undefined {
  const parent = tasks.list().find((task) => task.id === parentId);
  if (!parent) return "找不到父任务。";
  if (extrasOf(parent).parentId) return "子任务下不能再创建子任务。";
  return undefined;
}

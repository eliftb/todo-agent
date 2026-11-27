import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import { z } from "zod";
import { describeDue } from "./dates.ts";
import {
  checkParent,
  dateSchema,
  effortSchema,
  prioritySchema,
  titleSchema,
} from "./task-fields.ts";
import { extrasOf, type Task, type TaskExtras, type TaskStore } from "./task-store.ts";

// 智能体只能通过这里的四个工具读写清单。工具直接调用 TaskStore，
// 与 /api/tasks 共用同一份存储和同一套字段校验。

const SHORT_ID = 8;
const priorityLabel = { high: "高", medium: "中", low: "低" } as const;
const effortLabel = { small: "小", medium: "中", large: "大" } as const;

export interface ToolContext {
  tasks: TaskStore;
  today: string;
}

type TaskView = Task & TaskExtras;
// 统一把存储里的任务转换成带已校验扩展字段的视图，格式异常的字段视为未设置。
const view = (task: Task): TaskView => ({ ...task, ...extrasOf(task) });
const load = (ctx: ToolContext): TaskView[] => ctx.tasks.list().map(view);

// ---------- 展示 ----------

function describe(task: TaskView, today: string): string {
  const parts = [`[${task.id.slice(0, SHORT_ID)}] ${task.done ? "✅" : "⬜"} ${task.title}`];
  if (task.dueDate) {
    const overdue = !task.done && task.dueDate < today;
    parts.push(
      `截止 ${task.dueDate}（${describeDue(task.dueDate, today)}）${overdue ? " ⚠️逾期" : ""}`,
    );
  }
  if (task.priority) parts.push(`优先级 ${priorityLabel[task.priority]}`);
  if (task.effort) parts.push(`工作量 ${effortLabel[task.effort]}`);
  return parts.join(" | ");
}

/** 把任务排成树：子任务缩进在父任务下方。只给出部分任务时，孤立的子任务会注明所属父任务。 */
export function formatTasks(shown: TaskView[], all: TaskView[], today: string): string {
  if (shown.length === 0) return "（没有符合条件的任务）";
  const ids = new Set(shown.map((task) => task.id));
  const lines: string[] = [];
  for (const task of shown) {
    if (task.parentId && ids.has(task.parentId)) continue;
    let line = describe(task, today);
    if (task.parentId) {
      const parent = all.find((item) => item.id === task.parentId);
      if (parent) line += ` （「${parent.title}」的子任务）`;
    }
    lines.push(line);
    for (const child of shown.filter((item) => item.parentId === task.id)) {
      lines.push("    └ " + describe(child, today));
    }
  }
  return lines.join("\n");
}

/** 整份清单的文本视图，用于系统提示词和修改后的回执。 */
export function formatStore(tasks: TaskStore, today: string): string {
  const all = tasks.list().map(view);
  return formatTasks(all, all, today);
}

// ---------- 工具定义 ----------

const date = { type: "string", description: "YYYY-MM-DD" };
const priority = { type: "string", enum: ["high", "medium", "low"], description: "优先级" };
const effort = { type: "string", enum: ["small", "medium", "large"], description: "工作量" };

export const toolDefinitions: ChatCompletionFunctionTool[] = [
  {
    type: "function",
    function: {
      name: "list_tasks",
      description: "查询任务。可按完成状态和截止日期范围（含两端）筛选；不传参数返回全部任务。",
      parameters: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["all", "pending", "done"] },
          due_from: date,
          due_to: date,
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_tasks",
      description:
        "新增一条或多条任务。若已有同名的未完成任务会跳过，除非 allow_duplicate 为 true（仅在用户明确要求重复添加时使用）。",
      parameters: {
        type: "object",
        required: ["tasks"],
        properties: {
          tasks: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              required: ["title"],
              properties: {
                title: { type: "string", description: "简洁的任务内容，不含「帮我记一下」等口语" },
                due_date: date,
                priority,
                effort,
                parent_id: { type: "string", description: "创建子任务时填写父任务 id" },
              },
            },
          },
          allow_duplicate: { type: "boolean" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_task",
      description:
        "修改一条任务：标记完成/未完成、改标题、设置或清除（传 null）截止日期、优先级、工作量。" +
        "完成父任务时，complete_subtasks 为 true 会一并完成其全部子任务。",
      parameters: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "string" },
          done: { type: "boolean" },
          title: { type: "string" },
          due_date: { type: ["string", "null"], description: "YYYY-MM-DD，null 表示清除" },
          priority: { ...priority, type: ["string", "null"], enum: [...priority.enum, null] },
          effort: { ...effort, type: ["string", "null"], enum: [...effort.enum, null] },
          complete_subtasks: { type: "boolean" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_tasks",
      description: "删除一条或多条任务，其子任务会被一并删除。",
      parameters: {
        type: "object",
        required: ["ids"],
        properties: { ids: { type: "array", minItems: 1, items: { type: "string" } } },
      },
    },
  },
];

// ---------- 参数校验 ----------

const listArgs = z.object({
  status: z.enum(["all", "pending", "done"]).optional(),
  due_from: dateSchema.optional(),
  due_to: dateSchema.optional(),
});
const addArgs = z.object({
  tasks: z
    .array(
      z.object({
        title: titleSchema,
        due_date: dateSchema.optional(),
        priority: prioritySchema.optional(),
        effort: effortSchema.optional(),
        parent_id: z.string().optional(),
      }),
    )
    .min(1)
    .max(20),
  allow_duplicate: z.boolean().optional(),
});
const updateArgs = z.object({
  id: z.string(),
  done: z.boolean().optional(),
  title: titleSchema.optional(),
  due_date: dateSchema.nullable().optional(),
  priority: prioritySchema.nullable().optional(),
  effort: effortSchema.nullable().optional(),
  complete_subtasks: z.boolean().optional(),
});
const deleteArgs = z.object({ ids: z.array(z.string()).min(1).max(50) });

class ToolError extends Error {}

/** 接受完整 id 或清单里显示的 8 位短 id；前缀不唯一时报错而不是猜。 */
function resolveId(tasks: TaskView[], id: string): TaskView {
  const key = id.trim().replace(/^\[|\]$/g, "");
  const exact = tasks.find((task) => task.id === key);
  if (exact) return exact;
  const matches = key.length >= 4 ? tasks.filter((task) => task.id.startsWith(key)) : [];
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) throw new ToolError(`id「${id}」对应多条任务，请使用更完整的 id。`);
  throw new ToolError(`找不到 id 为「${id}」的任务，请先调用 list_tasks 确认。`);
}

const normalize = (title: string) => title.replace(/\s+/g, "").toLowerCase();

// ---------- 执行 ----------

function listTasks(ctx: ToolContext, args: z.infer<typeof listArgs>) {
  const all = load(ctx);
  const status = args.status ?? "all";
  const shown = all.filter((task) => {
    if (status === "pending" && task.done) return false;
    if (status === "done" && !task.done) return false;
    if (args.due_from || args.due_to) {
      if (!task.dueDate) return false;
      if (args.due_from && task.dueDate < args.due_from) return false;
      if (args.due_to && task.dueDate > args.due_to) return false;
    }
    return true;
  });
  return { count: shown.length, tasks: formatTasks(shown, all, ctx.today) };
}

function addTasks(ctx: ToolContext, args: z.infer<typeof addArgs>) {
  const added: string[] = [];
  const skipped: string[] = [];
  for (const input of args.tasks) {
    const all = load(ctx);
    // 单条失败只跳过这一条，已添加的任务照常报告，避免模型误以为全部失败而重复添加。
    let parent: TaskView | undefined;
    try {
      parent = input.parent_id ? resolveId(all, input.parent_id) : undefined;
      const error = parent && checkParent(ctx.tasks, parent.id);
      if (error) throw new ToolError(error);
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      skipped.push(`「${input.title}」未添加：${error.message}`);
      continue;
    }
    const duplicate = all.find(
      (task) =>
        !task.done &&
        task.parentId === parent?.id &&
        normalize(task.title) === normalize(input.title),
    );
    if (duplicate && !args.allow_duplicate) {
      skipped.push(`「${input.title}」已在清单中（未完成）`);
      continue;
    }
    const task = ctx.tasks.create(input.title, {
      dueDate: input.due_date,
      priority: input.priority,
      effort: input.effort,
      parentId: parent?.id,
    });
    added.push(describe(view(task), ctx.today));
  }
  return { added, skipped };
}

function updateTask(ctx: ToolContext, args: z.infer<typeof updateArgs>) {
  const all = load(ctx);
  const task = resolveId(all, args.id);
  const changes = {
    done: args.done,
    title: args.title,
    dueDate: args.due_date,
    priority: args.priority,
    effort: args.effort,
  };
  if (Object.values(changes).every((value) => value === undefined)) {
    throw new ToolError("没有需要修改的字段。");
  }
  const updated = ctx.tasks.update(task.id, changes)!;
  const notes: string[] = [];

  const children = all.filter((item) => item.parentId === task.id);
  const pendingChildren = children.filter((child) => !child.done);
  if (args.done === true && pendingChildren.length > 0) {
    if (args.complete_subtasks) {
      for (const child of pendingChildren) ctx.tasks.update(child.id, { done: true });
      notes.push(`已一并完成 ${pendingChildren.length} 个子任务。`);
    } else {
      notes.push(
        `注意：还有 ${pendingChildren.length} 个子任务未完成：` +
          pendingChildren.map((child) => `「${child.title}」`).join("、"),
      );
    }
  }
  if (task.parentId && args.done === true) {
    const siblings = load(ctx).filter((item) => item.parentId === task.parentId);
    const parent = all.find((item) => item.id === task.parentId);
    if (parent && !parent.done && siblings.every((item) => item.done)) {
      notes.push(`「${parent.title}」的子任务已全部完成，可以询问用户是否把它也标记为完成。`);
    }
  }
  return { updated: describe(view(updated), ctx.today), notes };
}

function deleteTasks(ctx: ToolContext, args: z.infer<typeof deleteArgs>) {
  const all = load(ctx);
  const targets = [...new Set(args.ids.map((id) => resolveId(all, id).id))];
  const deleted: string[] = [];
  for (const id of targets) {
    // 若父任务已在本次删除中被级联删掉，子任务 id 就不存在了，跳过即可。
    for (const task of ctx.tasks.remove(id).map(view)) {
      deleted.push(task.parentId ? `${task.title}（子任务）` : task.title);
    }
  }
  return { deleted };
}

const handlers = {
  list_tasks: [listArgs, listTasks],
  add_tasks: [addArgs, addTasks],
  update_task: [updateArgs, updateTask],
  delete_tasks: [deleteArgs, deleteTasks],
} as const;

/** 执行一次工具调用，结果总是 JSON 字符串；参数错误也作为结果返回，让模型自行纠正。 */
export function runTool(ctx: ToolContext, name: string, rawArgs: string): string {
  const handler = handlers[name as keyof typeof handlers];
  if (!handler) return JSON.stringify({ error: `未知工具：${name}` });

  let parsed: unknown;
  try {
    parsed = rawArgs.trim() ? JSON.parse(rawArgs) : {};
  } catch {
    return JSON.stringify({ error: "参数不是有效的 JSON。" });
  }
  const [schema, run] = handler;
  const args = schema.safeParse(parsed);
  if (!args.success) {
    return JSON.stringify({ error: "参数无效：" + z.prettifyError(args.error) });
  }
  try {
    const result = (run as (ctx: ToolContext, args: unknown) => object)(ctx, args.data);
    const mutated = name !== "list_tasks";
    // 修改后附上最新清单，模型据此回复，不必再查询一次。
    return JSON.stringify(
      mutated ? { ...result, current_list: formatStore(ctx.tasks, ctx.today) } : result,
    );
  } catch (error) {
    if (error instanceof ToolError) return JSON.stringify({ error: error.message });
    throw error;
  }
}

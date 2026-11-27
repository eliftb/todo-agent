import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

export const priorities = ["high", "medium", "low"] as const;
export const efforts = ["small", "medium", "large"] as const;

// 存储层只要求 id、title、done，其余字段原样保留。
// 文件里可能有别的程序写入的同名字段（例如数字形式的 priority），读取时不能因此报错。
const storedTask = z.looseObject({ id: z.string(), title: z.string(), done: z.boolean() });
const taskList = z.array(storedTask);
export type Task = z.infer<typeof storedTask>;

// 本项目使用的扩展字段。格式不符合预期的值在读取时视为未设置，但不会被删除。
const taskExtras = z.object({
  dueDate: z.string().optional().catch(undefined),
  priority: z.enum(priorities).optional().catch(undefined),
  effort: z.enum(efforts).optional().catch(undefined),
  parentId: z.string().optional().catch(undefined),
});
export type TaskExtras = z.infer<typeof taskExtras>;
export const extrasOf = (task: Task): TaskExtras => taskExtras.parse(task);

export type NewTask = TaskExtras;
// null 表示清除该字段，例如取消截止日期。子任务归属创建后不可修改。
export type TaskChanges = Partial<Pick<Task, "title" | "done">> & {
  [K in Exclude<keyof TaskExtras, "parentId">]?: TaskExtras[K] | null;
};

export interface TaskStore {
  list(): Task[];
  create(title: string, fields?: NewTask): Task;
  update(id: string, changes: TaskChanges): Task | undefined;
  /** 删除任务及其全部子任务，返回被删除的任务；任务不存在时返回空数组。 */
  remove(id: string): Task[];
}

export function createJsonTaskStore(filename: string): TaskStore {
  function list(): Task[] {
    if (!existsSync(filename)) return [];
    return taskList.parse(JSON.parse(readFileSync(filename, "utf8")));
  }

  // 同一服务进程内同步完成读写；替换文件前，原清单始终完整可读。
  function save(tasks: Task[]) {
    mkdirSync(dirname(filename), { recursive: true });
    const temporary = filename + ".tmp";
    writeFileSync(temporary, JSON.stringify(tasks, null, 2) + "\n");
    renameSync(temporary, filename);
  }

  return {
    list,

    create(title, fields = {}) {
      const task: Task = { id: randomUUID(), title, done: false };
      // 只写入有值的扩展字段，基础任务仍是 { id, title, done }。
      for (const [key, value] of Object.entries(fields)) {
        if (value !== undefined) Object.assign(task, { [key]: value });
      }
      save([...list(), task]);
      return task;
    },

    update(id, changes) {
      const tasks = list();
      const task = tasks.find((item) => item.id === id);
      if (!task) return undefined;

      for (const [key, value] of Object.entries(changes)) {
        if (value === null) delete (task as Record<string, unknown>)[key];
        else if (value !== undefined) Object.assign(task, { [key]: value });
      }
      save(tasks);
      return task;
    },

    remove(id) {
      const tasks = list();
      if (!tasks.some((task) => task.id === id)) return [];

      // 级联删除所有后代，避免留下找不到父任务的子任务。
      const removed = new Set([id]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const task of tasks) {
          const { parentId } = extrasOf(task);
          if (parentId && removed.has(parentId) && !removed.has(task.id)) {
            removed.add(task.id);
            grew = true;
          }
        }
      }
      save(tasks.filter((task) => !removed.has(task.id)));
      return tasks.filter((task) => removed.has(task.id));
    },
  };
}

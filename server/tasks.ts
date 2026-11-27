import { Router } from "express";
import { z } from "zod";
import {
  checkParent,
  dateSchema,
  effortSchema,
  prioritySchema,
  titleSchema,
} from "./task-fields.ts";
import type { TaskStore } from "./task-store.ts";

const createTaskSchema = z.strictObject({
  title: titleSchema,
  dueDate: dateSchema.optional(),
  priority: prioritySchema.optional(),
  effort: effortSchema.optional(),
  parentId: z.string().optional(),
});
const updateTaskSchema = z
  .strictObject({
    title: titleSchema.optional(),
    done: z.boolean().optional(),
    dueDate: dateSchema.nullable().optional(),
    priority: prioritySchema.nullable().optional(),
    effort: effortSchema.nullable().optional(),
  })
  .refine((changes) => Object.keys(changes).length > 0);

const taskNotFound = { error: "找不到这条任务。" };

export function taskRouter(tasks: TaskStore) {
  const router = Router();

  router.get("/", (_req, res) => {
    res.json(tasks.list());
  });

  router.post("/", (req, res) => {
    const input = createTaskSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: "请提供 1 至 200 个字符的任务标题和有效的可选字段。" });
    }
    const { title, ...fields } = input.data;
    const parentError = fields.parentId && checkParent(tasks, fields.parentId);
    if (parentError) return res.status(400).json({ error: parentError });
    res.status(201).json(tasks.create(title, fields));
  });

  router.patch("/:id", (req, res) => {
    const input = updateTaskSchema.safeParse(req.body);
    if (!input.success) {
      return res
        .status(400)
        .json({ error: "请提供有效的 title、done、dueDate、priority 或 effort 字段。" });
    }

    const updated = tasks.update(req.params.id, input.data);
    if (!updated) return res.status(404).json(taskNotFound);
    res.json(updated);
  });

  // 删除父任务时会一并删除其子任务。
  router.delete("/:id", (req, res) => {
    if (tasks.remove(req.params.id).length === 0) return res.status(404).json(taskNotFound);
    res.sendStatus(204);
  });

  return router;
}

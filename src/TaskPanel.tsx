import { useEffect, useState } from "react";

interface Task {
  id: string;
  title: string;
  done: boolean;
  dueDate?: unknown;
  priority?: unknown;
  effort?: unknown;
  parentId?: unknown;
}

const priorityLabel: Record<string, string> = { high: "高", medium: "中", low: "低" };
const effortLabel: Record<string, string> = { small: "小", medium: "中", large: "大" };
const priorityRank: Record<string, number> = { high: 0, medium: 1, low: 2 };

const text = (value: unknown) => (typeof value === "string" ? value : undefined);

function localToday() {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

// 待处理的排在前面：有截止日期的按日期，其余按优先级。
function compare(a: Task, b: Task) {
  const dueA = text(a.dueDate) ?? "9999";
  const dueB = text(b.dueDate) ?? "9999";
  if (dueA !== dueB) return dueA < dueB ? -1 : 1;
  return (priorityRank[text(a.priority) ?? ""] ?? 3) - (priorityRank[text(b.priority) ?? ""] ?? 3);
}

interface TaskPanelProps {
  /** 每次对话回复后递增，用于重新拉取清单。 */
  version: number;
}

export function TaskPanel({ version }: TaskPanelProps) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [error, setError] = useState("");
  const [showDone, setShowDone] = useState(false);
  const [open, setOpen] = useState(false);

  async function load() {
    try {
      const response = await fetch("/api/tasks");
      if (!response.ok) throw new Error();
      setTasks(await response.json());
      setError("");
    } catch {
      setError("清单加载失败");
    }
  }

  useEffect(() => {
    void load();
  }, [version]);

  async function toggle(task: Task) {
    await fetch(`/api/tasks/${task.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ done: !task.done }),
    });
    void load();
  }

  const today = localToday();
  const ids = new Set(tasks.map((task) => task.id));
  const roots = tasks.filter((task) => !ids.has(text(task.parentId) ?? ""));
  const childrenOf = (task: Task) => tasks.filter((item) => item.parentId === task.id);
  const pending = roots.filter((task) => !task.done).sort(compare);
  const done = roots.filter((task) => task.done);
  const overdue = pending.filter((task) => (text(task.dueDate) ?? "9999") < today);
  const dueToday = pending.filter((task) => task.dueDate === today);
  const rest = pending.filter((task) => !overdue.includes(task) && !dueToday.includes(task));

  function row(task: Task, child = false) {
    const due = text(task.dueDate);
    const priority = text(task.priority);
    const effort = text(task.effort);
    const children = child ? [] : childrenOf(task);
    const finished = children.filter((item) => item.done).length;
    return (
      <li key={task.id} className={child ? "child" : undefined}>
        <label className={task.done ? "done" : undefined}>
          <input type="checkbox" checked={task.done} onChange={() => void toggle(task)} />
          <span className="title">{task.title}</span>
        </label>
        <div className="meta">
          {children.length > 0 && (
            <span>
              子任务 {finished}/{children.length}
            </span>
          )}
          {due && !task.done && (
            <span className={due < today ? "late" : due === today ? "soon" : undefined}>
              {due === today ? "今天" : due.slice(5)}
            </span>
          )}
          {priority && priorityLabel[priority] && (
            <span className={`priority ${priority}`}>{priorityLabel[priority]}</span>
          )}
          {effort && effortLabel[effort] && <span>工作量{effortLabel[effort]}</span>}
        </div>
        {children.length > 0 && <ul>{children.map((item) => row(item, true))}</ul>}
      </li>
    );
  }

  function group(title: string, items: Task[], tone?: string) {
    if (items.length === 0) return null;
    return (
      <section className={tone}>
        <h2>
          {title} <span>{items.length}</span>
        </h2>
        <ul>{items.map((task) => row(task))}</ul>
      </section>
    );
  }

  const summary =
    pending.length === 0
      ? "没有待办"
      : `待办 ${pending.length}` + (overdue.length ? ` · 逾期 ${overdue.length}` : "");

  return (
    <aside className={`tasks ${open ? "open" : ""}`} aria-label="待办清单">
      <button className="tasks-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        📋 {summary}
        <span aria-hidden="true">{open ? "▴" : "▾"}</span>
      </button>
      <div className="tasks-body">
        <h1 className="tasks-heading">我的清单</h1>
        {error && <p className="error">{error}</p>}
        {tasks.length === 0 && !error && (
          <p className="empty">还没有任务，试着对小明说「帮我记一下买牛奶」。</p>
        )}
        {group("已逾期", overdue, "late")}
        {group("今天到期", dueToday, "soon")}
        {group(overdue.length || dueToday.length ? "其他待办" : "待办", rest)}
        {done.length > 0 && (
          <section className="finished">
            <button className="link" onClick={() => setShowDone(!showDone)}>
              已完成 {done.length} {showDone ? "▴" : "▾"}
            </button>
            {showDone && <ul>{done.map((task) => row(task))}</ul>}
          </section>
        )}
      </div>
    </aside>
  );
}

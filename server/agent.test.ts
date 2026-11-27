import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type {
  ChatCompletion,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import { createAgent, type ModelClient } from "./agent.ts";
import { runTool } from "./agent-tools.ts";
import { calendar, describeDue, todayIn } from "./dates.ts";
import { createJsonTaskStore } from "./task-store.ts";

const today = "2026-11-27";

async function tempStore(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "todo-agent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, "tasks.json");
  return { tasks: createJsonTaskStore(filename), filename };
}

function call(ctx: Parameters<typeof runTool>[0], name: string, args: unknown) {
  return JSON.parse(runTool(ctx, name, JSON.stringify(args)));
}

// ---------- 工具层：验收对话中的每一步 ----------

test("工具可以按验收对话完成新增、查看、完成和删除", async (t) => {
  const { tasks } = await tempStore(t);
  const ctx = { tasks, today };

  call(ctx, "add_tasks", { tasks: [{ title: "买牛奶" }] });
  call(ctx, "add_tasks", { tasks: [{ title: "取快递" }] });
  const listed = call(ctx, "list_tasks", {});
  assert.equal(listed.count, 2);
  assert.match(listed.tasks, /⬜ 买牛奶/);
  assert.match(listed.tasks, /⬜ 取快递/);

  const [milk, parcel] = tasks.list();
  // 模型看到的是 8 位短 id，工具要能解析。
  call(ctx, "update_task", { id: milk!.id.slice(0, 8), done: true });
  call(ctx, "delete_tasks", { ids: [parcel!.id.slice(0, 8)] });

  assert.deepEqual(tasks.list(), [{ id: milk!.id, title: "买牛奶", done: true }]);
  assert.match(call(ctx, "list_tasks", {}).tasks, /✅ 买牛奶/);
});

test("已有同名未完成任务时跳过，除非明确允许重复", async (t) => {
  const { tasks } = await tempStore(t);
  const ctx = { tasks, today };
  call(ctx, "add_tasks", { tasks: [{ title: "买牛奶" }] });

  const again = call(ctx, "add_tasks", { tasks: [{ title: " 买 牛奶 " }, { title: "取快递" }] });
  assert.equal(again.added.length, 1);
  assert.equal(again.skipped.length, 1);
  assert.equal(tasks.list().length, 2);

  call(ctx, "add_tasks", { tasks: [{ title: "买牛奶" }], allow_duplicate: true });
  assert.equal(tasks.list().length, 3);
});

test("工具拒绝无效参数和不存在的 id，且不修改清单", async (t) => {
  const { tasks } = await tempStore(t);
  const ctx = { tasks, today };
  call(ctx, "add_tasks", { tasks: [{ title: "买牛奶" }] });
  const before = tasks.list();

  assert.match(call(ctx, "add_tasks", { tasks: [{ title: "  " }] }).error, /参数无效/);
  assert.match(
    call(ctx, "add_tasks", { tasks: [{ title: "交房租", due_date: "2026-02-30" }] }).error,
    /参数无效/,
  );
  assert.match(call(ctx, "update_task", { id: "nope", done: true }).error, /找不到/);
  assert.match(call(ctx, "update_task", { id: before[0]!.id }).error, /没有需要修改/);
  // 其中一个 id 不存在时，整批删除都不执行。
  assert.match(call(ctx, "delete_tasks", { ids: [before[0]!.id, "nope"] }).error, /找不到/);
  assert.match(runTool(ctx, "delete_tasks", "{oops"), /不是有效的 JSON/);
  assert.match(runTool(ctx, "drop_table", "{}"), /未知工具/);
  assert.deepEqual(tasks.list(), before);
});

test("截止日期可以设置、清除，并按日期范围筛选", async (t) => {
  const { tasks } = await tempStore(t);
  const ctx = { tasks, today };
  call(ctx, "add_tasks", {
    tasks: [
      { title: "交房租", due_date: today, priority: "high" },
      { title: "写周报", due_date: "2026-11-25" },
      { title: "体检", due_date: "2026-12-03", effort: "large" },
      { title: "看书" },
    ],
  });

  const dueToday = call(ctx, "list_tasks", { due_from: today, due_to: today });
  assert.equal(dueToday.count, 1);
  assert.match(dueToday.tasks, /交房租 \| 截止 2026-11-27（今天） \| 优先级 高/);

  const overdue = call(ctx, "list_tasks", { status: "pending", due_to: "2026-11-26" });
  assert.match(overdue.tasks, /写周报.*已逾期 2 天.*逾期/);

  const book = tasks.list()[3]!;
  call(ctx, "update_task", { id: book.id, due_date: "2026-11-28" });
  assert.equal(tasks.list()[3]!.dueDate, "2026-11-28");
  call(ctx, "update_task", { id: book.id, due_date: null });
  assert.equal("dueDate" in tasks.list()[3]!, false);
});

test("子任务只支持一层，删除父任务时一并删除子任务", async (t) => {
  const { tasks } = await tempStore(t);
  const ctx = { tasks, today };
  call(ctx, "add_tasks", { tasks: [{ title: "搬家" }, { title: "买菜" }] });
  const move = tasks.list()[0]!;
  call(ctx, "add_tasks", {
    tasks: [
      { title: "打包", parent_id: move.id },
      { title: "联系搬家公司", parent_id: move.id },
    ],
  });
  const pack = tasks.list().find((task) => task.title === "打包")!;

  const nested = call(ctx, "add_tasks", { tasks: [{ title: "买纸箱", parent_id: pack.id }] });
  assert.match(nested.skipped[0], /子任务下不能再创建子任务/);

  assert.match(call(ctx, "list_tasks", {}).tasks, /⬜ 搬家\n {4}└ .*打包\n {4}└ .*联系搬家公司/);

  const deleted = call(ctx, "delete_tasks", { ids: [move.id, pack.id] });
  assert.deepEqual(deleted.deleted, ["搬家", "打包（子任务）", "联系搬家公司（子任务）"]);
  assert.deepEqual(
    tasks.list().map((task) => task.title),
    ["买菜"],
  );
});

test("完成父任务时提示未完成的子任务，或按要求一并完成", async (t) => {
  const { tasks } = await tempStore(t);
  const ctx = { tasks, today };
  call(ctx, "add_tasks", { tasks: [{ title: "搬家" }] });
  const move = tasks.list()[0]!;
  call(ctx, "add_tasks", {
    tasks: [
      { title: "打包", parent_id: move.id },
      { title: "退租", parent_id: move.id },
    ],
  });

  const warned = call(ctx, "update_task", { id: move.id, done: true });
  assert.match(warned.notes[0], /还有 2 个子任务未完成/);

  call(ctx, "update_task", { id: move.id, done: false });
  const all = call(ctx, "update_task", { id: move.id, done: true, complete_subtasks: true });
  assert.match(all.notes[0], /一并完成 2 个子任务/);
  assert.ok(tasks.list().every((task) => task.done));
});

test("最后一个子任务完成时提示父任务", async (t) => {
  const { tasks } = await tempStore(t);
  const ctx = { tasks, today };
  call(ctx, "add_tasks", { tasks: [{ title: "搬家" }] });
  call(ctx, "add_tasks", { tasks: [{ title: "打包", parent_id: tasks.list()[0]!.id }] });
  const result = call(ctx, "update_task", { id: tasks.list()[1]!.id, done: true });
  assert.match(result.notes[0], /「搬家」的子任务已全部完成/);
});

test("格式不符的已有扩展字段被忽略但保留", async (t) => {
  const { tasks, filename } = await tempStore(t);
  await writeFile(
    filename,
    JSON.stringify([{ id: "a", title: "买牛奶", done: false, priority: 1 }]),
  );
  const ctx = { tasks, today };

  assert.doesNotMatch(call(ctx, "list_tasks", {}).tasks, /优先级/);
  call(ctx, "update_task", { id: "a", done: true });
  assert.deepEqual(tasks.list(), [{ id: "a", title: "买牛奶", done: true, priority: 1 }]);
});

// ---------- 日期 ----------

test("按指定时区计算今天，并生成日期表", () => {
  // UTC 11 月 27 日 18:00 在上海已经是 28 日。
  assert.equal(todayIn("Asia/Shanghai", new Date("2026-11-27T18:00:00Z")), "2026-11-28");
  assert.equal(todayIn("UTC", new Date("2026-11-27T18:00:00Z")), "2026-11-27");
  assert.equal(describeDue("2026-11-28", today), "明天");
  assert.equal(describeDue("2026-11-20", today), "已逾期 7 天");
  const lines = calendar(today).split("\n");
  assert.equal(lines.length, 14);
  assert.equal(lines[0], "2026-11-27 周五（今天）");
  assert.equal(lines[5], "2026-12-02 周三");
});

// ---------- 智能体循环（脚本化的假模型） ----------

type Step = { content?: string; calls?: { name: string; args: unknown }[] };

function scriptedClient(steps: Step[]) {
  const requests: ChatCompletionCreateParamsNonStreaming[] = [];
  const client: ModelClient = {
    chat: {
      completions: {
        async create(body) {
          // 记录调用时的快照，之后 conversation 数组还会被追加。
          requests.push({ ...body, messages: [...body.messages] });
          const step = steps.shift();
          if (!step) throw new Error("脚本已用完");
          const tool_calls = step.calls?.map((item, index) => ({
            id: `call_${requests.length}_${index}`,
            type: "function" as const,
            function: { name: item.name, arguments: JSON.stringify(item.args) },
          }));
          return {
            choices: [
              { message: { role: "assistant", content: step.content ?? null, tool_calls } },
            ],
          } as ChatCompletion;
        },
      },
    },
  };
  return { client, requests };
}

const now = () => new Date("2026-11-27T04:00:00Z");

test("智能体调用工具后返回模型的最终回复", async (t) => {
  const { tasks } = await tempStore(t);
  const { client, requests } = scriptedClient([
    { calls: [{ name: "add_tasks", args: { tasks: [{ title: "洗衣服" }] } }] },
    { content: "好的，已记下「洗衣服」。" },
  ]);
  const reply = createAgent({ tasks, getClient: () => client, model: "test", now });

  const answer = await reply([{ role: "user", content: "帮我记一下洗衣服" }]);
  assert.equal(answer, "好的，已记下「洗衣服」。");
  assert.deepEqual(
    tasks.list().map((task) => task.title),
    ["洗衣服"],
  );

  // 系统提示包含今天的日期和清单快照；第二次请求带上了工具结果。
  const system = requests[0]!.messages[0] as { content: string };
  assert.match(system.content, /今天是 2026-11-27（周五）/);
  assert.match(system.content, /没有符合条件的任务/);
  const toolMessage = requests[1]!.messages.at(-1) as ChatCompletionMessageParam & {
    content: string;
  };
  assert.equal(toolMessage.role, "tool");
  assert.match(toolMessage.content, /洗衣服/);
});

test("第二轮对话时，系统提示里是最新的清单", async (t) => {
  const { tasks } = await tempStore(t);
  tasks.create("洗衣服");
  const { client, requests } = scriptedClient([{ content: "已完成。" }]);
  const reply = createAgent({ tasks, getClient: () => client, model: "test", now });
  await reply([
    { role: "user", content: "帮我记一下洗衣服" },
    { role: "assistant", content: "好的。" },
    { role: "user", content: "衣服洗好了" },
  ]);
  const system = requests[0]!.messages[0] as { content: string };
  assert.match(system.content, /⬜ 洗衣服/);
  assert.equal(requests[0]!.messages.length, 4);
});

test("没有配置密钥或模型出错时返回友好提示", async (t) => {
  const { tasks } = await tempStore(t);
  const noKey = createAgent({
    tasks,
    getClient: () => {
      throw new Error("请在 .env 中设置 DEEPSEEK_API_KEY 后重启服务。");
    },
    model: "test",
    now,
  });
  assert.match(await noKey([{ role: "user", content: "你好" }]), /DEEPSEEK_API_KEY/);

  // 第一步已经新增了任务，第二步模型失败：回复中提示用户核对清单。
  const { client } = scriptedClient([
    { calls: [{ name: "add_tasks", args: { tasks: [{ title: "买牛奶" }] } }] },
  ]);
  const broken = createAgent({ tasks, getClient: () => client, model: "test", now });
  t.mock.method(console, "error", () => {});
  const answer = await broken([{ role: "user", content: "记一下买牛奶" }]);
  assert.match(answer, /连不上模型服务.*部分操作可能已经生效/);
});

test("模型一直调用工具时，在步数上限处停止", async (t) => {
  const { tasks } = await tempStore(t);
  const loop = Array.from({ length: 20 }, () => ({ calls: [{ name: "list_tasks", args: {} }] }));
  const { client, requests } = scriptedClient(loop);
  const reply = createAgent({ tasks, getClient: () => client, model: "test", now });
  assert.match(await reply([{ role: "user", content: "看看清单" }]), /步骤太多/);
  assert.equal(requests.length, 8);
});

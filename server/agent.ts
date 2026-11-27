import OpenAI from "openai";
import type {
  ChatCompletion,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import type { ChatMessage } from "../shared/chat.ts";
import { formatStore, runTool, toolDefinitions } from "./agent-tools.ts";
import { calendar, todayIn, weekday } from "./dates.ts";
import type { TaskStore } from "./task-store.ts";

export type { ChatMessage } from "../shared/chat.ts";

/** 只依赖 chat.completions.create，测试时可以换成脚本化的假模型。 */
export interface ModelClient {
  chat: {
    completions: {
      create(
        body: ChatCompletionCreateParamsNonStreaming,
        options?: { timeout?: number },
      ): PromiseLike<ChatCompletion>;
    };
  };
}

interface AgentOptions {
  tasks: TaskStore;
  getClient: () => ModelClient;
  model: string;
  timeZone?: string;
  now?: () => Date;
}

// 每轮最多调用模型的次数；正常操作 2 次即可（调用工具 + 回复），留出纠错余量。
const MAX_STEPS = 8;
// 只把最近的对话发给模型，控制费用；任务状态以清单快照为准，不依赖久远的聊天记录。
const MAX_HISTORY = 20;

function systemPrompt(tasks: TaskStore, today: string): string {
  return `你是「小明」，一个用中文帮用户管理待办清单的助手。

今天是 ${today}（${weekday(today)}）。接下来两周的日期：
${calendar(today)}

当前清单（方括号内是任务 id，只供调用工具使用，不要展示给用户）：
${formatStore(tasks, today)}

## 工作方式
- 只能通过工具修改清单。没有成功调用工具，就不能说「已记下」「已完成」「已删除」。
- 用户用口语描述任务时，先对照当前清单理解指代。例如「牛奶买好了」指的是「买牛奶」，应标记完成；「取快递这条删掉吧」指的是删除「取快递」。
- 「……好了 / 搞定了 / 做完了 / 已经……了」表示完成；「不用……了 / 删掉 / 去掉」表示删除；「还没……」表示改回未完成。
- 新任务的标题要简洁，去掉「帮我记一下」「提醒我」这类说法，例如「帮我记一下洗衣服」→「洗衣服」。时间点（如下午三点）可以留在标题里，日期用 due_date 记录。
- 用户提到日期时，用上面的日期表换算成 YYYY-MM-DD；没提到就不要设置截止日期。只有用户针对这条任务提到时才设置优先级（如「很急」「重要」→ high）和工作量，不要沿用其他任务的设置，也不要自行推测。
- 「今天有哪些任务到期」这类问题，用 list_tasks 的 due_from / due_to 筛选；已逾期的未完成任务也值得提醒。
- 子任务：用户说「给 X 加个子任务 Y」或「X 分成 A、B 两步」时，用 parent_id 创建子任务。子任务下不能再有子任务。

## 不确定时先问
- 如果一句话可能对应多条任务，列出候选让用户选，不要猜。
- 如果找不到对应的任务，告诉用户清单里没有，并简要列出现有未完成任务；不要擅自新建或修改别的任务。
- 一次删除两条以上任务、清空清单、或删除带子任务的任务前，先向用户确认；用户确认后再执行。用户逐条点名要删的除外。
- 完成父任务时如果还有未完成的子任务，问用户是否一并完成。

## 回复格式
- 用简短自然的中文回复，界面只显示纯文本，不要使用 Markdown 语法（如 **、#、表格）。
- 展示清单时每行一条，未完成在前、已完成在后，用 ⬜ 表示待办、✅ 表示已完成，子任务缩进显示；有截止日期、优先级时一并写出，逾期的要指出。
- 每次修改后，用一句话说明做了什么；如果是查询清单，最后用一句话总结还有几项待办。
- 与待办无关的问题可以简短回答，再自然地回到待办上。`;
}

function friendlyError(error: unknown): string {
  if (error instanceof OpenAI.APIError) {
    if (error.status === 401) return "模型 API Key 无效，请检查 .env 中的 DEEPSEEK_API_KEY。";
    if (error.status === 402) return "模型账户余额不足，暂时无法回复。";
    if (error.status === 429) return "请求太频繁了，请稍等几秒再试。";
  }
  if (error instanceof Error && error.message.includes("DEEPSEEK_API_KEY")) return error.message;
  return "小明暂时连不上模型服务，请稍后再试。";
}

export function createAgent({
  tasks,
  getClient,
  model,
  timeZone = "Asia/Shanghai",
  now = () => new Date(),
}: AgentOptions) {
  return async function reply(messages: ChatMessage[]): Promise<string> {
    const today = todayIn(timeZone, now());
    const conversation: ChatCompletionMessageParam[] = [
      { role: "system", content: systemPrompt(tasks, today) },
      ...messages.slice(-MAX_HISTORY),
    ];
    let changed = false;

    try {
      const client = getClient();
      for (let step = 0; step < MAX_STEPS; step++) {
        const completion = await client.chat.completions.create(
          { model, messages: conversation, tools: toolDefinitions, temperature: 0.2 },
          { timeout: 60_000 },
        );
        const message = completion.choices[0]?.message;
        if (!message) break;
        // 原样保留助手消息（包括 DeepSeek 思考模式的 reasoning_content），工具多轮调用时需要回传。
        conversation.push(message as ChatCompletionMessageParam);

        const calls = (message.tool_calls ?? []).filter((call) => call.type === "function");
        if (calls.length === 0) {
          return message.content?.trim() || "抱歉，我没有理解，可以换个说法吗？";
        }
        for (const call of calls) {
          if (call.function.name !== "list_tasks") changed = true;
          conversation.push({
            role: "tool",
            tool_call_id: call.id,
            content: runTool({ tasks, today }, call.function.name, call.function.arguments),
          });
        }
      }
      return "这个请求步骤太多，我没能处理完。请换个说法，或者分成几步告诉我。";
    } catch (error) {
      console.error(error);
      const hint = changed ? "（部分操作可能已经生效，可以问我「看看清单」确认。）" : "";
      return friendlyError(error) + hint;
    }
  };
}

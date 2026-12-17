// Scripted stand-in used when pi cannot be started (no binary / no credentials).
// It emits the same RPC records as a live bridge so the whole UI stays explorable.
import type { SessionSummary } from "./sessions.ts";
import { randomUUID } from "node:crypto";

export type Record0 = { type: string } & Record<string, unknown>;

interface DemoEntry {
	type: string;
	id: string;
	parentId: string | null;
	timestamp: string;
	[key: string]: unknown;
}

const MODELS = [
	{
		id: "deepseek-v4.1-flash",
		name: "DeepSeek-V4.1-Flash",
		provider: "deepseek",
		reasoning: true,
		contextWindow: 131072,
		thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high" },
	},
	{
		id: "glm-5.3",
		name: "GLM-5.3",
		provider: "zai-coding-cn",
		reasoning: true,
		contextWindow: 1000000,
		thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", max: "max" },
	},
	{
		id: "claude-sonnet-4-6",
		name: "Claude Sonnet 4.6",
		provider: "anthropic",
		reasoning: true,
		contextWindow: 200000,
		thinkingLevelMap: { off: null, low: "low", medium: "medium", high: "high" },
	},
];

const COMMANDS = [
	{ name: "skill:doc-to-markdown", description: "把 docx / pptx / xlsx 转成 Markdown 再阅读", source: "skill" },
	{ name: "skill:repo-review", description: "按团队清单做一次代码评审", source: "skill" },
	{ name: "mcp", description: "管理 MCP 服务器：登录、重连、启停", source: "extension" },
	{ name: "review", description: "对当前改动生成评审报告", source: "prompt-template" },
	{ name: "commit", description: "按仓库规范生成提交信息", source: "prompt-template" },
];

const now = (): number => Date.now();
const hex = (): string => randomUUID().replace(/-/g, "").slice(0, 8);
const iso = (ms: number): string => new Date(ms).toISOString();
const usage = (input: number, output: number, cacheRead = 0): Record<string, unknown> => ({
	input,
	output,
	cacheRead,
	cacheWrite: 0,
	totalTokens: input + output,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

function assistantMessage(content: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "deepseek",
		model: "deepseek-v4.1-flash",
		usage: usage(0, 0),
		stopReason: "stop",
		timestamp: now(),
		...extra,
	};
}

export class DemoAgent {
	readonly mode = "demo" as const;
	readonly label = "演示模式";
	readonly defaultCwd: string;
	cwd: string;
	readonly commands = COMMANDS;
	readonly models = MODELS;
	readonly log: string[] = [];

	private readonly emit: (record: Record0) => void;
	private timers = new Set<NodeJS.Timeout>();
	private running = false;
	private model = MODELS[0];
	private thinkingLevel = "high";
	private sessionId: string = randomUUID();
	private history = new Map<string, { summary: SessionSummary; entries: DemoEntry[]; trashed: boolean }>();
	private sessionName = "架构梳理与下一步";
	private entries: DemoEntry[] = [];
	/** Follow-up prompts queued while the scripted run is active; drained when it settles. */
	private followUps: Array<{ text: string; images?: unknown[] }> = [];
	private turns = 1;
	private toolCalls = 0;
	private totalTokens = 0;
	private cacheReadTokens = 0;
	private lastRun = { tokens: 0, startedAt: 0, ms: 0 };

	constructor(options: { cwd: string; onEvent: (record: Record0) => void }) {
		this.defaultCwd = options.cwd;
		this.cwd = options.cwd;
		this.emit = options.onEvent;
		this.seed();
		for (const [i, title] of ["把 SSE 转发改成增量快照", "D1 里额度表的索引怎么加"].entries()) {
			const id = "demo-" + (i + 2);
			const path = "(" + id + ")";
			const entry = this.userEntry(title);
			entry.parentId = null;
			this.history.set(path, {
				summary: { id, path, title, cwd: this.cwd, turns: 1, messages: 1, named: true, tokens: 0, updatedAt: now() - (i + 1) * 86400000 },
				entries: [entry], trashed: false,
			});
		}
	}

	/** Demo-only: follow the active workspace without rebuilding the scripted transcript. */
	setCwd(cwd: string): void {
		this.cwd = cwd;
	}

	private contextTokens(): number {
		const messages = this.entries.filter((entry) => entry.type === "message").map((entry) => entry.message as Record<string, unknown>);
		const last = [...messages].reverse().find((message) => message.role === "assistant" || message.role === "toolResult");
		const total = Number((last?.usage as Record<string, unknown> | undefined)?.totalTokens ?? 0);
		return total || this.totalTokens;
	}

	private seed(): void {
		const t0 = now() - 1000 * 60 * 42;
		const stamp = (offset: number): string => iso(t0 + offset);
		const entry = (value: Record<string, unknown>, parentId: string | null, offset: number): DemoEntry => ({
			...(value as DemoEntry),
			id: hex(),
			parentId,
			timestamp: stamp(offset),
		});

		const modelChange = entry({ type: "model_change", provider: "deepseek", modelId: "deepseek-v4.1-flash" }, null, 0);
		const thinking = entry({ type: "thinking_level_change", thinkingLevel: "high" }, modelChange.id, 20);
		const system = entry(
			{
				type: "message",
				message: {
					role: "system",
					content: [
						{
							type: "text",
							text: "You are a coding assistant running inside pi, a minimal agent harness. You can read and edit files, run commands, and search the workspace.",
						},
					],
					sections: {
						preamble: "You are a coding assistant running inside pi, a minimal agent harness.",
						tools: "read, bash, edit, write, grep, find",
					},
					timestamp: t0,
				},
			},
			thinking.id,
			40,
		);

		const u1 = entry(
			{
				type: "message",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "帮我看一下当前项目的目录结构，顺便给个继续完善的建议" },
					],
					timestamp: t0 + 3000,
				},
			},
			system.id,
			3000,
		);

		const a1Thinking =
			"用户想确认 web 应用的结构，并要一个后续建议。先把文件树列出来，再从页面、服务端、渲染三个方向给建议。";
		const a1 = entry(
			{
				type: "message",
				message: assistantMessage(
					[
						{ type: "thinking", thinking: a1Thinking },
						{ type: "text", text: "我先看一下当前目录结构，再按页面、服务层、渲染三块给建议。" },
						{ type: "toolCall", id: "call_demo_1", name: "bash", arguments: { command: "find src public -maxdepth 2 -type f | sort" } },
					],
					{ usage: usage(9820, 168, 2048), timestamp: t0 + 6400 },
				),
			},
			u1.id,
			6000,
		);

		const toolOutput = [
			"package.json",
			"README.md",
			"public/index.html",
			"public/styles.css",
			"public/js/app.js",
			"src/demo-agent.ts",
			"src/pi-bridge.ts",
			"src/server.ts",
			"src/sessions.ts",
		].join("\n");

		const r1 = entry(
			{
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "call_demo_1",
					toolName: "bash",
					content: [{ type: "text", text: toolOutput }],
					isError: false,
					timestamp: t0 + 7400,
				},
			},
			a1.id,
			7400,
		);

		const a2 = entry(
			{
				type: "message",
				message: assistantMessage(
					[
						{
							type: "text",
							text: `目录已经很清爽了，现在是标准的「三层」结构：

1. \`src/server.ts\` —— HTTP 服务、SSE、RPC 桥的生命周期都在这一层收口。
2. \`src/pi-bridge.ts\` —— 只负责说 \`pi --mode rpc\` 的 JSONL 协议，不掺业务。
3. \`public/\` —— 前端零构建，靠原生 ES Module 拆分视图。

接下来建议补三块：轨迹视图的泳道时间轴、多标签工具面板（文件 / 终端 / 会话信息）、以及会话切换后的状态对齐。`,
						},
					],
					{ usage: usage(10420, 286, 8192), timestamp: t0 + 9800 },
				),
			},
			r1.id,
			9400,
		);

		const u2 = entry(
			{
				type: "message",
				message: { role: "user", content: [{ type: "text", text: "哈哈" }], timestamp: t0 + 11000 },
			},
			a2.id,
			11000,
		);

		const a3 = entry(
			{
				type: "message",
				message: assistantMessage(
					[
						{
							type: "text",
							text: '哈哈，收到。审批提示现在默认关闭了，我这边会按"需要就直接做、不弹确认"的方式来处理；不过遇到删文件、动全局配置这类不可逆的操作，我还是会先跟你说明清楚再动手。\n\n有什么想让我帮忙的，直接说就行。',
						},
					],
					{ usage: usage(10620, 96, 10368), timestamp: t0 + 12400 },
				),
			},
			u2.id,
			12000,
		);

		this.entries = [modelChange, thinking, system, u1, a1, r1, a2, u2, a3];
		this.totalTokens = 10620 + 96;
		this.cacheReadTokens = 10368;
	}

	private schedule(fn: () => void, delay: number): void {
		const timer = setTimeout(() => {
			this.timers.delete(timer);
			fn();
		}, delay);
		this.timers.add(timer);
	}

	private clearTimers(): void {
		for (const timer of this.timers) clearTimeout(timer);
		this.timers.clear();
	}

	async command<T = Record<string, unknown>>(type: string, payload: Record<string, unknown> = {}): Promise<T> {
		switch (type) {
			case "get_state":
				return {
					model: this.model,
					thinkingLevel: this.thinkingLevel,
					isStreaming: this.running,
					isCompacting: false,
					steeringMode: "one-at-a-time",
					followUpMode: "one-at-a-time",
					sessionId: this.sessionId,
					sessionName: this.sessionName,
					messageCount: this.entries.filter((entry) => entry.type === "message").length,
					pendingMessageCount: 0,
				} as T;
			case "get_available_models":
				return { models: this.models } as T;
			case "get_commands":
				return { commands: this.commands } as T;
			case "get_entries":
				return { entries: this.entries, leafId: this.entries.at(-1)?.id ?? null } as T;
			case "get_session_stats": {
				const messages = this.entries
					.filter((entry) => entry.type === "message")
					.map((entry) => entry.message as Record<string, unknown>);
				const users = messages.filter((message) => message.role === "user").length;
				const assistants = messages.filter((message) => message.role === "assistant").length;
				const tools = messages.filter((message) => message.role === "toolResult").length;
				this.turns = users;
				this.toolCalls = tools;
				return {
					sessionId: this.sessionId,
					userMessages: users,
					assistantMessages: assistants,
					toolCalls: tools,
					toolResults: tools,
					totalMessages: messages.length,
					tokens: {
						input: this.contextTokens(),
						output: 0,
						cacheRead: this.cacheReadTokens,
						cacheWrite: 0,
						total: this.contextTokens(),
					},
					cost: 0,
					contextUsage: {
						tokens: Math.max(1024, this.contextTokens()),
						contextWindow: 131072,
						percent: Math.min(99, Math.round((this.contextTokens() / 131072) * 100)),
					},
				} as T;
			}
			case "set_model": {
				const provider = String(payload.provider ?? "");
				const modelId = String(payload.modelId ?? "");
				const found = this.models.find((model) => model.provider === provider && model.id === modelId);
				if (!found) throw new Error(`Model not found: ${provider}/${modelId}`);
				this.model = found;
				this.entries.push({
					type: "model_change",
					id: hex(),
					parentId: this.entries.at(-1)?.id ?? null,
					timestamp: iso(now()),
					provider,
					modelId,
				});
				return found as T;
			}
			case "set_thinking_level":
				this.thinkingLevel = String(payload.level ?? "medium");
				this.entries.push({
					type: "thinking_level_change",
					id: hex(),
					parentId: this.entries.at(-1)?.id ?? null,
					timestamp: iso(now()),
					thinkingLevel: this.thinkingLevel,
				});
				return {} as T;
			case "set_session_name":
				this.sessionName = String(payload.name ?? "").trim() || this.sessionName;
				return {} as T;
			case "new_session":
				this.saveCurrent();
				this.clearTimers();
				this.running = false;
				this.entries = [];
				this.followUps = [];
				this.sessionId = randomUUID();
				this.sessionName = String(payload.name ?? "").trim();
				this.turns = 0;
				this.toolCalls = 0;
				this.totalTokens = 0;
				this.cacheReadTokens = 0;
				this.emit({ type: "session_info_changed", name: this.sessionName });
				return { cancelled: false } as T;
			case "switch_session": {
				const saved = this.history.get(String(payload.sessionPath));
				if (!saved || saved.trashed) throw new Error("会话不存在");
				this.saveCurrent();
				this.followUps = [];
				this.sessionId = saved.summary.id;
				this.cwd = saved.summary.cwd;
				this.entries = saved.entries;
				this.sessionName = saved.summary.named ? saved.summary.title : "";
				this.turns = saved.summary.turns;
				this.totalTokens = saved.summary.tokens;
				this.cacheReadTokens = 0;
				return { cancelled: false } as T;
			}
			case "clear_queue":
				this.followUps = [];
				this.emit({ type: "queue_update", steering: [], followUp: [] });
				return { steering: [], followUp: [] } as T;
			case "compact": {
				this.emit({ type: "compaction_start", reason: "manual" });
				this.entries.push({
					type: "compaction",
					id: hex(),
					parentId: this.entries.at(-1)?.id ?? null,
					timestamp: iso(now()),
					summary: "演示：较早的对话已折叠为摘要",
				});
				this.schedule(() => this.emit({ type: "compaction_end", reason: "manual", aborted: false }), 700);
				return {} as T;
			}
			case "abort":
				this.clearTimers();
				this.followUps = [];
				this.running = false;
				this.emit({ type: "queue_update", steering: [], followUp: [] });
				this.emit({ type: "agent_settled", aborted: true });
				return {} as T;
			case "export_html":
				return { path: `${this.cwd}/.pi/exports/demo-session.html` } as T;
			case "prompt": {
				const message = String(payload.message ?? "");
				const images = Array.isArray(payload.images) ? payload.images : undefined;
				const behavior = payload.streamingBehavior === "steer" ? "steer" : payload.streamingBehavior === "followUp" ? "followUp" : undefined;
				const result = await this.prompt(message, images, behavior);
				return result as unknown as T;
			}
			case "bash":
				return { output: "", exitCode: 0, cancelled: false, truncated: false } as T;
			default:
				return {} as T;
		}
	}

	private userEntry(text: string, images?: unknown[]): DemoEntry {
		return {
			type: "message",
			id: hex(),
			parentId: this.entries.at(-1)?.id ?? null,
			timestamp: iso(now()),
			message: {
				role: "user",
				content: [
					{ type: "text", text },
					...(images ?? []).map((image) => {
						const value = image as Record<string, unknown>;
						return { type: "image", data: String(value.data ?? ""), mimeType: String(value.mimeType ?? "image/png") };
					}),
				],
				timestamp: now(),
			},
		};
	}

	prompt(text: string, images?: unknown[], behavior?: string): Promise<{ disposition: string }> {
		if (this.running) {
			this.followUps.push({ text, images });
			this.emit({ type: "queue_update", steering: [], followUp: this.followUps.map((item) => item.text) });
			return Promise.resolve({ disposition: "queued" });
		}

		this.entries.push(this.userEntry(text, images));
		this.run(text);
		return Promise.resolve({ disposition: "started" });
	}

	private run(text: string): void {
		this.running = true;
		this.turns += 1;
		this.lastRun = { tokens: 0, startedAt: now(), ms: 0 };
		const runStart = now();
		const userEntry = this.entries.at(-1) as DemoEntry;

		const emit = (record: Record0): void => this.emit(record);
		const reply = this.composeReply(text);
		const toolPlan = reply.tool;

		emit({ type: "agent_start" });
		emit({ type: "turn_start" });
		emit({ type: "message_start", message: userEntry.message });
		emit({ type: "message_end", message: userEntry.message });

		const assistant = assistantMessage([], { stopReason: "pending" });
		emit({ type: "message_start", message: assistant });

		let cursor = 420;
		const thinkingText = reply.thinking;
		emit({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
		for (const chunk of chunks(thinkingText, 18)) {
			cursor += 42;
			this.schedule(
				() => emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: chunk } }),
				cursor,
			);
		}
		this.schedule(() => {
			emit({
				type: "message_update",
				assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: thinkingText },
			});
		}, cursor + 20);

		let textIndex = 1;
		cursor += 60;
		emit({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: textIndex } });
		for (const chunk of chunks(reply.text, 14)) {
			cursor += 34;
			this.schedule(
				() => emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: textIndex, delta: chunk } }),
				cursor,
			);
		}
		this.schedule(() => {
			emit({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: textIndex, content: reply.text } });
			const blocks: unknown[] = [{ type: "thinking", thinking: thinkingText }, { type: "text", text: reply.text }];
			if (toolPlan) {
				blocks.push({ type: "toolCall", id: toolPlan.id, name: "bash", arguments: { command: toolPlan.command } });
			}
			const message = assistantMessage(blocks, { usage: usage(11000 + reply.text.length, 120 + reply.text.length / 2, 9216) });
			emit({ type: "message_end", message });
			const entry: DemoEntry = {
				type: "message",
				id: hex(),
				parentId: userEntry.id,
				timestamp: iso(now()),
				message,
			};
			this.entries.push(entry);
			this.totalTokens += 120 + Math.round(reply.text.length / 2);

			if (!toolPlan) {
				emit({ type: "turn_end", message, toolResults: [] });
				this.finish(runStart);
				return;
			}

			emit({ type: "tool_execution_start", toolCallId: toolPlan.id, toolName: "bash", args: { command: toolPlan.command } });
			this.toolCalls += 1;
			this.schedule(() => {
				const output = toolPlan.output;
				emit({
					type: "tool_execution_update",
					toolCallId: toolPlan.id,
					toolName: "bash",
					args: { command: toolPlan.command },
					partialResult: { content: [{ type: "text", text: output.slice(0, Math.ceil(output.length / 2)) }] },
				});
			}, 420);
			this.schedule(() => {
				emit({
					type: "tool_execution_end",
					toolCallId: toolPlan.id,
					toolName: "bash",
					args: { command: toolPlan.command },
					result: { content: [{ type: "text", text: toolPlan.output }] },
					isError: false,
					durationMs: 520,
				});
				const resultEntry: DemoEntry = {
					type: "message",
					id: hex(),
					parentId: entry.id,
					timestamp: iso(now()),
					message: {
						role: "toolResult",
						toolCallId: toolPlan.id,
						toolName: "bash",
						content: [{ type: "text", text: toolPlan.output }],
						isError: false,
						timestamp: now(),
					},
				};
				this.entries.push(resultEntry);
				emit({ type: "turn_end", message, toolResults: [resultEntry.message] });

				const finalText = reply.afterTool ?? "结果已经贴在上面了，需要我按这个继续往下做吗？";
				const finalMessage = assistantMessage([{ type: "text", text: finalText }], { usage: usage(11200, 64, 9400) });
				emit({ type: "message_start", message: finalMessage });
				let t = 80;
				emit({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
				for (const chunk of chunks(finalText, 18)) {
					t += 30;
					this.schedule(
						() => emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: chunk } }),
						t,
					);
				}
				this.schedule(() => {
					emit({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: finalText } });
					emit({ type: "message_end", message: finalMessage });
					this.entries.push({
						type: "message",
						id: hex(),
						parentId: resultEntry.id,
						timestamp: iso(now()),
						message: finalMessage,
					});
					emit({ type: "turn_end", message: finalMessage, toolResults: [] });
					this.finish(runStart);
				}, t + 40);
			}, 1300);
		}, cursor + 40);
	}

	private finish(runStart: number): void {
		this.lastRun.ms = now() - runStart;
		this.running = false;
		const next = this.followUps.shift();
		this.emit({ type: "queue_update", steering: [], followUp: this.followUps.map((item) => item.text) });
		this.emit({ type: "agent_end", messages: [], willRetry: false });
		this.emit({ type: "agent_settled", aborted: false });
		// Create the history entry only when its turn starts, after the preceding response.
		if (next) void this.prompt(next.text, next.images);
	}

	private composeReply(text: string): { thinking: string; text: string; tool?: { id: string; command: string; output: string }; afterTool?: string } {
		if (/^(hi|hello|你好|哈+|哈喽)/i.test(text.trim())) {
			return {
				thinking: "只是一句招呼，不需要动工具，简短回应，保持轻松。",
				text: "哈哈，收到。我在这儿，随时可以开工——\n\n- 想改代码，直接说文件或现象\n- 想让我先看看现状，说「查一下」就行\n- 需要跑命令，我会先说明会改动什么",
			};
		}
		return {
			thinking:
				"先确认工作区状态，避免基于过期信息作答。跑一条只读命令列出目录，再给出针对性的下一步建议。",
			text: "我先扫一眼当前工作区，确认现在的结构再回答。",
			tool: {
				id: `call_${hex()}`,
				command: "ls -la && echo '---' && git status --short | head -20",
				output: [
					"total 24",
					"drwxr-xr-x  8 frank  staff   256 Dec 14 21:40 .",
					"drwxr-xr-x  5 frank  staff   160 Dec 14 21:12 ..",
					"-rw-r--r--  1 frank  staff  2841 Dec 14 21:39 package.json",
					"drwxr-xr-x  4 frank  staff   128 Dec 14 21:39 public",
					"drwxr-xr-x  6 frank  staff   192 Dec 14 21:40 src",
					"---",
					" M src/server.ts",
					"?? public/js/trace.js",
				].join("\n"),
			},
			afterTool:
				"结构没问题，只有 `src/server.ts` 有未提交改动、多了一个还没接进路由的 `public/js/trace.js`。\n\n我建议下一步先做两件事：\n\n1. 把轨迹视图的渲染从 `app.js` 拆到 `trace.js`，避免单文件继续膨胀。\n2. 在服务端补一个 `/api/session/switch` 的竞态保护，切换时丢弃上一会话的迟到事件。\n\n```bash\nnode src/server.ts --demo\ncurl -s localhost:4321/api/bootstrap | head -c 200\n```\n\n| 文件 | 职责 |\n| --- | --- |\n| `server.ts` | HTTP / SSE / 路由 |\n| `pi-bridge.ts` | RPC JSONL 桥 |\n\n参考 [pi.dev 文档](https://pi.dev/docs/latest) 里的 RPC 章节。\n\n要我直接动手改吗？",
		};
	}

	dispose(): void {
		this.clearTimers();
		this.running = false;
	}

	private saveCurrent(): void {
		const messages = this.entries.filter(entry => entry.type === "message");
		if (!messages.length) return;
		const path = "(" + (this.sessionId.startsWith("demo-") ? this.sessionId : "demo-" + this.sessionId) + ")";
		const first = messages.find(entry => (entry.message as Record0).role === "user");
		const content = (first?.message as Record0 | undefined)?.content;
		const prompt = Array.isArray(content) ? content[0]?.text : content;
		const summary = {
			id: this.sessionId, path, cwd: this.cwd, title: this.sessionName || String(prompt || "新会话").slice(0, 34),
			updatedAt: now(), messages: messages.length, turns: this.turns, tokens: this.totalTokens, named: !!this.sessionName,
		};
		this.history.set(path, { summary, entries: this.entries, trashed: false });
	}

	sessions(trash = false): SessionSummary[] {
		this.saveCurrent();
		return [...this.history.values()].filter(item => item.trashed === trash)
			.map(item => item.summary).sort((a, b) => b.updatedAt - a.updatedAt);
	}

	moveHistory(paths: string[], restore: boolean): string[] {
		for (const path of paths) {
			const item = this.history.get(path);
			if (!item || item.summary.id === this.sessionId) throw new Error("无法更改活动会话");
			item.trashed = !restore;
		}
		return paths;
	}
}

function chunks(text: string, size: number): string[] {
	const out: string[] = [];
	let index = 0;
	while (index < text.length) {
		const step = size + Math.floor(Math.random() * 6);
		out.push(text.slice(index, index + step));
		index += step;
	}
	return out;
}

// Center column: header, tabs, transcript (chat), composer and status bar.
import { api } from "./api.js";
import { ctx } from "./context.js";
import { icon, piMark } from "./icons.js";
import { renderMarkdown } from "./markdown.js";
import { copyWithToast, openModal, openPopover, toast } from "./overlays.js";
import { modelLabel, policyLabel, sessionTitle, store, toolState } from "./store.js";
import { $, copyText, debounce, el, escapeHtml, formatDuration, formatNumber, formatPercent, formatStamp, formatTokens, isNearBottom } from "./util.js";

const expandedThinking = new Set();
const expandedTools = new Set();
let composerRefs = null;
let attachments = [];
let suggestState = { open: false, items: [], index: 0, kind: null, start: 0, end: 0 };
let sending = false;
let lastTranscriptSession = null;

export function initChat() {
	ctx.render.header = renderHeader;
	ctx.render.tabs = renderTabs;
	ctx.render.transcript = renderTranscript;
	ctx.render.composer = renderComposer;
	ctx.render.metrics = renderMetrics;
	buildComposer();
	setupJumpButton();
	renderHeader();
	renderTabs();
	renderTranscript();
	setupTranscriptDelegation();
}

// ------------------------------------------------------------------ header

export function renderHeader() {
	const root = $("#chatHead");
	if (!root) return;
	const title = sessionTitle();
	const queue = (store.queue.steering?.length ?? 0) + (store.queue.followUp?.length ?? 0);
	const tasks = (store.running ? 1 : 0) + queue;
	const policyIcon = store.policy === "full" ? "lock" : store.policy === "readonly" ? "eye" : "list";
	root.replaceChildren(
		el("button", { class: "chat-title", type: "button", title: "重命名会话", "aria-label": "重命名会话 " + title, onclick: () => ctx.actions.renameSession() }, [
			document.createTextNode(title),
			el("span", { class: "title-pencil", html: icon("pencil", 12), style: { marginLeft: "6px", verticalAlign: "-1px", color: "var(--text-4)" } }),
		]),
		el("span", { class: "mode-pill", title: "当前运行策略（可在输入区切换）" }, [
			el("span", { class: "mode-icon", html: icon(policyIcon, 12) }),
			el("span", { text: policyLabel() }),
		]),
		el("div", { class: "head-spacer" }),
		el("div", { class: "head-actions" }, [
			tasks
				? el(
						"button",
						{
							class: `bg-task${store.running ? " running" : ""}`,
							type: "button",
							title: store.running ? "后台任务运行中，点击查看轨迹" : `${queue} 条消息排队中，点击查看轨迹`,
							onclick: () => ctx.actions.setTab("trace"),
						},
						[
							el("span", { class: "bg-task-dot" }),
							el("span", { text: `后台任务 ${tasks}` }),
						],
					)
				: null,
			el("button", { class: "icon-btn", type: "button", title: "更多会话操作", html: icon("dots", 16), onclick: (event) => ctx.actions.openChatMenu(event.currentTarget) }),
		]),
	);
}

export function renderTabs() {
	const root = $("#tabs");
	if (!root) return;
	const traceCount = store.entries.length + (store.live.blocks.length ? 1 : 0);
	const chatTab = el("button", { class: `tab${store.ui.tab === "chat" ? " active" : ""}`, type: "button", onclick: () => ctx.actions.setTab("chat") }, [
		el("span", { text: "对话" }),
	]);
	const traceTab = el("button", { class: `tab${store.ui.tab === "trace" ? " active" : ""}`, type: "button", onclick: () => ctx.actions.setTab("trace") }, [
		el("span", { text: "轨迹" }),
		el("span", { class: "tab-count", text: String(traceCount) }),
	]);
	const focused = [...root.children].indexOf(document.activeElement);
	chatTab.setAttribute("aria-pressed", String(store.ui.tab === "chat"));
	traceTab.setAttribute("aria-pressed", String(store.ui.tab === "trace"));
	root.replaceChildren(chatTab, traceTab);
	if (focused >= 0) root.children[focused]?.focus({ preventScroll: true });
}

export function updateTabsVisibility() {
	$("#viewChat")?.classList.toggle("hidden", store.ui.tab !== "chat");
	$("#viewTrace")?.classList.toggle("hidden", store.ui.tab !== "trace");
	$("#dock")?.classList.toggle("hidden", store.ui.tab !== "chat");
}

// ------------------------------------------------------------------ transcript model

function timestampOf(value) {
	if (typeof value === "number") return value;
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		return Number.isNaN(parsed) ? 0 : parsed;
	}
	return 0;
}

function textOf(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (!block || typeof block !== "object") return "";
			if (block.type === "text") return block.text ?? "";
			if (block.type === "image") return "[图片]";
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

function imagesOf(content) {
	if (!Array.isArray(content)) return [];
	return content.filter((block) => block?.type === "image").map((block) => `data:${block.mimeType ?? "image/png"};base64,${block.data}`);
}

function toolResultText(message) {
	if (!message) return "";
	const content = message.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((block) => (block?.type === "text" ? block.text : block?.type === "image" ? "[图片]" : ""))
			.filter(Boolean)
			.join("\n");
	}
	return "";
}

function findToolBlock(items, toolCallId) {
	for (let index = items.length - 1; index >= 0; index -= 1) {
		const item = items[index];
		if (item.kind !== "assistant") continue;
		const block = item.blocks.find((entry) => entry.type === "toolCall" && entry.id === toolCallId);
		if (block) return block;
	}
	return null;
}

export function buildItems() {
	const items = [];
	let group = null;
	let lastUserAt = 0;

	for (const entry of store.entries) {
		if (!entry || typeof entry !== "object") continue;
		const entryTime = timestampOf(entry.timestamp);
		if (entry.type === "message") {
			const message = entry.message ?? {};
			const role = message.role;
			if (role === "user") {
				group = null;
				lastUserAt = timestampOf(message.timestamp) || entryTime;
				items.push({
					kind: "user",
					id: entry.id,
					text: textOf(message.content),
					images: imagesOf(message.content),
					startAt: lastUserAt,
					raw: message,
				});
			} else if (role === "assistant") {
				const time = timestampOf(message.timestamp) || entryTime;
				// pi stamps the assistant message when streaming starts; the entry timestamp marks when it settled.
				const endTime = Math.max(time, entryTime || 0);
				if (!group) {
					group = {
						kind: "assistant",
						id: entry.id,
						blocks: [],
						startAt: lastUserAt || time,
						endAt: endTime,
						usage: 0,
						steps: 0,
						model: message.model ? `${message.model}` : "",
						provider: message.provider ?? "",
						stopReason: message.stopReason ?? "stop",
						errorMessage: message.errorMessage ?? "",
					};
					items.push(group);
				}
				group.id = entry.id;
				group.blocks.push(...(Array.isArray(message.content) ? message.content : []));
				group.endAt = Math.max(group.endAt, endTime);
				group.usage = Number(message.usage?.totalTokens ?? group.usage ?? 0);
				group.steps = group.blocks.filter((block) => block.type === "toolCall").length;
				if (message.stopReason && message.stopReason !== "toolUse") group.stopReason = message.stopReason;
				if (message.errorMessage) group.errorMessage = message.errorMessage;
			} else if (role === "toolResult") {
				const block = findToolBlock(items, message.toolCallId);
				if (block) {
					block.result = { text: toolResultText(message), isError: Boolean(message.isError), timestamp: timestampOf(message.timestamp) };
					block.args = block.arguments;
				} else {
					items.push({
						kind: "orphanTool",
						id: entry.id,
						name: message.toolName ?? "tool",
						text: toolResultText(message),
						isError: Boolean(message.isError),
					});
				}
				if (group) group.endAt = Math.max(group.endAt, timestampOf(message.timestamp) || entryTime);
			}
			continue;
		}

		if (entry.type === "compaction") {
			items.push({ kind: "note", id: entry.id, text: "上下文已压缩" });
			group = null;
			continue;
		}
		if (entry.type === "branch_summary") {
			items.push({ kind: "note", id: entry.id, text: "分支摘要已生成" });
			continue;
		}
		if (entry.type === "custom" || entry.type === "label") {
			items.push({ kind: "note", id: entry.id, text: String(entry.label ?? entry.type) });
		}
	}

	const live = liveItem();
	if (live) items.push(live);
	return items;
}

function liveItem() {
	if (!store.live.blocks.length && !(store.running && store.live.startedAt)) return null;
	return {
		kind: "assistant",
		id: "live",
		live: true,
		blocks: store.live.blocks.filter(Boolean),
		startAt: store.live.startedAt || Date.now(),
		endAt: Date.now(),
		usage: 0,
		steps: store.live.blocks.filter((block) => block?.type === "toolCall").length,
		model: store.state.model?.id ?? "",
		stopReason: "pending",
		errorMessage: "",
	};
}

// ------------------------------------------------------------------ transcript render

const WINDOW_SIZE = 100;
let windowStart = 0;
let messageCount = 0;
let rendered = new Map();

export function revealMessage(id) {
	const index = buildItems().findIndex(item => String(item.id) === String(id));
	if (index >= 0) renderTranscript(Math.max(0, index - WINDOW_SIZE / 2));
}

export function renderTranscript(requested) {
	const root = $("#transcript");
	if (!root) return;
	// First paint and session switches must land at the latest message even when the
	// transcript is taller than the viewport (scrollTop still starts at 0).
	const sessionKey = `${store.state.sessionId ?? ""}@${store.workspace.cwd ?? ""}`;
	const freshSession = sessionKey !== lastTranscriptSession;
	lastTranscriptSession = sessionKey;
	const shifting = Number.isInteger(requested);
	const nearBottom = !shifting && (freshSession || (windowStart + WINDOW_SIZE >= messageCount && isNearBottom(root)));
	if (freshSession) {
		rendered.clear();
		root.replaceChildren();
	}
	const previousTop = root.scrollTop;
	const items = buildItems();

	messageCount = items.length;
	if (!items.length) {
		rendered.clear();
		root.replaceChildren(renderEmpty());
		updateTabsVisibility();
		updateJumpButton();
		return;
	}

const limit = Math.max(0, items.length - WINDOW_SIZE);
	const start = Math.min(limit, Math.max(0, shifting ? requested : nearBottom ? limit : windowStart));
	const anchor = rendered.get(Math.max(start, windowStart))?.node;
	const offset = anchor?.getBoundingClientRect().top;
	windowStart = start;
	const thread = root.querySelector(".thread") ?? el("div", { class: "thread" });
	const next = new Map();
	for (let i = start; i < Math.min(items.length, start + WINDOW_SIZE); i++) {
		const item = items[i];
		const key = JSON.stringify([item, item.blocks?.filter(block => block.type === "toolCall").map(block => toolState(block.id))]);
		const cached = rendered.get(i);
		let node = !item.live && cached?.key === key ? cached.node : null;
		if (!node) {
			if (item.kind === "user") node = renderUser(item);
			else if (item.kind === "assistant") node = renderAssistant(item);
			else if (item.kind === "note") node = el("div", { class: "notice-card", text: item.text });
			else node = renderOrphanTool(item);
		}
		next.set(i, { key, node });
	}
	for (const [index, entry] of rendered) if (next.get(index)?.node !== entry.node) entry.node.remove();
	rendered = next;
	let cursor = thread.firstChild;
	for (const { node } of next.values()) {
		if (node !== cursor) thread.insertBefore(node, cursor);
		cursor = node.nextSibling;
	}
	if (!thread.isConnected) root.replaceChildren(thread);
	updateTabsVisibility();
	// Keep readers in place when a snapshot re-renders the thread; only follow new output when already at the bottom.
	if (nearBottom) {
		root.scrollTop = root.scrollHeight;
		// The dock and fonts settle after the first paint; follow again once layout is final.
		requestAnimationFrame(() => {
			if (!thread.isConnected || windowStart + WINDOW_SIZE < messageCount) return;
			root.scrollTop = root.scrollHeight;
			updateJumpButton();
		});
	} else if (shifting && anchor?.isConnected) {
		root.scrollTop += anchor.getBoundingClientRect().top - offset;
	} else root.scrollTop = previousTop;
	updateJumpButton();
}

/** Floating "back to latest" button, shown when the transcript is scrolled away from the bottom. */
function setupJumpButton() {
	const view = $("#viewChat");
	const transcript = $("#transcript");
	if (!view || !transcript) return;
	const button = el("button", { class: "jump-latest hidden", type: "button", title: "回到底部", "aria-label": "回到底部", html: icon("arrow-down", 15) });
	button.addEventListener("click", () => {
		if (windowStart + WINDOW_SIZE < messageCount) renderTranscript(messageCount);
		const behavior = matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth";
		transcript.scrollTo({ top: transcript.scrollHeight, behavior });
	});
	view.append(button);
	transcript.addEventListener("scroll", () => {
		if (transcript.clientHeight && transcript.scrollHeight > transcript.clientHeight) {
			if (transcript.scrollTop < 80 && windowStart > 0) renderTranscript(windowStart - WINDOW_SIZE / 2);
			else if (isNearBottom(transcript, 80) && windowStart + WINDOW_SIZE < messageCount) renderTranscript(windowStart + WINDOW_SIZE / 2);
		}
		updateJumpButton();
	}, { passive: true });
	window.addEventListener("resize", updateJumpButton);
}

function updateJumpButton() {
	const transcript = $("#transcript");
	const button = $(".jump-latest");
	if (!transcript || !button) return;
	button.classList.toggle("hidden", windowStart + WINDOW_SIZE >= messageCount && isNearBottom(transcript, 96));
}

function renderEmpty() {
	if (store.ready && !store.workspace.cwd) {
		const spaces = store.workspaces.filter(ws => ws.exists);
		return el("div", { class: "empty-state workspace-picker" }, [
			el("div", { class: "empty-mark", html: piMark(44) }),
			el("h2", { text: spaces.length ? "选择工作区" : "添加第一个工作区" }),
			el("p", { text: "选择本机项目文件夹，发送第一条消息后会话会出现在侧栏。" }),
			...spaces.map(ws => el("button", {
				class: "workspace-choice", type: "button", title: ws.cwd,
				onclick: () => ctx.actions.newSessionInWorkspace(ws.cwd),
			}, [
				el("strong", { text: ws.name + (ws.isDefault ? " · 默认" : "") + (ws.cwd === store.lastWorkspace ? " · 上次使用" : "") }),
				el("small", { text: ws.cwd }),
			])),
			el("button", { class: "btn primary", type: "button", text: "添加工作区", onclick: () => ctx.actions.addFolder() }),
		]);
	}
	const suggestions = [
		["layers", "了解项目", "梳理目录、入口和数据流", "请梳理当前项目的目录结构、运行入口和主要数据流，标出关键文件。"],
		["search", "排查问题", "定位原因并给出修复建议", "请帮我定位下面的问题，说明原因并给出修复建议。\n"],
		["code", "补充测试", "覆盖常见场景和边界条件", "请参考项目现有的测试风格，为以下模块补充单元测试，覆盖常见场景和边界条件。\n"],
	];
	return el("div", { class: "empty-state" }, [
		el("div", { class: "empty-mark", html: piMark(44) }),
		el("h2", { text: "想从哪里开始？" }),
		el("p", { text: "输入任务，或选择一个起点再编辑。" }),
		el("div", { class: "suggestions" }, suggestions.map(([glyph, label, hint, prompt]) =>
			el("button", { class: "suggestion", type: "button", onclick: () => ctx.actions.insertText(prompt) }, [
				el("span", { html: icon(glyph, 18) }),
				el("strong", { text: label }),
				el("small", { text: hint }),
			]),
		)),
	]);
}

function renderUser(item) {
	const bubble = el("div", { class: "user-bubble", "data-entry-id": item.id }, [
		el("div", { text: item.text || "（空消息）" }),
	]);
	if (item.images.length) {
		bubble.append(
			el(
				"div",
				{ class: "user-images" },
				item.images.map((src) => el("img", { src, alt: "附图" })),
			),
		);
	}
	return el("div", { class: "msg-user" }, [
		el("div", { class: "user-actions" }, [
			actionButton("copy", "复制", () => copyText(item.text).then((ok) => toast(ok ? "已复制" : "复制失败", ok ? "success" : "error"))),
			actionButton("corner-down-left", "放到输入框", () => ctx.actions.insertText(item.text)),
		]),
		bubble,
	]);
}

function actionButton(iconName, title, onClick) {
	const button = el("button", { class: "icon-btn", type: "button", title, html: icon(iconName, 14) });
	button.addEventListener("click", (event) => {
		event.stopPropagation();
		onClick();
	});
	return button;
}

function assistantStatus(item) {
	if (item.live) return { key: "running", label: "正在处理" };
	if (item.stopReason === "aborted") return { key: "done", label: "已停止" };
	if (item.stopReason === "error" || item.errorMessage) return { key: "error", label: "生成出错" };
	return { key: "done", label: "已完成" };
}

function renderAssistant(item) {
	const node = el("div", { class: "msg-assistant", "data-entry-id": item.id, "data-live": item.live ? "1" : undefined });
	const status = assistantStatus(item);
	const meta = el("div", { class: `assistant-meta ${status.key}` });
	node.append(meta, el("div", { class: "assistant-body", html: renderAssistantBody(item) }));
	if (status.key === "error" && item.errorMessage) {
		const raw = String(item.errorMessage);
		let text = raw;
		const match = raw.match(/^(\d{3}):\s*(\{.*\})$/s);
		if (match) {
			try {
				const payload = JSON.parse(match[2]);
				const reason = payload.error?.message ?? payload.message;
				if (typeof reason === "string") text = `HTTP ${match[1]} · ${reason}`;
			} catch {
				// Plain-text provider errors can also contain braces.
			}
		}
		node.append(el("div", { class: "notice-card error", role: "alert", text }));
	}
	node.append(renderAssistantActions(item));
	meta.innerHTML = metaHtml(item);
	return node;
}

function metaHtml(item) {
	const status = assistantStatus(item);
	const duration = Math.max(0, (item.endAt || Date.now()) - (item.startAt || Date.now()));
	const iconName = status.key === "running" ? "" : status.key === "error" ? "alert" : "check-circle";
	return `${status.key === "running" ? '<span class="status-icon"><span class="spinner"></span></span>' : `<span class="status-icon">${icon(iconName, 13)}</span>`}
		<button class="meta-text" type="button" data-act="toggle-meta" data-id="${escapeHtml(String(item.id ?? ""))}">
			<span>${status.label}${status.key === "running" ? "" : `，用时 ${formatDuration(duration)}`}</span>
			${icon("chevron-down", 11)}
		</button>`;
}

function estimateTokens(item) {
	const chars = item.blocks.reduce((total, block) => {
		if (block.type === "text") return total + (block.text?.length ?? 0);
		if (block.type === "thinking") return total + (block.thinking?.length ?? 0);
		return total;
	}, 0);
	return Math.round(chars / 2.2);
}

function renderAssistantActions(item) {
	const text = item.blocks
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n\n")
		.trim();
	const row = el("div", { class: "assistant-actions" }, [
		actionButton("copy", "复制回答", () => (text ? copyWithToast(text, "已复制回答") : toast("这条消息没有文本", "info"))),
		actionButton("corner-down-left", "引用到输入框", () => text && ctx.actions.insertText(text)),
		actionButton("chart", "在轨迹中查看", () => ctx.actions.revealInTrace(item.id)),
		actionButton("code", "查看原始消息", () => ctx.actions.openRawMessage(item)),
		el("div", { class: "usage" }, [
			item.live ? el("span", { text: "流式输出中" }) : null,
			el("span", { text: `用量 ${formatNumber(item.usage || estimateTokens(item))} tok` }),
			el("span", { class: "sep", text: "·" }),
			el("span", { text: formatStamp(item.startAt || Date.now()) }),
		]),
	]);
	return row;
}

function renderAssistantBody(item) {
	return item.blocks.map((block) => renderBlock(block, item)).join("");
}

function renderBlock(block, item) {
	if (!block || typeof block !== "object") return "";
	if (block.type === "thinking") {
		if (!block.thinking?.trim()) return "";
		const key = `${item.id}:${hash(block.thinking)}`;
		const open = expandedThinking.has(key);
		return `<div class="thinking${item.live ? " running" : ""}">
			<button class="thinking-toggle" type="button" data-act="toggle-thinking" data-key="${key}">
				${icon("cpu", 12)}<span>${item.live ? "思考中" : "思考过程"}</span>${icon(open ? "chevron-up" : "chevron-down", 11)}
			</button>
			<div class="thinking-body"${open ? "" : ' style="display:none"'}>${escapeHtml(block.thinking)}</div>
		</div>`;
	}
	if (block.type === "text") {
		if (!block.text?.trim()) return "";
		return `<div class="md-block">${renderMarkdown(block.text)}${item.live ? '<span class="streaming-caret"></span>' : ""}</div>`;
	}
	if (block.type === "toolCall") {
		return renderToolCard(block, item);
	}
	return "";
}

function summarizeArgs(args) {
	if (!args || typeof args !== "object") return "";
	const keys = ["command", "path", "file", "pattern", "query", "url", "name", "description"];
	for (const key of keys) {
		if (typeof args[key] === "string" && args[key].trim()) return args[key].trim().replace(/\s+/g, " ");
	}
	const first = Object.values(args).find((value) => typeof value === "string");
	return first ? String(first).replace(/\s+/g, " ") : "";
}

function toolIcon(name) {
	if (name === "bash" || name === "terminal") return "terminal";
	if (name === "edit" || name === "write") return "pencil";
	if (name === "read") return "eye";
	if (name === "grep" || name === "find" || name === "search") return "search";
	if (name === "todo" || name === "task") return "list";
	if (name === "web" || name === "fetch") return "globe";
	return "wrench";
}

function renderToolCard(block, item) {
	const live = toolState(block.id);
	const result = block.result;
	const running = live?.status === "running" && !result;
	const isError = Boolean(live?.isError) || Boolean(result?.isError);
	const output = live?.output ?? result?.text ?? "";
	const duration = live?.durationMs;
	const expanded = expandedTools.has(block.id) || running || isError;
	const args = block.arguments ?? live?.args ?? {};
	const label = running ? "运行中" : isError ? "失败" : duration ? formatDuration(duration, "tool") : "完成";
	const stateClass = running ? "running" : isError ? "error" : "";
	const outputText = output.length > 12000 ? `${output.slice(0, 12000)}\n… 输出已截断（共 ${output.length} 字符）` : output;

	return `<div class="tool-card" data-tool="${escapeHtml(block.name ?? "tool")}" data-tool-id="${escapeHtml(block.id ?? "")}">
		<div class="tool-head" data-act="toggle-tool" data-tool-id="${escapeHtml(block.id ?? "")}">
			<span class="tool-tile">${icon(toolIcon(block.name), 14)}</span>
			<span class="tool-name">${escapeHtml(block.name ?? "tool")}</span>
			<span class="tool-arg">${escapeHtml(summarizeArgs(args))}</span>
			<span class="tool-state ${stateClass}">${running ? '<span class="spinner"></span>' : ""}${label}</span>
			${icon(expanded ? "chevron-up" : "chevron-down", 12)}
		</div>
		<div class="tool-body"${expanded ? "" : ' style="display:none"'}>
			<div class="tool-section"><div class="tool-label">参数</div><pre>${escapeHtml(JSON.stringify(args, null, 2))}</pre></div>
			${outputText ? `<div class="tool-section"><div class="tool-label">输出</div><pre>${escapeHtml(outputText)}</pre></div>` : ""}
			${running ? '<div class="tool-more"><span class="spinner"></span><span>等待工具返回…</span></div>' : ""}
		</div>
	</div>`;
}

function renderOrphanTool(item) {
	return `<div class="tool-card" data-tool="${escapeHtml(item.name)}">
		<div class="tool-head"><span class="tool-tile">${icon(toolIcon(item.name), 14)}</span><span class="tool-name">${escapeHtml(item.name)}</span><span class="tool-arg">工具结果</span><span class="tool-state${item.isError ? " error" : ""}">${item.isError ? "失败" : "完成"}</span></div>
		<div class="tool-body"><div class="tool-section"><pre>${escapeHtml(item.text.slice(0, 8000))}</pre></div></div>
	</div>`;
}

function hash(text) {
	let value = 0;
	for (let index = 0; index < text.length; index += 1) {
		value = (value * 31 + text.charCodeAt(index)) | 0;
	}
	return Math.abs(value).toString(36).slice(0, 6);
}

// ------------------------------------------------------------------ live patch

const renderLiveSoon = debounce(() => renderLive(), 60);

export function scheduleLiveRender() {
	renderLiveSoon();
}

export function renderLive() {
	const root = $("#transcript");
	if (!root) return;
	// Tool execution can continue after the assistant message has ended.
	const node = root.querySelector('[data-live="1"]');
	if (!node) {
		if (windowStart + WINDOW_SIZE < messageCount) return;
		renderTranscript();
		return;
	}
	const nearBottom = isNearBottom(root, 140);
	const live = liveItem();
	if (!live) return;
	const meta = node.querySelector(".assistant-meta");
	const body = node.querySelector(".assistant-body");
	if (meta) meta.innerHTML = metaHtml(live);
	if (body) body.innerHTML = renderAssistantBody(live);
	if (nearBottom) root.scrollTop = root.scrollHeight;
	updateJumpButton();
}

// ------------------------------------------------------------------ delegation

function setupTranscriptDelegation() {
	const root = $("#transcript");
	root.addEventListener("click", async (event) => {
		const target = event.target instanceof Element ? event.target.closest("[data-act]") : null;
		if (!target) {
			const copyButton = event.target instanceof Element ? event.target.closest("[data-copy-code]") : null;
			if (copyButton) {
				const code = copyButton.closest(".code-block")?.querySelector("code")?.textContent ?? "";
				const ok = await copyText(code);
				copyButton.textContent = ok ? "已复制" : "失败";
				setTimeout(() => (copyButton.textContent = "复制"), 1200);
			}
			return;
		}
		const act = target.dataset.act;
		if (act === "toggle-thinking") {
			const key = target.dataset.key;
			if (!key) return;
			if (expandedThinking.has(key)) expandedThinking.delete(key);
			else expandedThinking.add(key);
			const body = target.parentElement?.querySelector(".thinking-body");
			if (body) {
				const open = expandedThinking.has(key);
				body.style.display = open ? "" : "none";
				const chevron = target.querySelector("svg:last-child");
				if (chevron) chevron.outerHTML = icon(open ? "chevron-up" : "chevron-down", 11);
			}
		} else if (act === "toggle-tool") {
			const id = target.dataset.toolId;
			if (!id) return;
			if (expandedTools.has(id)) expandedTools.delete(id);
			else expandedTools.add(id);
			const body = target.parentElement?.querySelector(".tool-body");
			if (body) body.style.display = expandedTools.has(id) ? "" : "none";
		} else if (act === "toggle-meta") {
			const id = target.dataset.id;
			const node = target.closest(".msg-assistant");
			if (!node) return;
			const existing = node.querySelector(".meta-details");
			if (existing) {
				existing.remove();
				return;
			}
			const item = buildItems().find((entry) => entry.id === id);
			if (!item) return;
			const duration = Math.max(0, (item.endAt || Date.now()) - (item.startAt || Date.now()));
			const details = el("div", { class: "meta-details" }, [
				el("span", {}, [el("b", { text: "耗时 " }), document.createTextNode(formatDuration(duration))]),
				el("span", { class: "sep", text: "·" }),
				el("span", {}, [el("b", { text: "步骤 " }), document.createTextNode(String(item.steps || 0))]),
				el("span", { class: "sep", text: "·" }),
				el("span", {}, [el("b", { text: "用量 " }), document.createTextNode(formatTokens(item.usage || estimateTokens(item)))]),
				item.model ? el("span", { class: "sep", text: "·" }) : null,
				item.model ? el("span", {}, [el("b", { text: "模型 " }), document.createTextNode(item.model)]) : null,
			]);
			node.querySelector(".assistant-body")?.before(details);
		}
	});
}

// ------------------------------------------------------------------ composer

function buildComposer() {
	const dock = $("#dock");
	if (!dock) return;
	const textarea = el("textarea", {
		id: "composerInput",
		class: "composer-input",
		rows: "1",
		"aria-label": "消息内容",
		placeholder: "描述任务，/ 调用指令，@ 引用文件",
		spellcheck: "false",
	});

	const sendButton = el("button", { class: "send-btn", type: "button", title: "发送 (Enter)", html: icon("arrow-up", 16) });
	const stopButton = el("button", { class: "send-btn stop hidden", type: "button", title: "停止 (Esc)", html: icon("stop", 14) });
	sendButton.addEventListener("click", () => void send());
	stopButton.addEventListener("click", () => void abort());

	const modelButton = el("button", { class: "model-btn", type: "button" }, []);
	modelButton.addEventListener("click", () => ctx.actions.openModelMenu(modelButton));

	const policyButton = el("button", { class: "policy-btn", type: "button" }, []);
	policyButton.addEventListener("click", () => ctx.actions.openPolicyMenu(policyButton));

	const plusButton = el("button", { class: "circle-btn", type: "button", title: "更多操作", html: icon("plus", 17) });
	plusButton.addEventListener("click", () => ctx.actions.openPlusMenu(plusButton));

	const attachInput = el("input", { type: "file", accept: "image/*", class: "hidden", multiple: true });
	attachInput.addEventListener("change", () => {
		for (const file of attachInput.files ?? []) void addAttachment(file);
		attachInput.value = "";
	});

	const attachmentRow = el("div", { class: "attachment-row hidden" });
	const queueBar = el("div", { class: "queue-bar hidden" });

	const composer = el("div", { class: "composer" }, [
		el("div", { class: "composer-top" }, [attachmentRow, textarea]),
		el("div", { class: "composer-bar" }, [
			el("div", { class: "composer-left" }, [
				plusButton,
				policyButton,
				el("div", { class: "hidden" }, [attachInput]),
			]),
			el("div", { class: "composer-right" }, [modelButton, sendButton, stopButton]),
		]),
	]);

	// Related metrics share one trigger; "·" separates values inside a group.
	const statusDot = () => el("span", { class: "status-dot", text: "·" });
	const statusButton = (iconName, title, open, parts) =>
		el(
			"button",
			{
				class: "group status-trigger",
				type: "button",
				title,
				onclick: (event) => open(event.currentTarget),
			},
			[iconName ? el("span", { class: "stat-icon", html: icon(iconName, 12) }) : null, ...parts],
		);
	const statusbar = el("div", { class: "statusbar" }, [
		statusButton("list", "点击查看会话统计", (anchor) => showSessionStatsPopover(anchor), [
			el("span", { id: "statTurns", text: "0 轮 0 步" }),
			statusDot(),
			el("span", { id: "statRate", text: "0 tok/s" }),
		]),
		statusButton("cpu", "点击查看 Token 用量", (anchor) => showTokenUsagePopover(anchor), [
			el("span", { id: "statTokens", text: "0 tok" }),
			statusDot(),
			el("span", { id: "statCache", text: "缓存命中 0%" }),
		]),
		statusButton(null, "点击查看上下文用量", (anchor) => showContextUsagePopover(anchor), [
			el("span", { class: "context-meter" }, [el("i", { id: "contextBar", style: { width: "0%" } })]),
			el("span", { id: "statContext", text: "0%" }),
		]),
	]);

	const wrap = el("div", { class: "composer-wrap" }, [queueBar, composer]);
	dock.replaceChildren(wrap, statusbar);

	composerRefs = { textarea, sendButton, stopButton, modelButton, policyButton, queueBar, attachmentRow, attachInput, composer, statusbar };

	textarea.addEventListener("input", () => {
		autosize();
		syncSendState();
		updateSuggestions();
	});
	textarea.addEventListener("keydown", onComposerKeydown);
	textarea.addEventListener("blur", closeSuggest);
	textarea.addEventListener("click", updateSuggestions);
	textarea.addEventListener("paste", (event) => {
		const items = Array.from(event.clipboardData?.items ?? []);
		for (const item of items) {
			if (item.kind === "file" && item.type.startsWith("image/")) {
				const file = item.getAsFile();
				if (file) {
					event.preventDefault();
					void addAttachment(file);
				}
			}
		}
	});
	composer.addEventListener("dragover", (event) => {
		event.preventDefault();
		composer.classList.add("drag");
	});
	composer.addEventListener("dragleave", () => composer.classList.remove("drag"));
	composer.addEventListener("drop", (event) => {
		event.preventDefault();
		composer.classList.remove("drag");
		for (const file of Array.from(event.dataTransfer?.files ?? [])) {
			if (file.type.startsWith("image/")) void addAttachment(file);
		}
	});

	renderComposer();
	renderMetrics();
}

function autosize() {
	if (!composerRefs) return;
	const { textarea } = composerRefs;
	textarea.style.height = "auto";
	textarea.style.height = `${Math.min(textarea.scrollHeight, 220)}px`;
}

/** Send is only meaningful with text or an attachment; keep the button state in sync with the draft. */
function syncSendState() {
	if (!composerRefs) return;
	const { textarea, sendButton, stopButton } = composerRefs;
	const ready = textarea.value.trim().length > 0 || attachments.length > 0;
	sendButton.disabled = !ready || sending || Boolean(store.recovery);
	sendButton.classList.toggle("hidden", sending || (store.running && !ready));
	stopButton.classList.toggle("hidden", !store.running && !sending);
	sendButton.title = store.running ? "排队发送 (Enter)" : ready ? "发送 (Enter)" : "输入内容后发送";
	sendButton.setAttribute("aria-label", store.running ? "排队发送" : "发送");
	if (sendButton.classList.contains("queued") !== Boolean(store.running)) {
		sendButton.classList.toggle("queued", store.running);
		sendButton.innerHTML = icon(store.running ? "clock" : "arrow-up", 16);
	}
}

export function renderComposer() {
	if (!composerRefs) return;
	const model = store.state.model;
	const level = store.state.thinkingLevel;
	const { modelButton, policyButton, queueBar } = composerRefs;

	policyButton.replaceChildren(
		el("span", { html: icon(store.policy === "full" ? "lock" : store.policy === "readonly" ? "eye" : "list", 13) }),
		el("span", { text: policyLabel() }),
		el("span", { html: icon("chevron-down", 11) }),
	);

	modelButton.title = [modelLabel(model), level && levelLabel(level)].filter(Boolean).join(" · ");
	modelButton.replaceChildren(
		el("span", { class: "name", text: modelLabel(model) }),
		...(level ? [el("span", { class: "level", text: levelLabel(level) })] : []),
		el("span", { html: icon("chevron-down", 11) }),
	);

	const queue = (store.queue.steering?.length ?? 0) + (store.queue.followUp?.length ?? 0);
	queueBar.classList.toggle("hidden", queue === 0);
	if (queue) {
		queueBar.replaceChildren(
			el("span", { class: "spinner" }),
			el("span", { text: `已排队 ${queue} 条消息，当前回合结束后发送` }),
			el("button", {
				class: "link-btn",
				type: "button",
				text: "清空队列",
				onclick: () => ctx.actions.clearQueue(),
			}),
		);
	}
	syncSendState();
}

function levelLabel(level) {
	const labels = { off: "关闭思考", minimal: "极简", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最大" };
	return labels[level] ?? level;
}

export function renderMetrics() {
	const turns = store.metrics?.turns ?? 0;
	const steps = store.metrics?.steps ?? 0;
	const rate = store.metrics?.tokPerSec ?? 0;
	const tokens = Number(store.stats?.tokens?.total ?? 0);
	const cacheRead = Number(store.stats?.tokens?.cacheRead ?? 0);
	const input = Number(store.stats?.tokens?.input ?? 0);
	const contextPercent = Number(store.stats?.contextUsage?.percent ?? store.metrics?.contextPercent ?? 0);
	const cachePercent = input + cacheRead > 0 ? Math.round((cacheRead / (input + cacheRead)) * 100) : 0;

	const set = (id, text) => {
		const node = document.getElementById(id);
		if (node) node.textContent = text;
	};
	set("statTurns", `${turns} 轮 ${steps} 步`);
	set("statRate", `${rate} tok/s`);
	set("statTokens", `${formatNumber(tokens)} tok`);
	set("statCache", `缓存命中 ${cachePercent}%`);
	set("statContext", formatPercent(contextPercent));
	const bar = document.getElementById("contextBar");
	if (bar) bar.style.width = `${Math.min(100, Math.max(0, contextPercent))}%`;
}

// ------------------------------------------------------------------ statusbar popovers

function popoverHeader(iconName, title, value) {
	return el("div", { class: "popover-head" }, [
		el("span", { class: "popover-head-icon", html: icon(iconName, 15) }),
		el("span", { class: "popover-title", text: title }),
		el("span", { class: "popover-spacer" }),
		value ? el("span", { class: "popover-total", text: value }) : null,
	]);
}

function popoverRow(label, value, title = "") {
	return el("div", { class: "popover-row", title }, [
		el("span", { class: "popover-label", text: label }),
		el("span", { class: "popover-value", text: value }),
	]);
}

function formatSpan(ms) {
	const value = Math.max(0, Number(ms) || 0);
	return value > 0 ? formatDuration(value) : "0 秒";
}

function formatCount(value) {
	return Math.round(Number(value) || 0).toLocaleString("en-US");
}

function sessionTimingStats() {
	let modelMs = 0;
	let toolMs = 0;
	for (const entry of store.entries ?? []) {
		if (entry?.type !== "message") continue;
		const message = entry.message ?? {};
		const duration = Number(message.durationMs);
		if (!Number.isFinite(duration) || duration <= 0) continue;
		if (message.role === "assistant") modelMs += duration;
		else if (message.role === "toolResult") toolMs += duration;
	}
	const output = Number(store.stats?.tokens?.output ?? 0);
	const tps = modelMs > 0 ? Math.round(output / (modelMs / 1000)) : Math.round(Number(store.metrics?.tokPerSec ?? 0));
	return { modelMs, toolMs, tps };
}

function showSessionStatsPopover(anchor) {
	const turns = store.metrics?.turns ?? Number(store.stats?.userMessages ?? 0);
	const steps = store.metrics?.steps ?? Number(store.stats?.toolCalls ?? 0);
	const timing = sessionTimingStats();
	openPopover(
		anchor,
		el("div", { class: "popover-stack" }, [
			popoverHeader("circle-dot", "会话统计", `${turns} 轮 ${steps} 步`),
			el("div", { class: "popover-rows" }, [
				popoverRow("模型用时", formatSpan(timing.modelMs)),
				popoverRow("工具调用用时", formatSpan(timing.toolMs)),
				popoverRow("首 token 平均 (TTFT)", "—", "pi RPC 未提供该指标"),
				popoverRow("输出速度 (TPS)", `${timing.tps} tok/s`),
			]),
		]),
		{ align: "center", width: 330 },
	);
}

function showTokenUsagePopover(anchor) {
	const tokens = store.stats?.tokens ?? {};
	const total = Number(tokens.total ?? 0);
	const input = Number(tokens.input ?? 0);
	const output = Number(tokens.output ?? 0);
	const cacheRead = Number(tokens.cacheRead ?? 0);
	const cacheWrite = Number(tokens.cacheWrite ?? 0);
	const base = input + cacheRead;
	const cachePercent = base > 0 ? Math.round((cacheRead / base) * 100) : 0;
	const rows = [
		popoverRow("缓存命中", `${cachePercent}%`),
		popoverRow("未缓存输入", `${formatCount(input)} tok`),
		popoverRow("缓存读取", `${formatCount(cacheRead)} tok`),
		popoverRow("输出", `${formatCount(output)} tok`),
	];
	if (cacheWrite > 0) rows.push(popoverRow("缓存写入", `${formatCount(cacheWrite)} tok`));
	openPopover(
		anchor,
		el("div", { class: "popover-stack" }, [
			popoverHeader("cpu", "Token 用量", `${formatCount(total)} tok`),
			el("div", { class: "popover-rows" }, rows),
		]),
		{ align: "center", width: 340 },
	);
}

function showContextUsagePopover(anchor) {
	const context = store.stats?.contextUsage ?? {};
	const used = Number(context.tokens ?? 0);
	const windowSize = Number(context.contextWindow ?? 0);
	const percent = Number(context.percent ?? store.metrics?.contextPercent ?? 0);
	const remaining = Math.max(0, windowSize - used);
	const compact = (value) => formatNumber(value).replace(/\.0([KMB])$/, "$1");
	const headerValue = windowSize > 0 ? `~${compact(used)} / ${compact(windowSize)}` : `~${compact(used)}`;
	const legendRow = (color, label, value) =>
		el("div", { class: "popover-legend-row" }, [
			el("i", { class: "popover-swatch", style: { background: color } }),
			el("span", { class: "popover-label", text: label }),
			el("span", { class: "popover-value", text: value }),
		]);
	openPopover(
		anchor,
		el("div", { class: "popover-stack" }, [
			popoverHeader("circle-dot", `上下文已用 ${formatPercent(percent)}`, headerValue),
			el("span", { class: "popover-bar" }, [el("i", { style: { width: `${Math.min(100, Math.max(0, percent))}%` } })]),
			el("div", { class: "popover-rows" }, [
				legendRow("var(--accent)", "已使用上下文", `${formatCount(used)} tok`),
				legendRow("var(--green)", "剩余可用", `${formatCount(remaining)} tok`),
				legendRow("var(--text-4)", "上下文窗口", windowSize > 0 ? `${formatCount(windowSize)} tok` : "—"),
			]),
		]),
		{ align: "right", width: 340 },
	);
}

function onComposerKeydown(event) {
	if (event.isComposing || event.keyCode === 229) return;
	if (event.key === "Enter" && event.repeat) {
		event.preventDefault();
		return;
	}
	if (event.key === "Escape" && suggestPending) {
		event.preventDefault();
		closeSuggest();
		return;
	}
	if (suggestState.open && handleSuggestKey(event)) return;
	if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) closeSuggest();
	if (event.key === "Enter" && !event.shiftKey) {
		event.preventDefault();
		void send();
		return;
	}
	if (event.key === "Escape" && store.running) {
		event.preventDefault();
		void abort();
	}
}

// ------------------------------------------------------------------ attachments

async function addAttachment(file) {
	if (!file.type.startsWith("image/")) return;
	if (file.size > 8 * 1024 * 1024) {
		toast("图片超过 8MB，已跳过", "warn");
		return;
	}
	const origin = draftGeneration;
	const dataUrl = await new Promise((resolve) => {
		const reader = new FileReader();
		reader.onerror = () => resolve(null);
		reader.onload = () => resolve(String(reader.result));
		reader.readAsDataURL(file);
	});
	if (origin !== draftGeneration) return;
	if (!dataUrl) return toast("无法读取图片，请重新选择", "error");
	const base64 = String(dataUrl).split(",")[1] ?? "";
	attachments.push({ name: file.name || "图片", dataUrl, data: base64, mimeType: file.type });
	renderAttachments();
}

function renderAttachments() {
	if (!composerRefs) return;
	const row = composerRefs.attachmentRow;
	row.classList.toggle("hidden", attachments.length === 0);
	row.replaceChildren(
		...attachments.map((item, index) =>
			el("span", { class: "attachment" }, [
				el("img", { src: item.dataUrl, alt: item.name }),
				el("span", { text: item.name }),
				el("button", {
					type: "button",
					html: icon("x", 11),
					title: "移除 " + item.name,
					onclick: () => {
						attachments.splice(index, 1);
						renderAttachments();
					},
				}),
			]),
		),
	);
	syncSendState();
}

// ------------------------------------------------------------------ send / abort

export async function send() {
	if (!composerRefs || sending || store.recovery) return;
	const text = composerRefs.textarea.value.trim();
	if (!text && attachments.length === 0) return;
	const images = attachments.map((item) => ({ type: "image", data: item.data, mimeType: item.mimeType }));
	const previous = composerRefs.textarea.value;
	const origin = draftGeneration;
	const previousAttachments = attachments;
	sending = true;
	composerRefs.textarea.value = "";
	attachments = [];
	renderAttachments();
	autosize();
	closeSuggest();
	renderComposer();
	try {
		await api.prompt({ text, images, policy: store.policy, behavior: store.running ? "followUp" : undefined });
		await waitForRunStart(600);
	} catch (error) {
		toast(`发送失败：${error.message}`, "error");
		if (origin !== draftGeneration) return;
		const current = composerRefs.textarea.value;
		composerRefs.textarea.value = current && previous ? previous + "\n" + current : previous || current;
		attachments = [...previousAttachments, ...attachments];
		closeSuggest();
		renderAttachments();
		autosize();
	} finally {
		sending = false;
		renderComposer();
	}
}

/** Keep the stop button visible across the gap between the prompt response and agent_start. */
function waitForRunStart(maxMs = 600) {
	if (store.running) return Promise.resolve();
	return new Promise((resolve) => {
		const started = Date.now();
		const timer = setInterval(() => {
			if (store.running || Date.now() - started >= maxMs) {
				clearInterval(timer);
				resolve();
			}
		}, 20);
	});
}

export async function abort() {
	try {
		await api.abort();
		toast("已请求停止当前回合", "info");
	} catch (error) {
		toast(`停止失败：${error.message}`, "error");
	}
}

export function insertText(text) {
	if (!composerRefs) return;
	const { textarea } = composerRefs;
	closeSuggest();
	const current = textarea.value;
	textarea.value = current ? `${current}${current.endsWith("\n") ? "" : "\n"}${text}` : text;
	textarea.focus();
	textarea.selectionStart = textarea.value.length;
	textarea.selectionEnd = textarea.value.length;
	autosize();
	syncSendState();
}

let draftGeneration = 0;

export function clearDraft() {
	draftGeneration++;
	closeSuggest();
	if (!composerRefs) return;
	composerRefs.textarea.value = "";
	attachments = [];
	renderAttachments();
	autosize();
	syncSendState();
}

/** Replace the composer contents (extension `set_editor_text`). */
export function setComposerText(text) {
	if (!composerRefs) return;
	const { textarea } = composerRefs;
	closeSuggest();
	textarea.value = String(text ?? "");
	textarea.focus();
	textarea.selectionStart = textarea.value.length;
	textarea.selectionEnd = textarea.value.length;
	autosize();
	syncSendState();
}

export function focusComposer() {
	composerRefs?.textarea.focus();
}

export function getDraft() {
	return composerRefs?.textarea.value ?? "";
}

// ------------------------------------------------------------------ suggest popup

function triggerAt(value, position) {
	const before = value.slice(0, position);
	// Commands are flat names; file references may contain `/` or `\` path segments.
	const match = before.match(/(^|\s)([/@])([^\s]*)$/);
	if (!match) return null;
	if (match[2] === "/" && match[3].includes("/")) return null;
	const query = match[3];
	const token = `${match[2]}${query}`;
	return { kind: match[2] === "/" ? "command" : "file", query, start: position - token.length, end: position };
}

let suggestSeq = 0;

let suggestPending = false;

function updateSuggestions() {
	closeSuggest();
	const { textarea, composer } = composerRefs;
	const trigger = triggerAt(textarea.value, textarea.selectionStart);
	if (!trigger || textarea.selectionStart !== textarea.selectionEnd) return;
	if (trigger.kind === "command") {
		const query = trigger.query.toLowerCase();
		const items = store.commands
			.filter((command) => !query || String(command.name).toLowerCase().includes(query))
			.slice(0, 9)
			.map((command) => ({ label: `/${command.name}`, name: `/${command.name}`, desc: command.description ?? command.source ?? "", value: `/${command.name} ` }));
		showSuggest(items, trigger, composer);
		return;
	}
	suggestPending = true;
	loadFileSuggestions(trigger, suggestSeq, textarea.value);
}

const loadFileSuggestions = debounce(async (trigger, seq, value) => {
	const { textarea, composer } = composerRefs;
	const stillValid = () => seq === suggestSeq && textarea.value === value &&
		textarea.selectionStart === trigger.end && textarea.selectionEnd === trigger.end;
	try {
		if (!trigger.query) {
			// Bare `@`: offer the top-level entries of the active workspace instead of an empty list.
			const result = await api.files("");
			const items = (result.entries ?? [])
				.slice(0, 12)
				.map((entry) => ({ label: entry.path, name: entry.name ?? entry.path, desc: entry.dir ? "目录" : "文件", value: `@${entry.path} `, icon: entry.dir ? "folder" : "file" }));
			if (stillValid()) showSuggest(items, trigger, composer);
			return;
		}
		const result = await api.searchFiles(trigger.query, "", "composer");
		const items = (result.files ?? [])
			.slice(0, 12)
			.map((file) => ({ label: file.path, name: file.path, desc: file.dir ? "目录" : "文件", value: `@${file.path} `, icon: file.dir ? "folder" : "file" }));
		if (stillValid()) showSuggest(items, trigger, composer);
	} catch {
		if (stillValid()) closeSuggest();
	} finally {
		if (seq === suggestSeq) suggestPending = false;
	}
}, 140);

function showSuggest(items, trigger, composer) {
	suggestState.open = true;
	suggestState.items = items;
	suggestState.index = 0;
	suggestState.kind = trigger.kind;
	suggestState.start = trigger.start;
	suggestState.end = trigger.end;
	let node = composer.querySelector(".suggest");
	if (!node) {
		node = el("div", { class: "suggest" });
		composer.querySelector(".composer-top")?.append(node);
	}
	node.replaceChildren(
		el("div", { class: "suggest-head", text: suggestState.kind === "command" ? "指令与技能" : "引用工作区文件" }),
		...(items.length
			? items.map((item, index) =>
					el(
						"button",
						{
							class: `suggest-item${index === suggestState.index ? " active" : ""}`,
							type: "button",
							tabindex: "-1",
							onmousedown: (event) => event.preventDefault(),
							onclick: () => applySuggest(index),
						},
						[
							el("span", { html: icon(item.icon ?? "zap", 13), style: { color: "var(--text-3)" } }),
							el("span", { class: "name", text: item.name }),
							el("span", { class: "desc", text: item.desc }),
						],
					),
				)
			: [el("div", { class: "suggest-empty", text: suggestState.kind === "command" ? "没有匹配的指令" : "没有匹配的文件" })]),
	);
	node.style.display = "";
}

function closeSuggest() {
	loadFileSuggestions.cancel();
	suggestPending = false;
	suggestSeq += 1;
	if (!composerRefs) return;
	suggestState.open = false;
	const node = composerRefs.composer.querySelector(".suggest");
	if (node) node.remove();
}

function handleSuggestKey(event) {
	if (event.key === "Escape") {
		event.preventDefault();
		closeSuggest();
		return true;
	}
	if (!suggestState.items.length) return false;
	if (event.key === "ArrowDown" || event.key === "ArrowUp") {
		event.preventDefault();
		const delta = event.key === "ArrowDown" ? 1 : -1;
		suggestState.index = (suggestState.index + delta + suggestState.items.length) % suggestState.items.length;
		const node = composerRefs.composer.querySelector(".suggest");
		const buttons = Array.from(node?.querySelectorAll(".suggest-item") ?? []);
		buttons.forEach((button, index) => button.classList.toggle("active", index === suggestState.index));
		buttons[suggestState.index]?.scrollIntoView({ block: "nearest" });
		return true;
	}
	if (!event.shiftKey && (event.key === "Enter" || event.key === "Tab")) {
		event.preventDefault();
		applySuggest(suggestState.index);
		return true;
	}
	return false;
}

function applySuggest(index) {
	const item = suggestState.items[index];
	if (!item || !composerRefs) return;
	const { textarea } = composerRefs;
	const value = textarea.value;
	const next = value.slice(0, suggestState.start) + item.value + value.slice(suggestState.end);
	textarea.value = next;
	const position = suggestState.start + item.value.length;
	textarea.selectionStart = position;
	textarea.selectionEnd = position;
	closeSuggest();
	autosize();
	syncSendState();
	textarea.focus();
}

// ------------------------------------------------------------------ session search

export function openSearch() {
	const items = buildItems()
		.filter((item) => item.kind === "user" || item.kind === "assistant")
		.map((item) => {
			const user = item.kind === "user";
			const text = user ? item.text : item.blocks.filter((block) => block.type === "text").map((block) => block.text).join(" ");
			return { id: item.id, label: user ? "你" : "pi", text: text.replace(/\s+/g, " ").trim() };
		})
		.filter((row) => row.text)
		.reverse();
	const content = el("div", { class: "session-search" });
	const input = el("input", { type: "text", placeholder: "搜索当前会话…", "aria-label": "搜索当前会话" });
	const list = el("div", { class: "palette-list" });
	const count = el("span", { class: "search-count", "aria-live": "polite" });
	const renderList = (query) => {
		const needle = query.trim().replace(/\s+/g, " ").toLowerCase();
		const rows = items.filter((row) => row.text.toLowerCase().includes(needle));
		count.textContent = `${rows.length} 条`;
		list.replaceChildren();
		if (!rows.length) {
			list.append(el("div", { class: "palette-empty", text: "没有匹配内容" }));
			return;
		}
		const appendPage = (offset) => {
			const page = rows.slice(offset, offset + 60).map((row) =>
				el("button", {
					class: "palette-item",
					type: "button",
					onclick: () => {
						modal.close();
						ctx.actions.scrollToEntry(row.id);
					},
				}, [el("span", { class: "hint", text: row.label }), searchSnippet(row.text, needle)]),
			);
			list.append(...page);
			const next = offset + page.length;
			if (next < rows.length) {
				list.append(el("button", {
					class: "palette-item", type: "button", text: "加载更早的消息",
					onclick: (event) => {
						event.currentTarget.remove();
						appendPage(next);
					},
				}));
			}
			if (offset) page[0].focus();
		};
		appendPage(0);
	};
	input.addEventListener("input", () => renderList(input.value));
	content.addEventListener("keydown", (event) => {
		if (event.isComposing) return;
		if (event.key === "Enter" && event.target === input) {
			list.querySelector("button")?.click();
			return;
		}
		if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
		event.preventDefault();
		const controls = [input, ...list.querySelectorAll("button")];
		const step = event.key === "ArrowDown" ? 1 : -1;
		controls[(controls.indexOf(event.target) + step + controls.length) % controls.length].focus();
	});
	renderList("");
	content.append(el("div", { class: "palette-input" }, [el("span", { html: icon("search", 15) }), input, count]), list);
	const trigger = document.activeElement;
	const modal = openModal({ title: "搜索会话", width: 640, content, onClose: () => trigger?.focus({ preventScroll: true }) });
	input.focus();
}

function searchSnippet(text, needle) {
	const index = text.toLowerCase().indexOf(needle);
	const start = Math.max(0, index - 10);
	const end = index + needle.length;
	return el("span", { class: "search-snippet" }, [
		start ? "…" : "",
		text.slice(start, index),
		needle && el("mark", { text: text.slice(index, end) }),
		text.slice(end, end + 120),
	]);
}

// ------------------------------------------------------------------ raw message viewer

function isoOrEmpty(value) {
	const time = new Date(value);
	return Number.isNaN(time.getTime()) ? "" : time.toISOString();
}

export function openRawMessage(item) {
	const blocks = item.blocks ?? [];
	const raw = {
		role: "assistant",
		id: item.id,
		model: item.model || store.state.model?.id,
		startedAt: isoOrEmpty(item.startAt),
		status: item.stopReason,
		usage: item.usage,
		blocks,
	};
	openModal({
		title: "原始消息",
		subtitle: `${formatStamp(item.startAt)} · ${blocks.length} 个内容块`,
		width: 720,
		content: el("pre", { class: "file-preview", text: JSON.stringify(raw, null, 2) }),
		footer: [
			el("button", { class: "btn", type: "button", text: "复制 JSON", onclick: () => copyWithToast(JSON.stringify(raw, null, 2)) }),
		],
	});
}

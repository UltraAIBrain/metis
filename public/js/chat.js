// Center column: header, tabs, transcript (chat), composer and status bar.
import { api } from "./api.js";
import { ctx } from "./context.js";
import { icon } from "./icons.js";
import { renderMarkdown } from "./markdown.js";
import { copyWithToast, openModal, toast } from "./overlays.js";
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
	ctx.render.live = renderLive;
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
		el("div", { class: "chat-title", title: "双击重命名会话", ondblclick: () => ctx.actions.renameSession() }, [
			document.createTextNode(title),
			el("span", { class: "title-pencil", html: icon("pencil", 12), style: { marginLeft: "6px", verticalAlign: "-1px", color: "var(--text-4)" } }),
		]),
		el("button", { class: "mode-pill", type: "button", title: "切换运行策略", onclick: (event) => ctx.actions.openPolicyMenu(event.currentTarget) }, [
			el("span", { class: "mode-icon", html: icon(policyIcon, 12) }),
			el("span", { text: policyLabel() }),
			el("span", { class: "mode-chevron", html: icon("chevron-down", 11) }),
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
			el("button", { class: "icon-btn", type: "button", title: "更多", html: icon("dots", 16), onclick: (event) => ctx.actions.openChatMenu(event.currentTarget) }),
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
	const moreTab = el("button", {
		class: "tab-more",
		type: "button",
		title: "更多会话操作",
		"aria-label": "更多会话操作",
		html: icon("dots", 15),
		onclick: (event) => ctx.actions.openChatMenu(event.currentTarget),
	});
	root.replaceChildren(chatTab, traceTab, moreTab);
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

	if (store.live.blocks.length || (store.running && store.live.startedAt)) {
		items.push({
			kind: "assistant",
			id: "live",
			live: true,
			blocks: store.live.blocks.filter(Boolean),
			startAt: store.live.startedAt || lastUserAt || Date.now(),
			endAt: Date.now(),
			usage: 0,
			steps: store.live.blocks.filter((block) => block?.type === "toolCall").length,
			model: store.state.model?.id ?? "",
			stopReason: "pending",
			errorMessage: "",
		});
	}

	return items;
}

// ------------------------------------------------------------------ transcript render

export function renderTranscript() {
	const root = $("#transcript");
	if (!root) return;
	// First paint and session switches must land at the latest message even when the
	// transcript is taller than the viewport (scrollTop still starts at 0).
	const sessionKey = `${store.state.sessionId ?? ""}@${store.workspace.cwd ?? ""}`;
	const freshSession = sessionKey !== lastTranscriptSession;
	lastTranscriptSession = sessionKey;
	const nearBottom = freshSession || isNearBottom(root);
	const previousTop = root.scrollTop;
	const items = buildItems();

	if (!items.length) {
		root.replaceChildren(renderEmpty());
		updateTabsVisibility();
		updateJumpButton();
		return;
	}

	const thread = el("div", { class: "thread" });
	for (const item of items) {
		if (item.kind === "user") thread.append(renderUser(item));
		else if (item.kind === "assistant") thread.append(renderAssistant(item));
		else if (item.kind === "note") thread.append(el("div", { class: "notice-card", text: item.text }));
		else if (item.kind === "orphanTool") thread.append(renderOrphanTool(item));
	}
	root.replaceChildren(thread);
	updateTabsVisibility();
	// Keep readers in place when a snapshot re-renders the thread; only follow new output when already at the bottom.
	if (nearBottom) {
		root.scrollTop = root.scrollHeight;
		// The dock and fonts settle after the first paint; follow again once layout is final.
		requestAnimationFrame(() => {
			root.scrollTop = root.scrollHeight;
			updateJumpButton();
		});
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
		transcript.scrollTo({ top: transcript.scrollHeight, behavior: "smooth" });
	});
	view.append(button);
	transcript.addEventListener("scroll", updateJumpButton, { passive: true });
	window.addEventListener("resize", updateJumpButton);
}

function updateJumpButton() {
	const transcript = $("#transcript");
	const button = $(".jump-latest");
	if (!transcript || !button) return;
	button.classList.toggle("hidden", isNearBottom(transcript, 96));
}

function renderEmpty() {
	const wrap = el("div", { class: "empty-state" }, [
		el("div", { class: "empty-mark", html: icon("sparkles", 22) }),
		el("h2", { text: "开始一段新的会话" }),
		el("p", { text: "直接描述你想做的事，pi 会读写文件、运行命令并给出结果。输入 / 调用技能，@ 引用文件。" }),
	]);
	const suggestions = [
		"看一下当前仓库的结构，给个完善建议",
		"帮我把这段报错定位到根因",
		"给这个模块补一组单元测试",
	];
	wrap.append(
		el(
			"div",
			{ class: "suggestions" },
			suggestions.map((text) =>
				el("button", {
					class: "suggestion",
					type: "button",
					text,
					onclick: () => {
						ctx.actions.insertText(text);
					},
				}),
			),
		),
	);
	return wrap;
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
		el("div", { class: "user-side" }, [el("div", { class: "avatar", text: "你" })]),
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
	const meta = el("div", { class: `assistant-meta${item.live ? " running" : ""}` });
	node.append(meta, el("div", { class: "assistant-body", html: renderAssistantBody(item) }));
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
				${icon("sparkles", 12)}<span>${item.live ? "思考中" : "思考过程"}</span>${icon(open ? "chevron-up" : "chevron-down", 11)}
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
	const node = root.querySelector('[data-live="1"]');
	if (!node) {
		renderTranscript();
		return;
	}
	const nearBottom = isNearBottom(root, 140);
	const items = buildItems();
	const live = items.find((item) => item.live);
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
		placeholder: "发消息或创建任务，/ 调用指令，@ 文件或对话",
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

	const tokenBadge = el("span", { class: "token-badge", title: "当前上下文用量（tokens）", text: "0" });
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
			el("div", { class: "composer-right" }, [tokenBadge, modelButton, sendButton, stopButton]),
		]),
	]);

	const statusGroup = (iconName, id, text) =>
		el("span", { class: "group" }, [
			el("span", { class: "stat-icon", html: icon(iconName, 11) }),
			el("span", { id, text }),
		]);
	const statusbar = el("div", { class: "statusbar" }, [
		statusGroup("list", "statTurns", "0 轮 0 步"),
		statusGroup("zap", "statRate", "0 tok/s"),
		statusGroup("cpu", "statTokens", "0 tok"),
		statusGroup("sparkles", "statCache", "缓存命中 0%"),
		el("span", { class: "group" }, [
			el("span", { class: "stat-icon", html: icon("circle-dot", 11) }),
			el("span", { class: "context-meter" }, [el("i", { id: "contextBar", style: { width: "0%" } })]),
			el("span", { id: "statContext", text: "0%" }),
		]),
	]);

	const wrap = el("div", { class: "composer-wrap" }, [queueBar, composer]);
	dock.replaceChildren(wrap, statusbar);

	composerRefs = { textarea, sendButton, stopButton, modelButton, policyButton, tokenBadge, queueBar, attachmentRow, attachInput, composer, statusbar };

	textarea.addEventListener("input", () => {
		autosize();
		syncSendState();
		updateSuggestions();
	});
	textarea.addEventListener("keydown", onComposerKeydown);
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
	const { textarea, sendButton } = composerRefs;
	const ready = textarea.value.trim().length > 0 || attachments.length > 0;
	sendButton.disabled = !ready;
	sendButton.title = ready ? "发送 (Enter)" : "输入内容后发送";
}

export function renderComposer() {
	if (!composerRefs) return;
	const model = store.state.model;
	const level = store.state.thinkingLevel;
	const { modelButton, policyButton, sendButton, stopButton, tokenBadge, queueBar } = composerRefs;

	policyButton.replaceChildren(
		el("span", { html: icon(store.policy === "full" ? "lock" : store.policy === "readonly" ? "eye" : "list", 13) }),
		el("span", { text: policyLabel() }),
		el("span", { html: icon("chevron-down", 11) }),
	);

	modelButton.replaceChildren(
		el("span", { class: "name", text: modelLabel(model) }),
		level ? el("span", { class: "level", text: levelLabel(level) }) : null,
		el("span", { html: icon("chevron-down", 11) }),
	);

	const busy = store.running || sending;
	sendButton.classList.toggle("hidden", busy);
	stopButton.classList.toggle("hidden", !busy);

	const contextTokens = Number(store.stats?.contextUsage?.tokens ?? store.metrics?.tokens ?? 0);
	tokenBadge.textContent = formatNumber(contextTokens);
	tokenBadge.title = `上下文约 ${formatNumber(contextTokens)} tokens · 窗口 ${formatNumber(
		store.stats?.contextUsage?.contextWindow ?? model?.contextWindow ?? 0,
	)}`;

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
	const badge = composerRefs?.tokenBadge;
	if (badge) badge.textContent = formatNumber(store.stats?.contextUsage?.tokens ?? tokens);
}

function onComposerKeydown(event) {
	if (suggestState.open && handleSuggestKey(event)) return;
	if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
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
	const dataUrl = await new Promise((resolve) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.readAsDataURL(file);
	});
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
	if (!composerRefs || sending) return;
	const text = composerRefs.textarea.value.trim();
	if (!text && attachments.length === 0) return;
	const images = attachments.map((item) => ({ type: "image", data: item.data, mimeType: item.mimeType }));
	const previous = text;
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
		composerRefs.textarea.value = previous;
		attachments = previousAttachments;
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
	const current = textarea.value;
	textarea.value = current ? `${current}${current.endsWith("\n") ? "" : "\n"}${text}` : text;
	textarea.focus();
	textarea.selectionStart = textarea.value.length;
	textarea.selectionEnd = textarea.value.length;
	autosize();
	syncSendState();
}

export function clearDraft() {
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

const updateSuggestions = debounce(async () => {
	if (!composerRefs) return;
	const { textarea, composer } = composerRefs;
	const trigger = triggerAt(textarea.value, textarea.selectionStart);
	if (!trigger) {
		closeSuggest();
		return;
	}
	const seq = ++suggestSeq;
	const stillValid = () => seq === suggestSeq && composerRefs?.textarea.value === textarea.value && composerRefs?.textarea.selectionStart === textarea.selectionStart;
	if (trigger.kind === "command") {
		const query = trigger.query.toLowerCase();
		const items = store.commands
			.filter((command) => !query || String(command.name).toLowerCase().includes(query))
			.slice(0, 9)
			.map((command) => ({ label: `/${command.name}`, name: `/${command.name}`, desc: command.description ?? command.source ?? "", value: `/${command.name} ` }));
		if (stillValid()) showSuggest(items, trigger, composer);
		return;
	}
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
		const result = await api.searchFiles(trigger.query);
		const items = (result.files ?? [])
			.slice(0, 12)
			.map((file) => ({ label: file.path, name: file.path, desc: file.dir ? "目录" : "文件", value: `@${file.path} `, icon: file.dir ? "folder" : "file" }));
		if (stillValid()) showSuggest(items, trigger, composer);
	} catch {
		if (stillValid()) closeSuggest();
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
							onmousedown: (event) => {
								event.preventDefault();
								applySuggest(index);
							},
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
	suggestSeq += 1;
	if (!composerRefs) return;
	suggestState.open = false;
	const node = composerRefs.composer.querySelector(".suggest");
	if (node) node.remove();
}

function handleSuggestKey(event) {
	// Enter confirms an IME candidate in Chinese input; never treat it as a suggestion pick.
	if (event.isComposing || event.keyCode === 229) return false;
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
	if (event.key === "Enter" || event.key === "Tab") {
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
	if (suggestState.kind === "command") {
		textarea.focus();
	}
}

// ------------------------------------------------------------------ session search

export function openSearch() {
	const items = buildItems().filter((item) => item.kind === "user" || item.kind === "assistant");
	const content = el("div", {});
	const input = el("input", { type: "text", placeholder: "搜索当前会话…" });
	const list = el("div", { class: "palette-list" });
	const renderList = (query) => {
		const needle = query.trim().toLowerCase();
		const rows = [];
		for (const item of items) {
			if (item.kind === "user") {
				if (!needle || item.text.toLowerCase().includes(needle)) rows.push({ id: item.id, label: "你", text: item.text });
			} else {
				const text = item.blocks.filter((block) => block.type === "text").map((block) => block.text).join("\n");
				if (text && (!needle || text.toLowerCase().includes(needle))) rows.push({ id: item.id, label: "pi", text });
			}
		}
		list.replaceChildren(
			...(rows.length
				? rows.slice(0, 60).map((row) =>
						el(
							"button",
							{
								class: "palette-item",
								type: "button",
								onclick: () => {
									modal.close();
									ctx.actions.scrollToEntry(row.id);
								},
							},
							[
								el("span", { class: "hint", text: row.label }),
								el("span", { class: "path", text: row.text.replace(/\s+/g, " ").slice(0, 120), style: { direction: "ltr" } }),
							],
						),
					)
				: [el("div", { class: "palette-empty", text: "没有匹配内容" })]),
		);
	};
	input.addEventListener("input", () => renderList(input.value));
	renderList("");
	content.append(el("div", { class: "palette-input" }, [el("span", { html: icon("search", 15) }), input]), list);
	const modal = openModal({ title: "搜索会话", width: 640, content });
	setTimeout(() => input.focus(), 30);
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

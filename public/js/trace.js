// Trajectory view: run metrics, lane ruler and the append-order session entry table.
import { ctx } from "./context.js";
import { icon } from "./icons.js";
import { copyWithToast, openModal } from "./overlays.js";
import { store } from "./store.js";
import { $, copyText, el, escapeHtml, formatClock, formatDuration, formatNumber, formatTokens } from "./util.js";

const expandedRows = new Set();
let searchValue = "";
const TRACE_PAGE = 200;
const RULER_SEGMENTS = 200;
let traceLimit = TRACE_PAGE;
let traceEpoch = store.epoch;

export function initTrace() {
	ctx.render.trace = renderTrace;
	renderTrace();
}

function entryTime(entry) {
	if (entry.message?.timestamp) return Number(entry.message.timestamp);
	const parsed = Date.parse(entry.timestamp ?? "");
	return Number.isNaN(parsed) ? 0 : parsed;
}

function contentText(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (!block || typeof block !== "object") return "";
			if (block.type === "text") return block.text ?? "";
			if (block.type === "image") return "[图片]";
			if (block.type === "thinking") return `思考：${block.thinking ?? ""}`;
			if (block.type === "toolCall") return `调用 ${block.name} ${summarize(block.arguments)}`;
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

function summarize(args) {
	if (!args || typeof args !== "object") return "";
	for (const key of ["command", "path", "pattern", "query", "url"]) {
		if (typeof args[key] === "string" && args[key].trim()) return args[key].trim();
	}
	return "";
}

function describe(entry) {
	const timestamp = entryTime(entry);
	if (entry.type === "message") {
		const message = entry.message ?? {};
		if (message.role === "user") {
			return {
				timestamp,
				type: "用户",
				cls: "user",
				lane: "user",
				text: contentText(message) || "（空消息）",
				weight: 3,
			};
		}
		if (message.role === "assistant") {
			const blocks = Array.isArray(message.content) ? message.content : [];
			const text = blocks.filter((block) => block.type === "text").map((block) => block.text).join("\n");
			const thinking = blocks.filter((block) => block.type === "thinking").map((block) => block.thinking).join("\n");
			const tools = blocks.filter((block) => block.type === "toolCall");
			const first = text || (thinking ? `思考：${thinking}` : "") || (tools.length ? `调用 ${tools.map((tool) => tool.name).join("、")}` : "…");
			return {
				timestamp,
				type: "助手",
				cls: "assistant",
				lane: "model",
				text: first,
				tokens: Number(message.usage?.totalTokens ?? 0),
				weight: tools.length ? 4 : 3,
			};
		}
		if (message.role === "toolResult") {
			const output = contentText(message);
			return {
				timestamp,
				type: "工具",
				cls: "tool",
				lane: "tool",
				text: `${message.toolName ?? "tool"} · ${output.slice(0, 2000)}`,
				error: Boolean(message.isError),
				weight: 4,
			};
		}
		if (message.role === "system") {
			const sections = message.sections ? Object.keys(message.sections) : [];
			return {
				timestamp,
				type: "系统",
				cls: "system",
				lane: "ctx",
				text: `系统提示词 · ${sections.length || 1} 个段落 · ${message.toolsAdded?.length ?? 0} 个工具声明`,
				weight: 2,
			};
		}
		return {
			timestamp,
			type: "上下文",
			cls: "context",
			lane: "ctx",
			text: contentText(message).slice(0, 4000) || `自定义消息（${message.role}）`,
			weight: 2,
		};
	}
	if (entry.type === "model_change") {
		return { timestamp, type: "配置", cls: "system", lane: "ctx", text: `切换模型 → ${entry.provider}/${entry.modelId}`, weight: 1 };
	}
	if (entry.type === "thinking_level_change") {
		return { timestamp, type: "配置", cls: "system", lane: "ctx", text: `思考等级 → ${entry.thinkingLevel}`, weight: 1 };
	}
	if (entry.type === "compaction") {
		return { timestamp, type: "上下文", cls: "context", lane: "ctx", text: "上下文压缩摘要", weight: 2 };
	}
	if (entry.type === "branch_summary") {
		return { timestamp, type: "上下文", cls: "context", lane: "ctx", text: "分支摘要", weight: 2 };
	}
	return { timestamp, type: "上下文", cls: "context", lane: "ctx", text: entry.type, weight: 1 };
}

function traceModel() {
	const rows = store.entries.map((entry, index) => ({ id: entry.id ?? `entry-${index}`, entry, ...describe(entry) }));
	if (store.live.blocks.length) {
		const text = store.live.blocks
			.filter(Boolean)
			.map((block) => (block.type === "text" ? block.text : block.type === "thinking" ? `思考：${block.thinking}` : `调用 ${block.name}`))
			.join("\n");
		rows.push({
			id: "live",
			entry: { type: "live" },
			timestamp: store.live.startedAt || Date.now(),
			type: "助手",
			cls: "assistant",
			lane: "model",
			text: text || "正在生成…",
			live: true,
			weight: 3,
		});
	}
	return rows;
}

function activeDuration(rows) {
	let total = 0;
	let start = 0;
	let end = 0;
	let inTurn = false;
	for (const row of rows) {
		if (row.cls === "user") {
			if (inTurn) total += Math.max(0, end - start);
			start = row.timestamp;
			end = row.timestamp;
			inTurn = true;
		} else if (inTurn) {
			end = Math.max(end, row.timestamp);
		}
	}
	if (inTurn) total += Math.max(0, end - start);
	return total;
}

/** Keep the lane ruler DOM bounded: merge rows into buckets of equal width. */
function appendLaneSegments(line, rows, laneName) {
	if (!rows.length) return;
	const bucketSize = Math.max(1, Math.ceil(rows.length / RULER_SEGMENTS));
	for (let start = 0; start < rows.length; start += bucketSize) {
		const bucket = rows.slice(start, start + bucketSize);
		let laneWeight = 0;
		let otherWeight = 0;
		let first = null;
		for (const row of bucket) {
			const weight = Math.max(1, row.weight);
			if (row.lane === laneName) {
				laneWeight += weight;
				if (!first) first = row;
			} else {
				otherWeight += weight;
			}
		}
		const addSpacer = () => line.append(el("div", { class: "seg spacer", style: { flex: `${otherWeight} 1 0` } }));
		const addSegment = () => {
			const segment = el("div", {
				class: `seg ${laneName}`,
				title: `${formatClock(first.timestamp)} · ${first.type} · ${first.text.slice(0, 90)}`,
				style: { flex: `${laneWeight} 1 0` },
			});
			segment.addEventListener("click", () => reveal(first.id, false));
			line.append(segment);
		};
		const laneFirst = bucket[0]?.lane === laneName;
		if (laneWeight && otherWeight) {
			if (laneFirst) {
				addSegment();
				addSpacer();
			} else {
				addSpacer();
				addSegment();
			}
		} else if (laneWeight) {
			addSegment();
		} else if (otherWeight) {
			addSpacer();
		}
	}
}

export function renderTrace() {
	const root = $("#viewTrace");
	if (!root) return;
	if (store.epoch !== traceEpoch) {
		traceEpoch = store.epoch;
		traceLimit = TRACE_PAGE;
		expandedRows.clear();
	}
	const rows = traceModel();
	const filtered = rows.filter((row) => !searchValue || row.text.toLowerCase().includes(searchValue.toLowerCase()));
	const rendered = filtered.slice(-traceLimit);
	const users = rows.filter((row) => row.cls === "user").length;
	const assistants = rows.filter((row) => row.cls === "assistant").length;
	const tools = rows.filter((row) => row.cls === "tool").length;
	const span = activeDuration(rows);

	const toolbar = el("div", { class: "trace-top" }, [
		el("span", { class: "metric-chip", html: `${icon("clock", 12)}<span>时长</span><b>${formatDuration(span || 0)}</b>` }),
		el("span", { class: "metric-chip", html: `<span>轮次</span><b>${users}</b>` }),
		el("span", { class: "metric-chip", html: `<span>助手</span><b>${assistants}</b>` }),
		el("span", { class: "metric-chip", html: `${icon("terminal", 12)}<span>工具</span><b>${tools}</b>` }),
		el("div", { class: "trace-search" }, [
			el("span", { html: icon("search", 13) }),
			el("input", {
				type: "text",
				placeholder: "搜索",
				value: searchValue,
			oninput: (event) => {
				searchValue = event.target.value;
				traceLimit = TRACE_PAGE;
				refreshTraceBody();
			},
			}),
		]),
	]);

	const legend = el("div", { class: "lane-legend" }, [
		el("span", { class: "lane" }, [el("i", { class: "swatch" }), el("span", { text: "输入" })]),
		el("span", { class: "lane" }, [el("i", { class: "swatch model" }), el("span", { text: "模型" })]),
		el("span", { class: "lane" }, [el("i", { class: "swatch tool" }), el("span", { text: "工具" })]),
		el("span", { class: "lane" }, [el("i", { class: "swatch ctx" }), el("span", { text: "上下文" })]),
		el("span", { class: "spacer" }),
		el("span", { class: "hint", text: "点击刻度定位，点击条目展开全文" }),
	]);
	const { ruler, list } = buildTraceBody(rows, filtered, rendered);
	root.replaceChildren(el("div", { class: "trace" }, [toolbar, legend, ruler, list]));
}

/** Ruler + list for the current rows; the toolbar (and its search input) stay untouched while typing. */
function buildTraceBody(rows, filtered, rendered) {
	const ruler = el("div", { class: "ruler" }, [
		el("div", { class: "ruler-label", html: "输入<br/>模型<br/>工具" }),
		el("div", { class: "lane-ruler" }),
	]);
	const lane = ruler.querySelector(".lane-ruler");
	for (const laneName of ["user", "model", "tool"]) {
		const line = el("div", { class: "lane-line" });
		appendLaneSegments(line, rows, laneName);
		lane.append(line);
	}
	if (store.running) {
		lane.append(el("div", { class: "playhead", style: { right: "2px" } }));
	}

	const list = el("div", { class: "trace-list" });
	if (!filtered.length) {
		list.append(el("div", { class: "trace-empty", text: rows.length ? "没有匹配的条目" : "还没有轨迹数据，发送一条消息后这里会记录每一步。" }));
	}
	if (filtered.length > rendered.length) {
		const hidden = filtered.length - rendered.length;
		list.append(
			el("button", {
				class: "trace-more",
				type: "button",
				text: `显示更早的 ${Math.min(TRACE_PAGE, hidden)} 条（已显示 ${rendered.length} / 共 ${filtered.length} 条）`,
				onclick: () => showEarlierTrace(),
			}),
		);
	}
	for (const row of rendered) {
		const isExpanded = expandedRows.has(row.id);
		const item = el("div", { class: `trace-row${isExpanded ? " expanded" : ""}${row.live ? " leaf" : ""}`, "data-row-id": row.id });
		item.append(
			el("div", { class: "trace-time", text: formatClock(row.timestamp) || "—" }),
			el("div", { class: `trace-type ${row.cls}`, text: row.type }),
			el("div", { class: "trace-text", text: isExpanded ? row.text : row.text.replace(/\s+/g, " ") }),
			el("div", { class: "trace-meta", text: row.tokens ? formatTokens(row.tokens) : row.error ? "失败" : "" }),
		);
		item.addEventListener("click", () => {
			if (expandedRows.has(row.id)) expandedRows.delete(row.id);
			else expandedRows.add(row.id);
			renderTrace();
		});
		list.append(item);
	}
	return { ruler, list };
}

/** Re-render only the ruler and rows (search typing, live updates) so the search input keeps focus and caret. */
export function refreshTraceBody() {
	const root = $("#viewTrace");
	if (!root) return;
	const rows = traceModel();
	const filtered = rows.filter((row) => !searchValue || row.text.toLowerCase().includes(searchValue.toLowerCase()));
	const rendered = filtered.slice(-traceLimit);
	const { ruler, list } = buildTraceBody(rows, filtered, rendered);
	root.querySelector(".ruler")?.replaceWith(ruler);
	root.querySelector(".trace-list")?.replaceWith(list);
}

function showEarlierTrace() {
	const list = document.querySelector("#viewTrace .trace-list");
	const beforeHeight = list?.scrollHeight ?? 0;
	const beforeTop = list?.scrollTop ?? 0;
	traceLimit += TRACE_PAGE;
	renderTrace();
	requestAnimationFrame(() => {
		const next = document.querySelector("#viewTrace .trace-list");
		if (!next) return;
		next.scrollTop = beforeTop + (next.scrollHeight - beforeHeight);
	});
}

/** Grow the rendered window (and clear a non-matching filter) so `entryId` is in the DOM. */
function includeRow(entryId) {
	const rows = traceModel();
	const index = rows.findIndex((row) => row.id === entryId);
	if (index < 0) return;
	if (searchValue) {
		const needle = searchValue.toLowerCase();
		if (!rows[index].text.toLowerCase().includes(needle)) searchValue = "";
	}
	traceLimit = Math.max(traceLimit, rows.length - index);
}

export function revealInTrace(entryId) {
	ctx.actions.setTab("trace");
	if (entryId) {
		expandedRows.add(entryId);
		includeRow(entryId);
		renderTrace();
		requestAnimationFrame(() => {
			const row = document.querySelector(`[data-row-id="${cssEscape(entryId)}"]`);
			row?.scrollIntoView({ block: "center" });
			row?.classList.add("hit");
			setTimeout(() => row?.classList.remove("hit"), 1400);
		});
	}
}

function reveal(id, expand = true) {
	if (expand) expandedRows.add(id);
	includeRow(id);
	renderTrace();
	requestAnimationFrame(() => {
		const row = document.querySelector(`[data-row-id="${cssEscape(id)}"]`);
		row?.scrollIntoView({ block: "center" });
	});
}

function cssEscape(value) {
	return String(value).replace(/["\\]/g, "\\$&");
}

export function openEntryJson(entryId) {
	const entry = store.entries.find((item) => item.id === entryId);
	if (!entry) return;
	openModal({
		title: "会话条目",
		subtitle: `${entry.type} · ${entry.id ?? ""}`,
		width: 760,
		content: el("pre", { class: "file-preview", text: JSON.stringify(entry, null, 2) }),
		footer: [
			el("button", {
				class: "btn",
				type: "button",
				text: "复制 JSON",
				onclick: () => copyWithToast(JSON.stringify(entry, null, 2)),
			}),
		],
	});
}

// Trajectory view: run metrics, lane ruler, append-order entry list and detail inspector.
import { ctx } from "./context.js";
import { icon } from "./icons.js";
import { copyWithToast, openModal } from "./overlays.js";
import { store } from "./store.js";
import { $, el, formatClock, formatDuration, formatTokens } from "./util.js";

let searchValue = "";
let selectedId = null;
let detailTab = "overview";
const TRACE_PAGE = 200;
const RULER_SEGMENTS = 200;
let traceLimit = TRACE_PAGE;
let traceEpoch = store.epoch;

const DETAIL_TABS = [
	["overview", "概述"],
	["params", "参数"],
	["result", "结果"],
	["schema", "Schema"],
	["timing", "计时"],
];

const LANE_LABELS = { user: "输入", model: "模型", tool: "工具", ctx: "上下文" };
const TYPE_ICONS = {
	user: "message",
	assistant: "cpu",
	tool: "wrench",
	system: "settings",
	context: "layers",
};

export function initTrace() {
	ctx.render.trace = renderTrace;
	renderTrace();
}

// ------------------------------------------------------------------ entry parsing

function entryTime(entry) {
	if (entry?.message?.timestamp) return Number(entry.message.timestamp);
	const parsed = Date.parse(entry?.timestamp ?? "");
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
			if (block.type === "toolCall") return `调用 ${block.name} ${formatArgsInline(block.arguments)}`;
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

function collapse(text) {
	return String(text ?? "")
		.replace(/\s+/g, " ")
		.trim();
}

function inlineValue(value) {
	if (typeof value === "string") return JSON.stringify(value);
	if (value === null || typeof value !== "object") return String(value);
	try {
		return JSON.stringify(value);
	} catch {
		return "[…]";
	}
}

function formatArgsInline(args) {
	if (args === null || args === undefined) return "";
	if (typeof args !== "object") return String(args);
	const entries = Object.entries(args);
	if (!entries.length) return "{}";
	return `{ ${entries.map(([key, value]) => `${key}: ${inlineValue(value)}`).join(", ")} }`;
}

function describe(entry, calls) {
	const timestamp = entryTime(entry);
	const base = {
		timestamp,
		cls: "context",
		type: "上下文",
		lane: "ctx",
		text: "",
		main: "",
		sub: "",
		searchText: "",
		args: null,
		argsText: "",
		toolCalls: [],
		toolName: "",
		resultText: "",
		thinking: "",
		error: false,
		stopReason: "",
		tokens: 0,
		durationMs: null,
		weight: 2,
	};
	if (entry?.type === "message") {
		const message = entry.message ?? {};
		if (message.role === "user") {
			const text = contentText(message) || "（空消息）";
			return {
				...base,
				cls: "user",
				type: "用户",
				lane: "user",
				main: text,
				text,
				resultText: text,
				searchText: `用户 ${text}`,
				weight: 3,
			};
		}
		if (message.role === "assistant") {
			const blocks = Array.isArray(message.content) ? message.content : [];
			const texts = blocks
				.filter((block) => block?.type === "text")
				.map((block) => block.text ?? "")
				.join("\n");
			const thinking = blocks
				.filter((block) => block?.type === "thinking")
				.map((block) => block.thinking ?? "")
				.join("\n");
			const toolCalls = blocks
				.filter((block) => block?.type === "toolCall")
				.map((block) => ({
					id: block.id ?? block.toolCallId ?? "",
					name: block.name ?? "tool",
					arguments: block.arguments ?? {},
				}));
			const callsText = toolCalls.map((call) => `${call.name} ${formatArgsInline(call.arguments)}`).join("\n");
			const main =
				texts.trim() ||
				(thinking.trim() ? `思考：${collapse(thinking)}` : "") ||
				(toolCalls.length ? `调用 ${toolCalls.map((call) => call.name).join("、")}` : "…");
			const resultText = [texts.trim(), thinking.trim() ? `思考过程：\n${thinking}` : ""].filter(Boolean).join("\n\n");
			return {
				...base,
				cls: "assistant",
				type: "助手",
				lane: "model",
				main,
				text: main,
				resultText,
				thinking,
				toolCalls,
				stopReason: typeof message.stopReason === "string" ? message.stopReason : "",
				tokens: Number(message.usage?.totalTokens ?? 0),
				durationMs: Number.isFinite(Number(message.durationMs)) && message.durationMs !== null ? Number(message.durationMs) : null,
				searchText: `助手 ${texts} ${thinking} ${callsText}`,
				weight: toolCalls.length ? 4 : 3,
			};
		}
		if (message.role === "toolResult") {
			const matched = message.toolCallId ? calls.get(message.toolCallId) : null;
			const args = matched?.arguments ?? null;
			const toolName = String(message.toolName ?? matched?.name ?? "tool");
			const argsText = formatArgsInline(args);
			const output = contentText(message);
			return {
				...base,
				cls: "tool",
				type: "工具",
				lane: "tool",
				main: argsText ? `${toolName} ${argsText}` : toolName,
				sub: collapse(output),
				text: output,
				resultText: output,
				args,
				argsText,
				toolName,
				error: Boolean(message.isError),
				durationMs: Number.isFinite(Number(message.durationMs)) && message.durationMs !== null ? Number(message.durationMs) : null,
				searchText: `工具 ${toolName} ${argsText} ${output}`,
				weight: 4,
			};
		}
		if (message.role === "system") {
			const sections = message.sections ? Object.keys(message.sections) : [];
			const text = `系统提示词 · ${sections.length || 1} 个段落 · ${message.toolsAdded?.length ?? 0} 个工具声明`;
			return {
				...base,
				cls: "system",
				type: "系统",
				lane: "ctx",
				main: text,
				text,
				searchText: `系统 ${text}`,
				weight: 2,
			};
		}
		const text = contentText(message).slice(0, 4000) || `自定义消息（${message.role}）`;
		return {
			...base,
			cls: "context",
			type: "上下文",
			lane: "ctx",
			main: text,
			text,
			resultText: text,
			searchText: `上下文 ${text}`,
			weight: 2,
		};
	}
	if (entry?.type === "model_change") {
		const text = `切换模型 → ${entry.provider}/${entry.modelId}`;
		return { ...base, cls: "system", type: "配置", lane: "ctx", main: text, text, searchText: `配置 ${text}`, weight: 1 };
	}
	if (entry?.type === "thinking_level_change") {
		const text = `思考等级 → ${entry.thinkingLevel}`;
		return { ...base, cls: "system", type: "配置", lane: "ctx", main: text, text, searchText: `配置 ${text}`, weight: 1 };
	}
	if (entry?.type === "compaction") {
		return { ...base, cls: "context", type: "上下文", lane: "ctx", main: "上下文压缩摘要", text: "上下文压缩摘要", searchText: "上下文 压缩摘要", weight: 2 };
	}
	if (entry?.type === "branch_summary") {
		return { ...base, cls: "context", type: "上下文", lane: "ctx", main: "分支摘要", text: "分支摘要", searchText: "上下文 分支摘要", weight: 2 };
	}
	const text = String(entry?.type ?? "unknown");
	return { ...base, main: text, text, searchText: `上下文 ${text}`, weight: 1 };
}

function traceModel() {
	const calls = new Map();
	for (const entry of store.entries) {
		const message = entry?.type === "message" ? entry.message : null;
		if (!message || message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (block?.type === "toolCall") {
				calls.set(block.id ?? block.toolCallId, { name: block.name, arguments: block.arguments, timestamp: entryTime(entry) });
			}
		}
	}
	const rows = store.entries.map((entry, index) => ({ id: entry?.id ?? `entry-${index}`, entry, ...describe(entry, calls) }));
	if (store.live.blocks.length) {
		const text = store.live.blocks
			.filter(Boolean)
			.map((block) =>
				block.type === "text"
					? block.text
					: block.type === "thinking"
						? `思考：${block.thinking}`
						: `调用 ${block.name} ${formatArgsInline(block.arguments)}`,
			)
			.join("\n");
		rows.push({
			id: "live",
			entry: { type: "live" },
			timestamp: store.live.startedAt || Date.now(),
			cls: "assistant",
			type: "助手",
			lane: "model",
			main: collapse(text) || "正在生成…",
			text: text || "正在生成…",
			sub: "",
			searchText: `助手 ${text}`,
			args: null,
			argsText: "",
			toolCalls: [],
			toolName: "",
			resultText: text,
			thinking: "",
			error: false,
			stopReason: "",
			tokens: 0,
			durationMs: null,
			weight: 3,
			live: true,
		});
	}
	let turn = 0;
	let step = 0;
	for (const row of rows) {
		if (row.cls === "user") {
			turn += 1;
			step = 0;
			row.turn = turn;
			row.step = 0;
		} else {
			if (!turn) turn = 1;
			step += 1;
			row.turn = turn;
			row.step = step;
		}
	}
	const firstTs = rows[0]?.timestamp ?? 0;
	for (let index = 0; index < rows.length; index += 1) {
		const row = rows[index];
		const next = rows[index + 1];
		row.offsetMs = firstTs ? Math.max(0, row.timestamp - firstTs) : 0;
		if (row.live) {
			row.durationMs = Math.max(0, Date.now() - row.timestamp);
		} else if (row.durationMs === null || row.durationMs === undefined) {
			row.durationMs = next ? Math.max(0, next.timestamp - row.timestamp) : null;
		}
	}
	return rows;
}

function matchesSearch(row) {
	if (!searchValue) return true;
	return row.searchText.toLowerCase().includes(searchValue.toLowerCase());
}

/** Rows matching the search; a selected row the filter hides is deselected together with its detail pane. */
function filterRows(rows) {
	const filtered = rows.filter(matchesSearch);
	if (selectedId && !filtered.some((row) => row.id === selectedId)) selectedId = null;
	return filtered;
}

function traceSpan(rows) {
	if (rows.length < 2) return 0;
	return Math.max(0, rows[rows.length - 1].timestamp - rows[0].timestamp);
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
				title: `${formatClock(first.timestamp)} · ${first.type} · ${collapse(first.main).slice(0, 90)}`,
				style: { flex: `${laneWeight} 1 0` },
			});
			segment.addEventListener("click", () => selectRow(first.id));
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

function buildRuler(rows) {
	const ruler = el("div", { class: "ruler" }, [
		el("div", { class: "ruler-label" }, [
			el("span", { text: "输入" }),
			el("span", { text: "模型" }),
			el("span", { text: "工具" }),
		]),
		el("div", { class: "lane-ruler" }),
	]);
	const lane = ruler.querySelector(".lane-ruler");
	for (const laneName of ["user", "model", "tool"]) {
		const line = el("div", { class: "lane-line" });
		appendLaneSegments(line, rows, laneName);
		lane.append(line);
	}
	if (store.running) lane.append(el("div", { class: "playhead", style: { right: "2px" } }));
	return ruler;
}

// ------------------------------------------------------------------ list + detail

function metric(iconName, label, value) {
	return el("span", { class: "metric-chip", html: `${icon(iconName, 13)}<span>${label}</span><b>${value}</b>` });
}

function rowMeta(row) {
	if (row.live) return "生成中";
	if (row.error) return "失败";
	if (row.cls === "tool" && row.durationMs !== null && row.durationMs !== undefined) return formatDuration(row.durationMs, "tool");
	if (row.tokens) return formatTokens(row.tokens);
	return "";
}

function buildRow(row) {
	const selected = row.id === selectedId;
	const children = [
		el("span", { class: `trace-type ${row.cls}` }, [
			el("span", { class: "trace-type-icon", html: icon(TYPE_ICONS[row.cls] ?? "circle-dot", 12) }),
			el("span", { text: row.type }),
		]),
		el("div", { class: "trace-row-main" }, [
			row.cls === "tool"
				? el("div", { class: "trace-call" }, [
						el("span", { class: "trace-tool-name", text: row.toolName || "tool" }),
						row.argsText ? el("span", { class: "trace-args", text: row.argsText }) : null,
					])
				: el("div", { class: "trace-row-text", text: row.main }),
			row.cls === "tool"
				? el("div", { class: `trace-row-sub${row.error ? " error" : ""}`, text: row.sub ? `→ ${row.sub}` : row.error ? "执行失败" : "" })
				: null,
		]),
		el("span", { class: "trace-row-meta", text: rowMeta(row) }),
	];
	const item = el(
		"div",
		{
			class: `trace-row${selected ? " selected" : ""}${row.live ? " leaf" : ""}${row.error ? " error" : ""}`,
			role: "button",
			tabindex: "0",
			"data-row-id": row.id,
			onclick: () => selectRow(row.id),
			onkeydown: (event) => {
				if (event.key === "Enter" || event.key === " ") {
					event.preventDefault();
					selectRow(row.id);
				}
			},
		},
		children,
	);
	return item;
}

let traceNodes = new Map();

function buildList(rows, filtered, rendered) {
	const list = el("div", { class: "trace-list" });
	if (!filtered.length) {
		traceNodes.clear();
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
	const next = new Map();
	for (const row of rendered) {
		const key = JSON.stringify([row.type, row.cls, row.main, row.toolName, row.argsText, row.sub,
			row.error, row.live, rowMeta(row), row.id === selectedId]);
		const previous = traceNodes.get(row.id);
		const entry = previous?.key === key ? previous : { key, node: buildRow(row) };
		list.append(entry.node);
		next.set(row.id, entry);
	}
	traceNodes = next;
	return list;
}

function kvList(pairs) {
	return el(
		"dl",
		{ class: "detail-kv" },
		pairs.filter(Boolean).flatMap(([key, value]) => [el("dt", { text: key }), el("dd", { text: value })]),
	);
}

function statusOf(row) {
	if (row.live) return "进行中";
	if (row.error) return "失败";
	if (row.cls === "user") return "已发送";
	return "已完成";
}

function copyButton(getText) {
	return el("button", {
		class: "detail-copy",
		type: "button",
		title: "复制",
		"aria-label": "复制",
		html: icon("copy", 13),
		onclick: (event) => {
			event.stopPropagation();
			copyWithToast(getText());
		},
	});
}

function section(title, body, extra) {
	return el("section", { class: "detail-section" }, [
		el("div", { class: "detail-section-head" }, [el("span", { text: title }), extra ?? null]),
		body,
	]);
}

function paramsSection(row) {
	const calls = row.toolCalls?.length
		? row.toolCalls
		: row.args !== null && row.args !== undefined
			? [{ name: row.toolName, arguments: row.args }]
			: [];
	const body = calls.length
		? el(
				"div",
				{ class: "detail-stack" },
				calls.map((call) =>
					el("div", { class: "detail-block" }, [
						calls.length > 1 || row.toolCalls?.length ? el("div", { class: "detail-block-name", text: call.name || "tool" }) : null,
						el("pre", { class: "detail-code", text: JSON.stringify(call.arguments ?? {}, null, 2) }),
					]),
				),
			)
		: el("div", { class: "detail-empty", text: "该条目没有调用参数" });
	const copyText = () => JSON.stringify(calls.length === 1 ? calls[0].arguments ?? {} : calls.map((call) => ({ name: call.name, arguments: call.arguments })), null, 2);
	return section("参数", body, calls.length ? copyButton(copyText) : null);
}

function resultSection(row) {
	const text = row.resultText ?? "";
	const body = text
		? el("pre", { class: `detail-code${row.error ? " error" : ""}`, text })
		: el("div", { class: "detail-empty", text: row.error ? "执行失败" : "该条目没有输出结果" });
	return section("结果", body, text ? copyButton(() => text) : null);
}

function toolDescription(name) {
	const tools = Array.isArray(store.state?.tools) ? store.state.tools : [];
	for (const tool of tools) {
		if (typeof tool === "string") {
			if (tool === name) return "";
			continue;
		}
		if (tool?.name === name) return typeof tool.description === "string" ? tool.description : "";
	}
	return "";
}

function schemaSection(row) {
	const meta = {};
	if (row.entry?.type) meta.type = row.entry.type;
	for (const key of ["role", "toolName", "toolCallId", "isError", "stopReason"]) {
		const value = row.entry?.message?.[key];
		if (value !== undefined && value !== null) meta[key] = value;
	}
	if (row.stopReason && !meta.stopReason) meta.stopReason = row.stopReason;
	const description = row.toolName ? toolDescription(row.toolName) : "";
	return section(
		"Schema",
		el("div", { class: "detail-stack" }, [
			row.toolName ? el("div", { class: "detail-desc", text: description || `工具 ${row.toolName}（pi RPC 未提供 Schema 描述）` }) : null,
			el("pre", { class: "detail-code", text: JSON.stringify(meta, null, 2) }),
		]),
	);
}

function absoluteTime(timestamp) {
	const date = new Date(timestamp);
	if (Number.isNaN(date.getTime())) return "—";
	return date.toLocaleString("zh-CN", {
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hour12: false,
	});
}

function timingSection(row) {
	const pairs = [
		["开始时间", absoluteTime(row.timestamp)],
		["相对开始", `+${formatDuration(row.offsetMs || 0)}`],
		["时长", row.durationMs === null || row.durationMs === undefined ? "—" : formatDuration(row.durationMs, "tool")],
	];
	if (row.tokens) pairs.push(["用量", formatTokens(row.tokens)]);
	return section("计时", kvList(pairs));
}

function overviewContent(row) {
	const parts = [];
	const kv = [
		["层级", LANE_LABELS[row.lane] ?? row.lane],
		["状态", statusOf(row)],
	];
	if (row.toolName) kv.push(["工具", row.toolName]);
	if (row.stopReason) kv.push(["结束原因", row.stopReason]);
	if (row.tokens) kv.push(["用量", formatTokens(row.tokens)]);
	parts.push(kvList(kv));

	if (row.live) {
		parts.push(section("输出", el("pre", { class: "detail-text", text: row.text || "正在生成…" })));
	} else if (row.cls === "user") {
		parts.push(section("内容", el("pre", { class: "detail-text", text: row.resultText || "（空消息）" })));
	} else if (row.cls === "assistant") {
		if (row.thinking) parts.push(section("思考过程", el("pre", { class: "detail-text thinking", text: row.thinking })));
		if (row.resultText) parts.push(section("回复内容", el("pre", { class: "detail-text", text: row.resultText })));
		if (row.toolCalls?.length) parts.push(paramsSection(row));
	} else if (row.cls === "tool") {
		parts.push(paramsSection(row), resultSection(row));
	} else {
		parts.push(section("内容", el("pre", { class: "detail-text", text: row.text || "—" })));
	}
	parts.push(schemaSection(row), timingSection(row));
	return parts.filter(Boolean);
}

function tabContent(row) {
	if (detailTab === "params") return [paramsSection(row)];
	if (detailTab === "result") return [resultSection(row)];
	if (detailTab === "schema") return [schemaSection(row)];
	if (detailTab === "timing") return [timingSection(row)];
	return overviewContent(row);
}

function buildDetail(row) {
	const tabs = el(
		"div",
		{ class: "detail-tabs", role: "tablist" },
		DETAIL_TABS.map(([key, label]) =>
			el("button", {
				class: `detail-tab${detailTab === key ? " active" : ""}`,
				type: "button",
				role: "tab",
				"aria-selected": String(detailTab === key),
				text: label,
				onclick: () => {
					if (detailTab === key) return;
					detailTab = key;
					renderTrace();
					requestAnimationFrame(() => {
						const body = document.querySelector("#viewTrace .detail-body");
						if (body) body.scrollTop = 0;
					});
				},
			}),
		),
	);
	const crumb = `第 ${row.turn} 轮${row.step ? ` · 第 ${row.step} 步` : ""}${row.live ? " · 生成中" : ""}`;
	return el("aside", { class: "trace-detail" }, [
		el("div", { class: "detail-head" }, [
			el("span", { class: `trace-type ${row.cls}` }, [
				el("span", { class: "trace-type-icon", html: icon(TYPE_ICONS[row.cls] ?? "circle-dot", 12) }),
				el("span", { text: row.type }),
			]),
			el("span", { class: "detail-crumb", text: crumb }),
			el("span", { class: "detail-spacer" }),
			el("button", { class: "icon-btn", type: "button", title: "查看原始 JSON", html: icon("file-code", 15), onclick: () => showEntryJson(row.entry) }),
			el("button", { class: "icon-btn", type: "button", title: "关闭详情", html: icon("x", 15), onclick: closeDetail }),
		]),
		tabs,
		el("div", { class: "detail-body" }, tabContent(row)),
	]);
}

function buildTraceBody(rows, filtered, rendered) {
	const ruler = buildRuler(rows);
	const list = buildList(rows, filtered, rendered);
	const selectedRow = selectedId ? (rendered.find((row) => row.id === selectedId) ?? null) : null;
	const body = el("div", { class: `trace-body${selectedRow ? " has-detail" : ""}` }, selectedRow ? [list, buildDetail(selectedRow)] : [list]);
	return { ruler, body };
}

// ------------------------------------------------------------------ render / interactions

export function renderTrace() {
	const root = $("#viewTrace");
	if (!root) return;
	if (store.epoch !== traceEpoch) {
		traceEpoch = store.epoch;
		traceNodes.clear();
		traceLimit = TRACE_PAGE;
		selectedId = null;
		detailTab = "overview";
		searchValue = "";
	}
	const previousList = root.querySelector(".trace-list");
	const listScroll = previousList?.scrollTop ?? 0;
	const previousDetail = root.querySelector(".detail-body");
	const detailScroll = previousDetail?.scrollTop ?? 0;

	const rows = traceModel();
	const filtered = filterRows(rows);
	const rendered = filtered.slice(-traceLimit);
	const users = rows.filter((row) => row.cls === "user").length;
	const assistants = rows.filter((row) => row.cls === "assistant").length;
	const tools = rows.filter((row) => row.cls === "tool").length;
	const span = traceSpan(rows);

	const toolbar = el("div", { class: "trace-top" }, [
		metric("clock", "时长", formatDuration(span || 0)),
		metric("message", "轮次", String(users)),
		metric("cpu", "助手", String(assistants)),
		metric("wrench", "工具", String(tools)),
		el("div", { class: "trace-search" }, [
			el("span", { class: "trace-search-icon", html: icon("search", 13) }),
			el("input", {
				type: "text",
				placeholder: "搜索轨迹",
				value: searchValue,
				"aria-label": "搜索轨迹",
				oninput: (event) => {
					searchValue = event.target.value;
					traceLimit = TRACE_PAGE;
					refreshTraceBody();
				},
				onkeydown: (event) => {
					if (event.key === "Escape") {
						searchValue = "";
						event.target.value = "";
						refreshTraceBody();
					}
				},
			}),
		]),
	]);
	const { ruler, body } = buildTraceBody(rows, filtered, rendered);
	root.replaceChildren(el("div", { class: "trace" }, [toolbar, ruler, body]));

	const nextList = root.querySelector(".trace-list");
	if (nextList) nextList.scrollTop = listScroll;
	const nextDetail = root.querySelector(".detail-body");
	if (nextDetail) nextDetail.scrollTop = detailScroll;
}

/** Re-render the ruler, list and detail pane (search typing, live updates) without recreating the search input. */
export function refreshTraceBody() {
	const root = $("#viewTrace");
	if (!root) return;
	const previousList = root.querySelector(".trace-list");
	const listScroll = previousList?.scrollTop ?? 0;
	const previousDetail = root.querySelector(".detail-body");
	const detailScroll = previousDetail?.scrollTop ?? 0;
	const rows = traceModel();
	const filtered = filterRows(rows);
	const rendered = filtered.slice(-traceLimit);
	const { ruler, body } = buildTraceBody(rows, filtered, rendered);
	root.querySelector(".ruler")?.replaceWith(ruler);
	root.querySelector(".trace-body")?.replaceWith(body);
	const nextList = root.querySelector(".trace-list");
	if (nextList) nextList.scrollTop = listScroll;
	const nextDetail = root.querySelector(".detail-body");
	if (nextDetail) nextDetail.scrollTop = detailScroll;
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
		if (!rows[index].searchText.toLowerCase().includes(needle)) searchValue = "";
	}
	traceLimit = Math.max(traceLimit, rows.length - index);
}

function selectRow(id) {
	const changed = selectedId !== id;
	selectedId = id;
	if (changed) detailTab = "overview";
	includeRow(id);
	renderTrace();
	requestAnimationFrame(() => {
		const rowNode = document.querySelector(`#viewTrace [data-row-id="${cssEscape(id)}"]`);
		rowNode?.scrollIntoView({ block: "nearest" });
		if (changed) {
			const detailBody = document.querySelector("#viewTrace .detail-body");
			if (detailBody) detailBody.scrollTop = 0;
		}
	});
}

function closeDetail() {
	selectedId = null;
	renderTrace();
}

export function revealInTrace(entryId) {
	ctx.actions.setTab("trace");
	if (!entryId) return;
	selectedId = entryId;
	detailTab = "overview";
	includeRow(entryId);
	renderTrace();
	requestAnimationFrame(() => {
		const row = document.querySelector(`#viewTrace [data-row-id="${cssEscape(entryId)}"]`);
		row?.scrollIntoView({ block: "center" });
		row?.classList.add("hit");
		setTimeout(() => row?.classList.remove("hit"), 1400);
	});
}

function cssEscape(value) {
	return String(value).replace(/["\\]/g, "\\$&");
}

function showEntryJson(entry) {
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

export function openEntryJson(entryId) {
	const entry = store.entries.find((item) => item.id === entryId);
	if (entry) showEntryJson(entry);
}

// Left sidebar: brand, quick actions, workspace + session list, connection state.
import { ctx } from "./context.js";
import { icon, piMark } from "./icons.js";
import { openMenu, openModal, toast } from "./overlays.js";
import { policyLabel, sessionTitle, store } from "./store.js";
import { $, el, formatStamp, formatTokens, relativeTime } from "./util.js";

export function initSidebar() {
	ctx.render.sidebar = renderSidebar;
	renderSidebar();
}

/** Sessions visible in the sidebar: fall back to the live session, then filter by the search box. */
function visibleSessions() {
	const query = store.ui.sessionQuery.trim().toLowerCase();
	const fallback =
		store.sessions.length === 0 && store.state.sessionId
			? [
					{
						id: store.state.sessionId,
						path: store.state.sessionFile ?? "",
						cwd: store.workspace.cwd,
						title: sessionTitle(),
						updatedAt: Date.now(),
						turns: 0,
						tokens: 0,
					},
				]
			: [];
	const sessions = store.sessions.length ? store.sessions : fallback;
	return sessions.filter((session) => !query || String(session.title).toLowerCase().includes(query));
}

export function renderSidebar() {
	const root = $("#sidebar");
	if (!root) return;
	const previousList = $(".session-list", root);
	const scrollTop = previousList ? previousList.scrollTop : 0;
	const sessions = visibleSessions();
	const query = store.ui.sessionQuery.trim();

	root.replaceChildren(
		el("div", { class: "brand" }, [
			el("span", { class: "brand-mark", html: piMark(26) }),
			el("span", { class: "brand-word", text: "pi" }),
			el("span", { class: "brand-meta" }, [
				el("span", { class: "brand-badge", text: "WEB" }),
				el("span", { class: "brand-tag", text: "WORKSPACE" }),
			]),
		]),
		el("button", { class: "new-session", type: "button", onclick: () => ctx.actions.newSession() }, [
			el("span", { html: icon("plus", 15) }),
			el("span", { text: "新会话" }),
			el("span", { class: "kbd", text: "Ctrl N" }),
		]),
		el("nav", { class: "nav" }, [
			navItem("message", "会话", store.sessions.length, true),
			navItem("book", "技能", store.commands.length, false, () => ctx.actions.openCommands()),
			navItem("puzzle", "插件", 0, false, (event) => ctx.actions.openPlugins(event.currentTarget)),
			navItem("dots", "更多", 0, false, (event) => ctx.actions.openMoreMenu(event.currentTarget)),
		]),
		renderSection(),
		el(
			"button",
			{
				class: "workspace-row",
				type: "button",
				title: `${store.workspace.cwd}\n点击浏览工作区文件`,
				onclick: () => void ctx.actions.openWorkspaceFiles(),
			},
			[
				el("span", { html: icon("folder", 15) }),
				el("span", { text: store.workspace.name || "工作区" }),
				el("span", { class: "badge", text: store.sessions.length ? `${store.sessions.length} 会话` : "本地" }),
			],
		),
		el(
			"div",
			{ class: "session-list" },
			sessions.length
				? sessions.map((session) => renderSession(session))
				: el("div", { class: "session-empty", text: query ? "没有匹配的会话" : "还没有会话。发送第一条消息后，pi 会在这里创建会话记录。" }),
		),
		el("div", { class: "side-foot" }, [
			el(
				"button",
				{
					class: `conn-pill${store.mode === "demo" ? " demo" : ""}`,
					type: "button",
					title: "连接详情",
					onclick: () => ctx.actions.openConnectionInfo(),
				},
				[el("i", { class: "dot" }), el("span", { text: store.mode === "demo" ? "演示模式 · 未连接 pi" : "已连接 pi" })],
			),
			el("button", { class: "side-action", type: "button", title: "设置", html: icon("settings", 15), onclick: () => ctx.actions.openSettings() }),
		]),
	);

	const list = $(".session-list", root);
	if (list) list.scrollTop = scrollTop;
}

function navItem(iconName, label, count, active, onClick) {
	return el(
		"button",
		{
			class: `nav-item${active ? " active" : ""}`,
			type: "button",
			onclick: onClick ?? (() => ctx.actions.showToast("当前已在会话列表", "info")),
		},
		[el("span", { html: icon(iconName, 15) }), el("span", { text: label }), count ? el("span", { class: "count", text: String(count) }) : null],
	);
}

function renderSection() {
	if (store.ui.sessionQueryActive) {
		const input = el("input", {
			class: "text-input",
			type: "text",
			value: store.ui.sessionQuery,
			placeholder: "搜索会话…",
			style: { height: "24px", fontSize: "11.5px", padding: "0 7px" },
			oninput: (event) => {
				store.ui.sessionQuery = event.target.value;
				const list = $("#sidebar .session-list");
				if (list) {
					const sessions = visibleSessions();
					list.replaceChildren(
						...sessions.map((session) => renderSession(session)),
						...(sessions.length ? [] : [el("div", { class: "session-empty", text: "没有匹配的会话" })]),
					);
				}
			},
			onkeydown: (event) => {
				if (event.key === "Escape") {
					store.ui.sessionQueryActive = false;
					store.ui.sessionQuery = "";
					renderSidebar();
				}
			},
			onblur: () => {
				if (!store.ui.sessionQuery) {
					store.ui.sessionQueryActive = false;
					renderSidebar();
				}
			},
		});
		setTimeout(() => input.focus(), 0);
		return el("div", { class: "side-section" }, [input]);
	}

	return el("div", { class: "side-section" }, [
		el("span", { class: "label", text: "工作区" }),
		el("button", {
			class: "side-action",
			type: "button",
			title: "显示全部工作区的会话",
			html: icon("layers", 14),
			onclick: (event) => ctx.actions.openScopeMenu(event.currentTarget),
		}),
		el("button", {
			class: "side-action",
			type: "button",
			title: "搜索会话",
			html: icon("search", 14),
			onclick: () => {
				store.ui.sessionQueryActive = true;
				renderSidebar();
			},
		}),
		el("button", {
			class: "side-action",
			type: "button",
			title: "刷新会话列表",
			html: icon("refresh", 14),
			onclick: () => ctx.actions.refreshSessions(),
		}),
	]);
}

function renderSession(session) {
	const active = session.id === store.state.sessionId;
	const disabled = store.mode === "demo" && !active;
	const item = el(
		"button",
		{
			class: `session-item${active ? " active" : ""}`,
			type: "button",
			title: `${session.title}\n${session.cwd || ""}\n${formatStamp(session.updatedAt)} · ${formatTokens(session.tokens)}`,
			style: disabled ? { opacity: "0.55" } : undefined,
			onclick: () => {
				if (disabled) {
					toast("演示模式只有当前会话可切换；连接真实 pi 后可打开历史会话。", "info");
					return;
				}
				if (!active) ctx.actions.switchSession(session.path);
			},
			oncontextmenu: (event) => {
				event.preventDefault();
				if (active) ctx.actions.openSessionMenu(event.currentTarget);
			},
		},
		[el("span", { class: "title", text: session.title || "新会话" }), el("span", { class: "time", text: relativeTime(session.updatedAt) })],
	);
	return item;
}

export function openSessionMenu(anchor) {
	openMenu(
		anchor,
		[
			{ label: "重命名会话", icon: "pencil", onClick: () => ctx.actions.renameSession() },
			{ label: "导出为 HTML", icon: "download", onClick: () => ctx.actions.exportHtml() },
			{ label: "压缩上下文", icon: "layers", onClick: () => ctx.actions.compact() },
			"separator",
			{ label: "会话详情", icon: "info", onClick: () => ctx.actions.openConnectionInfo() },
		],
		{ align: "right" },
	);
}

export function openConnectionInfo() {
	const state = store.state;
	const rows = [
		["连接", store.mode === "demo" ? "演示模式（未连接 pi）" : "已连接"],
		["可执行文件", store.binary || "—"],
		["工作区", store.workspace.cwd],
		["会话 ID", String(state.sessionId ?? "—")],
		["会话文件", String(state.sessionFile ?? store.sessionDir)],
		["模型", state.model ? `${state.model.name ?? state.model.id} (${state.model.provider})` : "未选择"],
		["思考等级", String(state.thinkingLevel ?? "—")],
		["消息数", String(state.messageCount ?? 0)],
	];
	openModal({
		title: "连接与会话",
		subtitle: store.mode === "demo" ? "没有找到可用的 pi 进程，界面正在使用脚本化演示数据。" : "通过 pi --mode rpc 驱动的本地会话。",
		width: 620,
		content: el("div", { class: "info-card" }, [
			...rows.map(([key, value]) =>
				el("div", { class: "info-row" }, [
					el("span", { class: "k", text: key }),
					el("span", { class: "v", text: value, title: value }),
					el("button", {
						class: "copy-mini",
						type: "button",
						title: "复制",
						html: icon("copy", 13),
						onclick: () => ctx.actions.copy(String(value)),
					}),
				]),
			),
			el("div", { class: "info-row" }, [
				el("span", { class: "k", text: "会话标题" }),
				el("span", { class: "v", text: sessionTitle() }),
			]),
		]),
	});
}


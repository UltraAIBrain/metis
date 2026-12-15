// User actions: session lifecycle, model/thinking selection, menus, dialogs.
import { api } from "./api.js";
import { clearDraft, focusComposer, insertText, openRawMessage, openSearch } from "./chat.js";
import { ctx } from "./context.js";
import { icon } from "./icons.js";
import { askText, confirmDialog, copyWithToast, openMenu, openModal, toast } from "./overlays.js";
import { openRailTab, openWorkspaceFiles, toggleRail } from "./rail.js";
import { openConnectionInfo, openSessionMenu } from "./sidebar.js";
import { applySnapshot, policyLabel, setPolicy, store } from "./store.js";
import { openEntryJson, revealInTrace } from "./trace.js";
import { el, formatNumber } from "./util.js";

const THINKING_LABELS = { off: "关闭", minimal: "极简", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最大" };

function toastError(error) {
	toast(error?.message ?? String(error), "error");
}

function applyServerSnapshot(payload) {
	if (payload && payload.state !== undefined) {
		applySnapshot({ ...payload, sessions: payload.sessions });
		ctx.render.all();
	}
}

export const actions = {
	showToast: (text, level = "info") => toast(text, level),
	copy: (text) => copyWithToast(text),

	setTab(tab) {
		store.ui.tab = tab === "trace" ? "trace" : "chat";
		ctx.render.tabs();
		ctx.render.allViews?.();
		if (store.ui.tab === "trace") ctx.render.trace();
		else ctx.render.transcript();
	},

	toggleRail,

	insertText(text) {
		insertText(text);
		focusComposer();
	},

	scrollToEntry(id) {
		this.setTab("chat");
		requestAnimationFrame(() => {
			const node = document.querySelector(`[data-entry-id="${String(id).replace(/"/g, "")}"]`);
			if (!node) return;
			node.scrollIntoView({ block: "center", behavior: "smooth" });
			node.animate(
				[
					{ background: "color-mix(in srgb, var(--accent) 10%, transparent)" },
					{ background: "transparent" },
				],
				{ duration: 1400, easing: "ease-out" },
			);
		});
	},

	revealInTrace,
	openEntryJson,
	openRawMessage,
	openSearch,
	openWorkspaceFiles,
	openConnectionInfo,
	openSessionMenu,

	async newSession() {
		try {
			const result = await api.newSession();
			clearDraft();
			applyServerSnapshot(result);
			toast("已创建新会话", "success");
			focusComposer();
		} catch (error) {
			toastError(error);
		}
	},

	async switchSession(path) {
		try {
			const result = await api.switchSession(path);
			applyServerSnapshot(result);
			ctx.render.trace();
			toast("已切换会话", "success");
		} catch (error) {
			toastError(error);
		}
	},

	async refreshSessions() {
		try {
			const result = await api.sessions(store.ui.scopeAll);
			store.sessions = result.sessions ?? [];
			ctx.render.sidebar();
			toast("会话列表已刷新", "info", 1600);
		} catch (error) {
			toastError(error);
		}
	},

	async renameSession() {
		const name = await askText({
			title: "重命名会话",
			label: "会话名称",
			value: store.state.sessionName ?? "",
			placeholder: "例如：SSE 改造 / 额度表索引",
		});
		if (!name) return;
		try {
			await api.renameSession(name);
			store.state = { ...store.state, sessionName: name };
			ctx.render.header();
			ctx.render.sidebar();
			toast("已重命名", "success");
		} catch (error) {
			toastError(error);
		}
	},

	async exportHtml() {
		try {
			const result = await api.exportHtml();
			if (result.path) {
				openModal({
					title: "会话已导出",
					subtitle: "HTML 文件由 pi 生成，已保存到会话目录的 exports 文件夹。",
					width: 620,
					content: el("pre", { class: "file-preview", text: result.path }),
					footer: [
						el("button", { class: "btn", type: "button", text: "复制路径", onclick: () => copyWithToast(result.path) }),
						result.file
							? el("a", {
									class: "btn primary",
									href: `/api/export/download?file=${encodeURIComponent(result.file)}`,
									text: "下载 HTML",
								})
							: null,
					],
				});
			} else {
				toast("导出完成", "success");
			}
		} catch (error) {
			toastError(error);
		}
	},

	async compact() {
		const ok = await confirmDialog({
			title: "压缩上下文",
			message: "pi 会把较早的对话总结成摘要并保留最近的消息，压缩后模型将只看到摘要。继续吗？",
			confirmLabel: "开始压缩",
		});
		if (!ok) return;
		toast("正在压缩上下文…", "info");
		try {
			await api.compact();
			toast("压缩完成", "success");
		} catch (error) {
			toastError(error);
		}
	},

	async clearQueue() {
		try {
			await api.clearQueue();
			store.queue = { steering: [], followUp: [] };
			ctx.render.composer();
			toast("已清空排队消息", "info");
		} catch (error) {
			toastError(error);
		}
	},

	async setModel(provider, modelId) {
		try {
			await api.setModel(provider, modelId);
			toast("模型已切换", "success", 1600);
		} catch (error) {
			toastError(error);
		}
	},

	async setThinking(level) {
		try {
			await api.setThinking(level);
			store.state = { ...store.state, thinkingLevel: level };
			ctx.render.composer();
			ctx.render.header();
		} catch (error) {
			toastError(error);
		}
	},

	async applyPolicy(policy) {
		setPolicy(policy);
		await api.setPolicy(policy).catch(() => {});
		ctx.render.header();
		ctx.render.composer();
		ctx.render.sidebar();
		const description =
			policy === "readonly"
				? "只读：要求模型不写入、不执行，终端已锁定"
				: policy === "plan"
					? "计划模式：要求模型先给方案再动手"
					: "完全权限：可直接读写与执行";
		toast(description, "info", 2000);
	},

	// ---------------------------------------------------------------- menus

	openModelMenu(anchor) {
		const groups = new Map();
		for (const model of store.models) {
			const provider = model.provider ?? "其他";
			if (!groups.has(provider)) groups.set(provider, []);
			groups.get(provider).push(model);
		}
		const current = store.state.model;
		const items = [];
		for (const [provider, models] of groups) {
			items.push({ label: provider, icon: "cpu", disabled: true });
			for (const model of models) {
				items.push({
					label: model.name ?? model.id,
					description: `${formatNumber(model.contextWindow ?? 0)} 上下文${model.reasoning ? " · 支持思考" : ""}`,
					checked: current?.id === model.id && current?.provider === model.provider,
					onClick: () => void this.setModel(model.provider, model.id),
				});
			}
		}
		items.push("separator", { label: "思考等级", icon: "sparkles", disabled: true });
		const levels = availableLevels(current);
		for (const level of levels) {
			items.push({
				label: THINKING_LABELS[level] ?? level,
				checked: store.state.thinkingLevel === level,
				onClick: () => void this.setThinking(level),
			});
		}
		openMenu(anchor, items, { up: true, align: "right", width: 300 });
	},

	openPolicyMenu(anchor) {
		const options = [
			{ value: "full", label: "完全权限", description: "直接读写文件、执行命令", icon: "lock" },
			{ value: "plan", label: "计划模式", description: "先给方案，确认后再执行", icon: "list" },
			{ value: "readonly", label: "只读模式", description: "只分析，不写入、不执行", icon: "eye" },
		];
		openMenu(
			anchor,
			options.map((option) => ({
				label: option.label,
				description: option.description,
				icon: option.icon,
				checked: store.policy === option.value,
				onClick: () => void this.applyPolicy(option.value),
			})),
			{ up: true, width: 260 },
		);
	},

	openPlusMenu(anchor) {
		openMenu(
			anchor,
			[
				{ label: "新建会话", icon: "plus", hint: "Ctrl N", onClick: () => void this.newSession() },
				{
					label: "附加图片",
					icon: "image",
					onClick: () => {
						const input = document.querySelector(".composer input[type=file]");
						input?.click();
					},
				},
				"separator",
				{ label: "文件浏览", icon: "folder", hint: "Ctrl P", onClick: () => void this.openWorkspaceFiles() },
				{ label: "终端", icon: "terminal", hint: "Ctrl `", onClick: () => openRailTab("terminal") },
				"separator",
				{ label: "压缩上下文", icon: "layers", onClick: () => void this.compact() },
				{ label: "清空队列", icon: "trash", onClick: () => void this.clearQueue() },
			],
			{ up: true, width: 250 },
		);
	},

	openChatMenu(anchor) {
		openMenu(
			anchor,
			[
				{ label: "搜索当前会话", icon: "search", onClick: () => this.openSearch() },
				{ label: "重命名会话", icon: "pencil", onClick: () => void this.renameSession() },
				{ label: "导出为 HTML", icon: "download", onClick: () => void this.exportHtml() },
				"separator",
				{ label: "压缩上下文", icon: "layers", onClick: () => void this.compact() },
				{ label: "清空排队消息", icon: "trash", onClick: () => void this.clearQueue() },
				"separator",
				{ label: "切换主题", icon: store.ui.theme === "dark" ? "sun" : "moon", onClick: () => this.toggleTheme() },
				{ label: "会话信息", icon: "info", onClick: () => this.openConnectionInfo() },
			],
			{ align: "right", width: 250 },
		);
	},

	openMoreMenu(anchor) {
		openMenu(
			anchor,
			[
				{ label: "文件浏览", icon: "folder", hint: "Ctrl P", onClick: () => void this.openWorkspaceFiles() },
				{ label: "终端", icon: "terminal", hint: "Ctrl `", onClick: () => openRailTab("terminal") },
				"separator",
				{ label: "技能与指令", icon: "book", onClick: () => this.openCommands() },
				{ label: "插件与能力", icon: "puzzle", onClick: () => this.openPlugins() },
				{ label: "设置", icon: "settings", onClick: () => this.openSettings() },
				"separator",
				{ label: "切换主题", icon: store.ui.theme === "dark" ? "sun" : "moon", onClick: () => this.toggleTheme() },
				{ label: "关于 pi web", icon: "info", onClick: () => this.openAbout() },
			],
			{ width: 250 },
		);
	},

	openScopeMenu(anchor) {
		openMenu(
			anchor,
			[
				{ label: "仅当前工作区", icon: "folder", checked: !store.ui.scopeAll, onClick: () => void this.setScope(false) },
				{ label: "全部工作区", icon: "layers", checked: Boolean(store.ui.scopeAll), onClick: () => void this.setScope(true) },
			],
			{ width: 220 },
		);
	},

	async setScope(all) {
		store.ui.scopeAll = all;
		localStorage.setItem("pi-web-scope", all ? "all" : "workspace");
		await this.refreshSessions();
	},

	// ---------------------------------------------------------------- dialogs

	openCommands() {
		const commands = store.commands ?? [];
		const content = el("div", { class: "palette-list", style: { maxHeight: "50vh" } });
		const items = commands.length
			? commands.map((command) =>
					el(
						"button",
						{
							class: "palette-item",
							type: "button",
							onclick: () => {
								this.insertText(`/${command.name} `);
								modal.close();
							},
						},
						[
							el("span", { html: icon(command.source === "skill" ? "book" : command.source === "extension" ? "puzzle" : "zap", 14) }),
							el("span", { class: "path", text: `/${command.name}`, style: { direction: "ltr" } }),
							el("span", { class: "hint", text: command.source ?? "" }),
						],
					),
				)
			: [el("div", { class: "palette-empty", text: "当前没有可用的技能或指令" })];
		content.append(...items);
		const modal = openModal({
			title: "技能与指令",
			subtitle: "选择后会插入到输入框，可继续补充参数",
			width: 620,
			content,
		});
	},

	openPlugins() {
		const tools = Array.isArray(store.state.tools) ? store.state.tools : [];
		const content = el("div", {}, [
			el("div", { class: "rail-section-head", text: "已加载工具" }),
			el(
				"div",
				{ class: "file-list" },
				tools.length
					? tools.map((tool) => {
							const name = typeof tool === "string" ? tool : tool.name;
							const description = typeof tool === "string" ? "" : tool.description ?? "";
							return el("div", { class: "file-row" }, [
								el("span", { html: icon("wrench", 14) }),
								el("span", { class: "name", text: name ?? "tool" }),
								el("span", { class: "size", text: String(description).slice(0, 40) }),
							]);
						})
					: [el("div", { class: "rail-empty", text: "pi 未在状态里暴露工具列表；技能与指令可在「技能」中查看。" })],
			),
			el("div", { class: "rail-section-head", style: { marginTop: "16px" }, text: "模型" }),
			el(
				"div",
				{ class: "file-list" },
				(store.models ?? []).map((model) =>
					el("div", { class: "file-row" }, [
						el("span", { html: icon("cpu", 14) }),
						el("span", { class: "name", text: `${model.provider}/${model.name ?? model.id}` }),
						el("span", { class: "size", text: model.reasoning ? "思考" : "文本" }),
					]),
				),
			),
			el("div", { class: "rail-section-head", style: { marginTop: "16px" }, text: "指令与技能" }),
			el(
				"div",
				{ class: "file-list" },
				(store.commands ?? []).map((command) =>
					el("div", { class: "file-row" }, [
						el("span", { html: icon("book", 14) }),
						el("span", { class: "name", text: `/${command.name}` }),
						el("span", { class: "size", text: command.source ?? "" }),
					]),
				),
			),
		]);
		openModal({ title: "插件与能力", subtitle: "来自当前 pi 会话的运行时清单", width: 720, content });
	},

	openSettings() {
		const body = el("div", {}, [
			el("div", { class: "rail-section-head", text: "外观" }),
			el("div", { class: "thinking-row", style: { padding: "0 0 10px" } }, [
				el("button", {
					class: `thinking-chip${store.ui.theme === "light" ? " active" : ""}`,
					type: "button",
					text: "浅色",
					onclick: () => {
						ctx.actions.setTheme("light");
						modal.close();
						this.openSettings();
					},
				}),
				el("button", {
					class: `thinking-chip${store.ui.theme === "dark" ? " active" : ""}`,
					type: "button",
					text: "深色",
					onclick: () => {
						ctx.actions.setTheme("dark");
						modal.close();
						this.openSettings();
					},
				}),
			]),
			el("div", { class: "rail-section-head", text: "运行策略" }),
			el("div", { class: "thinking-row", style: { padding: "0 0 10px" } },
				["full", "plan", "readonly"].map((value) =>
					el("button", {
						class: `thinking-chip${store.policy === value ? " active" : ""}`,
						type: "button",
						text: policyLabel(value),
						onclick: () => {
							void this.applyPolicy(value);
							modal.close();
						},
					}),
				),
			),
			el("div", { class: "rail-section-head", text: "诊断" }),
			el("div", { class: "info-card" }, [
				el("div", { class: "info-row" }, [el("span", { class: "k", text: "可执行" }), el("span", { class: "v", text: store.binary || "演示模式" })]),
				el("div", { class: "info-row" }, [el("span", { class: "k", text: "工作区" }), el("span", { class: "v", text: store.workspace.cwd })]),
				el("div", { class: "info-row" }, [el("span", { class: "k", text: "会话目录" }), el("span", { class: "v", text: store.sessionDir })]),
			]),
		]);
		const modal = openModal({
			title: "设置",
			width: 640,
			content: body,
			footer: [
				el("button", {
					class: "btn",
					type: "button",
					text: "复制诊断信息",
					onclick: () =>
						copyWithToast(
							JSON.stringify(
								{
									mode: store.mode,
									binary: store.binary,
									workspace: store.workspace,
									sessionDir: store.sessionDir,
									sessionId: store.state.sessionId,
									model: store.state.model,
									policy: store.policy,
								},
								null,
								2,
							),
							"诊断信息已复制",
						),
				}),
			],
		});
	},

	openMoreTools() {
		const tools = [
			{ icon: "download", label: "导出会话 HTML", onClick: () => void this.exportHtml() },
			{ icon: "layers", label: "压缩上下文", onClick: () => void this.compact() },
			{ icon: "book", label: "技能与指令", onClick: () => this.openCommands() },
			{ icon: "puzzle", label: "插件与能力", onClick: () => this.openPlugins() },
			{ icon: "chart", label: "会话统计", onClick: () => openRailTab("info") },
			{ icon: "settings", label: "设置", onClick: () => this.openSettings() },
			{ icon: "folder", label: "文件浏览", onClick: () => void this.openWorkspaceFiles() },
			{ icon: "terminal", label: "终端", onClick: () => openRailTab("terminal") },
		];
		const modal = openModal({
			title: "更多工具",
			subtitle: "常用操作与诊断入口",
			width: 640,
			content: el(
				"div",
				{ class: "quick-list", style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" } },
				tools.map((tool) =>
					el("button", {
						class: "quick-card",
						type: "button",
						onclick: () => {
							modal.close();
							tool.onClick();
						},
					}, [
						el("span", { class: "quick-tile tools", html: icon(tool.icon, 15) }),
						el("span", { class: "quick-text" }, [el("b", { text: tool.label })]),
					]),
				),
			),
		});
	},

	openAbout() {
		openModal({
			title: "pi web",
			subtitle: "为 pi coding agent 打造的本地工作台",
			width: 560,
			content: el("div", { class: "info-card" }, [
				infoLine("界面", "sessions · transcript · trajectory · tools"),
				infoLine("协议", "pi --mode rpc（JSONL over stdio）"),
				infoLine("服务", "Node 22 原生 HTTP + SSE，零运行时依赖"),
				infoLine("模式", store.mode === "demo" ? "演示模式（未连接 pi）" : "已连接真实 pi"),
			]),
		});
	},

	async toggleTheme() {
		this.setTheme(store.ui.theme === "dark" ? "light" : "dark");
	},

	setTheme(theme) {
		store.ui.theme = theme;
		document.documentElement.dataset.theme = theme;
		localStorage.setItem("pi-web-theme", theme);
	},
};

function availableLevels(model) {
	const map = model?.thinkingLevelMap;
	if (map && typeof map === "object") {
		const levels = Object.keys(map).filter((level) => map[level] !== null);
		if (levels.length) return levels;
	}
	return ["off", "low", "medium", "high"];
}

function infoLine(key, value) {
	return el("div", { class: "info-row" }, [el("span", { class: "k", text: key }), el("span", { class: "v", text: value, style: { fontFamily: "var(--font)" } })]);
}

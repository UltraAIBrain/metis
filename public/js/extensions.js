// Extension UI bridge: show pi extension dialogs and apply fire-and-forget updates.
import { api } from "./api.js";
import { setComposerText } from "./chat.js";
import { openModal, toast } from "./overlays.js";
import { store } from "./store.js";
import { el } from "./util.js";

const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const openDialogs = new Map();

function isDialog(request) {
	return Boolean(request && typeof request.id === "string" && DIALOG_METHODS.has(request.method));
}

function remember(request) {
	if (!store.extensionRequests.some((item) => item?.id === request.id)) store.extensionRequests.push(request);
}

function forget(id) {
	store.extensionRequests = store.extensionRequests.filter((item) => item?.id !== id);
}

/** Reconcile open dialogs with the pending requests in a server snapshot. */
function renderWidgets() {
	const dock = document.getElementById("dock");
	if (!dock) return;
	document.querySelectorAll(".extension-strip").forEach(node => node.remove());
	for (const below of [false, true]) {
		const list = (store.widgets ?? []).filter(item => item.below === below);
		const strip = el("div", { class: "extension-strip" }, list.map(item =>
			el("div", { title: item.key, text: item.text })));
		if (!below && store.recovery) {
			strip.append(el("span", { text: store.recovery }));
			if (store.canRetry) strip.append(el("button", {
				class: "btn", text: "重试", onclick: () => api.reconnect().catch(error => toast(error.message, "error")),
			}));
		}
		if (strip.childElementCount) below ? dock.after(strip) : dock.before(strip);
	}
}

export function syncExtensionRequests(requests) {
	renderWidgets();
	const list = Array.isArray(requests) ? requests : [];
	const pending = new Set(list.filter(isDialog).map((request) => request.id));
	for (const [id, close] of [...openDialogs]) {
		if (!pending.has(id)) close();
	}
	for (const request of list) {
		if (isDialog(request) && !openDialogs.has(request.id)) openDialog(request);
	}
}

export function handleExtensionUi(payload) {
	if (Number.isFinite(payload?.epoch) && payload.epoch !== store.epoch) return;
	if (Array.isArray(payload?.widgets)) {
		store.widgets = payload.widgets;
		renderWidgets();
		return;
	}
	const request = payload?.request;
	if (!request || typeof request.id !== "string") return;
	if (isDialog(request)) {
		if (!openDialogs.has(request.id)) openDialog(request);
		return;
	}
	if (request.method === "setTitle") {
		if (typeof request.title === "string") document.title = request.title;
	} else if (request.method === "set_editor_text") {
		if (typeof request.text === "string") setComposerText(request.text);
	} else if (request.method === "notify") {
		const level = request.notifyType === "error" ? "error" : request.notifyType === "warning" ? "warn" : "info";
		toast(String(request.message ?? ""), level);
	}
}

export function handleExtensionResolved(payload) {
	const id = payload?.id;
	if (typeof id !== "string") return;
	const close = openDialogs.get(id);
	if (close) close();
	forget(id);
}

function openDialog(request) {
	let settled = false;
	let modal = null;
	remember(request);

	const finish = (send) => {
		if (settled) return;
		settled = true;
		openDialogs.delete(request.id);
		forget(request.id);
		modal?.close();
		void send().catch((error) => toast(`扩展请求响应失败：${error.message}`, "error"));
	};
	const answer = (response) => finish(() => api.respondExtension({ id: request.id, ...response }));
	const cancel = () => finish(() => api.respondExtension({ id: request.id, cancelled: true }));
	// The server resolved the request (timeout, abort, session change): close without replying.
	const closeFromServer = () => {
		if (settled) return;
		settled = true;
		openDialogs.delete(request.id);
		modal?.close();
	};
	openDialogs.set(request.id, closeFromServer);

	const title = typeof request.title === "string" && request.title ? request.title : "pi 扩展请求";
	let content;
	let footer;
	let width = 520;
	let focusTarget = null;
	let focusToEnd = false;

	if (request.method === "select") {
		const options = Array.isArray(request.options) ? request.options : [];
		content = el(
			"div",
			{ class: "palette-list" },
			options.map((option) =>
				el("button", {
					class: "palette-item",
					type: "button",
					text: String(option),
					onclick: () => answer({ value: String(option) }),
				}),
			),
		);
		footer = [el("button", { class: "btn ghost", type: "button", text: "取消", onclick: cancel })];
	} else if (request.method === "confirm") {
		content = el("p", { class: "confirm-text", text: String(request.message ?? "") });
		footer = [
			el("button", { class: "btn ghost", type: "button", text: "取消", onclick: () => answer({ confirmed: false }) }),
			el("button", { class: "btn primary", type: "button", text: "确认", onclick: () => answer({ confirmed: true }) }),
		];
		width = 440;
	} else if (request.method === "input") {
		const input = el("input", {
			class: "text-input",
			type: "text",
			value: "",
			placeholder: typeof request.placeholder === "string" ? request.placeholder : "",
		});
		input.addEventListener("keydown", (event) => {
			if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
				event.preventDefault();
				answer({ value: input.value });
			}
		});
		focusTarget = input;
		content = el("label", { class: "field" }, [input]);
		footer = [
			el("button", { class: "btn ghost", type: "button", text: "取消", onclick: cancel }),
			el("button", { class: "btn primary", type: "button", text: "确定", onclick: () => answer({ value: input.value }) }),
		];
		width = 460;
	} else {
		const area = el("textarea", {
			class: "text-input extension-editor",
			rows: "10",
			spellcheck: "false",
		});
		area.value = typeof request.prefill === "string" ? request.prefill : "";
		focusTarget = area;
		focusToEnd = true;
		content = el("label", { class: "field" }, [area]);
		footer = [
			el("button", { class: "btn ghost", type: "button", text: "取消", onclick: cancel }),
			el("button", { class: "btn primary", type: "button", text: "确定", onclick: () => answer({ value: area.value }) }),
		];
		width = 640;
	}

	const timeoutHint =
		typeof request.timeout === "number" && request.timeout > 0
			? `pi 扩展请求 · ${Math.round(request.timeout / 1000)} 秒后自动处理`
			: "pi 扩展请求";
	modal = openModal({
		title,
		subtitle: timeoutHint,
		content,
		footer,
		width,
		onClose: () => {
			// Escape/backdrop/X counts as a cancellation unless we already answered.
			cancel();
		},
	});
	if (focusTarget) {
		setTimeout(() => {
			focusTarget.focus();
			if (focusToEnd) focusTarget.selectionStart = focusTarget.selectionEnd = focusTarget.value.length;
		}, 30);
	}
}

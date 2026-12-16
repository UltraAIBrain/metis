// Floating UI: toasts, modal dialogs, anchored menus, inline prompts.
import { icon } from "./icons.js";
import { $, copyText, el } from "./util.js";

let toastHost = null;
let modalHost = null;

export function initOverlays() {
	toastHost = $("#toasts");
	modalHost = $("#overlays");
	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape") {
			closeTopMenu();
			closeTopModal();
		}
	});
}

export function toast(message, level = "info", timeout = 3200) {
	if (!toastHost) return;
	const node = el("div", { class: `toast ${level}` }, [
		el("span", { class: "toast-icon", html: icon(level === "error" ? "alert" : level === "warn" ? "alert" : "check-circle", 15) }),
		el("span", { class: "toast-text", text: message }),
	]);
	toastHost.append(node);
	requestAnimationFrame(() => node.classList.add("in"));
	const timer = setTimeout(() => {
		node.classList.remove("in");
		setTimeout(() => node.remove(), 220);
	}, timeout);
	node.addEventListener("click", () => {
		clearTimeout(timer);
		node.remove();
	});
}

// ------------------------------------------------------------------ menus

let currentMenu = null;

export function closeTopMenu() {
	if (!currentMenu) return;
	currentMenu.node.remove();
	document.removeEventListener("mousedown", currentMenu.onOutside, true);
	currentMenu = null;
}

export function openMenu(anchor, items, options = {}) {
	closeTopMenu();
	const node = el("div", { class: "menu", role: "menu" });
	const rect = anchor.getBoundingClientRect();
	const width = options.width ?? 248;

	for (const item of items) {
		if (item === "separator") {
			node.append(el("div", { class: "menu-sep" }));
			continue;
		}
		const row = el("button", {
			class: `menu-item${item.danger ? " danger" : ""}${item.checked ? " checked" : ""}`,
			type: "button",
			disabled: item.disabled || false,
			onclick: () => {
				if (item.disabled) return;
				closeTopMenu();
				item.onClick?.();
			},
		}, [
			el("span", { class: "menu-icon", html: item.icon ? icon(item.icon, 15) : item.checked ? icon("check", 15) : "" }),
			el("span", { class: "menu-label" }, [el("span", { text: item.label }), item.description ? el("small", { text: item.description }) : null]),
			item.hint ? el("span", { class: "menu-hint", text: item.hint }) : null,
		]);
		node.append(row);
	}

	node.style.width = `${width}px`;
	document.body.append(node);
	const menuRect = node.getBoundingClientRect();
	let left = options.align === "right" ? rect.right - menuRect.width : rect.left;
	let top = options.up ? rect.top - menuRect.height - 8 : rect.bottom + 8;
	left = Math.max(8, Math.min(left, window.innerWidth - menuRect.width - 8));
	if (top + menuRect.height > window.innerHeight - 8) top = rect.top - menuRect.height - 8;
	top = Math.max(8, top);
	node.style.left = `${left}px`;
	node.style.top = `${top}px`;
	node.classList.add("in");

	const onOutside = (event) => {
		if (!node.contains(event.target) && !anchor.contains(event.target)) closeTopMenu();
	};
	setTimeout(() => document.addEventListener("mousedown", onOutside, true), 0);
	currentMenu = { node, onOutside };
	return node;
}

// ------------------------------------------------------------------ modal

const modalStack = [];

export function openModal({ title, subtitle, content, footer, width = 560, onClose, className = "" }) {
	const panel = el("div", { class: `modal ${className}`.trim() }, [
		el("header", { class: "modal-head" }, [
			el("div", { class: "modal-titles" }, [
				el("h2", { text: title }),
				subtitle ? el("p", { text: subtitle }) : null,
			]),
			el("button", { class: "icon-btn", type: "button", title: "关闭", html: icon("x", 16), onclick: () => close() }),
		]),
		el("div", { class: "modal-body" }, content),
		footer ? el("footer", { class: "modal-foot" }, footer) : null,
	]);
	panel.style.width = `${width}px`;

	const backdrop = el("div", { class: "modal-backdrop" }, [panel]);
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		const index = modalStack.indexOf(entry);
		if (index >= 0) modalStack.splice(index, 1);
		backdrop.remove();
		onClose?.();
	};
	const entry = { backdrop, close };
	backdrop.addEventListener("mousedown", (event) => {
		if (event.target === backdrop) close();
	});
	modalHost.append(backdrop);
	modalStack.push(entry);
	requestAnimationFrame(() => backdrop.classList.add("in"));
	return { close, panel, body: panel.querySelector(".modal-body") };
}

export function closeTopModal() {
	const top = modalStack.at(-1);
	if (!top) return false;
	top.close();
	return true;
}

export function confirmDialog({ title, message, confirmLabel = "确定", danger = false }) {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		const { close } = openModal({
			title,
			content: el("p", { class: "confirm-text", text: message }),
			width: 420,
			footer: [
				el("button", {
					class: "btn ghost",
					type: "button",
					text: "取消",
					onclick: () => {
						finish(false);
						close();
					},
				}),
				el("button", {
					class: `btn ${danger ? "danger" : "primary"}`,
					type: "button",
					text: confirmLabel,
					onclick: () => {
						finish(true);
						close();
					},
				}),
			],
			onClose: () => finish(false),
		});
	});
}

export function askText({ title, label, value = "", placeholder = "", confirmLabel = "保存" }) {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (next) => {
			if (settled) return;
			settled = true;
			resolve(next);
		};
		const input = el("input", { class: "text-input", type: "text", value, placeholder });
		const submit = () => {
			const next = input.value.trim();
			finish(next || null);
			close();
		};
		const { close } = openModal({
			title,
			content: el("label", { class: "field" }, [label ? el("span", { text: label }) : null, input]),
			width: 440,
			footer: [
				el("button", {
					class: "btn ghost",
					type: "button",
					text: "取消",
					onclick: () => {
						finish(null);
						close();
					},
				}),
				el("button", { class: "btn primary", type: "button", text: confirmLabel, onclick: submit }),
			],
			onClose: () => finish(null),
		});
		setTimeout(() => {
			input.focus();
			input.select();
		}, 30);
		input.addEventListener("keydown", (event) => {
			if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) submit();
		});
	});
}

export function copyWithToast(text, label = "已复制") {
	void copyText(text).then((ok) => toast(ok ? label : "复制失败", ok ? "success" : "error"));
}

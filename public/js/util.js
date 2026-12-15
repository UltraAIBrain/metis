// Tiny shared utilities: DOM helpers, formatting, relative time.

export function el(tag, attrs = {}, children = []) {
	const node = document.createElement(tag);
	for (const [key, value] of Object.entries(attrs)) {
		if (value === undefined || value === null || value === false) continue;
		if (key === "class") node.className = value;
		else if (key === "html") node.innerHTML = value;
		else if (key === "text") node.textContent = value;
		else if (key === "dataset") Object.assign(node.dataset, value);
		else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
		else if (key === "style" && typeof value === "object") Object.assign(node.style, value);
		else node.setAttribute(key, value === true ? "" : String(value));
	}
	for (const child of [].concat(children)) {
		if (child === null || child === undefined || child === false) continue;
		node.append(child instanceof Node ? child : document.createTextNode(String(child)));
	}
	return node;
}

export const $ = (selector, root = document) => root.querySelector(selector);

/** Normalized comparison key for filesystem paths (Windows-style case folding, slash unified). */
export function pathKey(value) {
	return String(value ?? "")
		.replace(/\\/g, "/")
		.replace(/\/+$/, "")
		.replace(/\/{2,}/g, "/")
		.toLowerCase();
}

export function escapeHtml(text) {
	return String(text ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

export function formatNumber(value) {
	const number = Number(value) || 0;
	if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(1)}M`;
	if (number >= 10_000) return `${(number / 1000).toFixed(1)}K`;
	if (number >= 1000) return `${(number / 1000).toFixed(2)}K`;
	return String(Math.round(number));
}

export function formatPercent(value) {
	const number = Number(value) || 0;
	if (number >= 10) return `${Math.round(number)}%`;
	return `${Number(number.toFixed(1))}%`;
}

export function formatTokens(value) {
	const number = Number(value) || 0;
	if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(2)}M tok`;
	if (number >= 1000) return `${(number / 1000).toFixed(1)}K tok`;
	return `${Math.round(number)} tok`;
}

export function formatDuration(ms, style = "chat") {
	const value = Math.max(0, Number(ms) || 0);
	if (style === "tool" && value < 1000) return `${Math.max(1, Math.round(value))} 毫秒`;
	if (value < 1000) return `${Math.max(0.1, value / 1000).toFixed(1)} 秒`;
	if (value < 60_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)} 秒`;
	const minutes = Math.floor(value / 60_000);
	const seconds = Math.round((value % 60_000) / 1000);
	return `${minutes} 分 ${seconds} 秒`;
}

export function formatClock(value) {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return "";
	return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

export function formatStamp(value) {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return "";
	const now = new Date();
	const sameDay = date.toDateString() === now.toDateString();
	const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
	if (sameDay) return time;
	const month = date.getMonth() + 1;
	const day = date.getDate();
	return `${month} 月 ${day} 日 ${time}`;
}

export function relativeTime(value) {
	const then = new Date(value).getTime();
	if (!then) return "";
	const diff = Date.now() - then;
	const minute = 60_000;
	const hour = 60 * minute;
	const day = 24 * hour;
	if (diff < minute) return "刚刚";
	if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`;
	if (diff < day) return `${Math.floor(diff / hour)} 小时前`;
	if (diff < 30 * day) return `${Math.floor(diff / day)} 天前`;
	if (diff < 365 * day) return `${Math.floor(diff / (30 * day))} 个月`;
	return `${Math.floor(diff / (365 * day))} 年`;
}

export function debounce(fn, delay = 120) {
	let timer = null;
	const wrapped = (...args) => {
		clearTimeout(timer);
		timer = setTimeout(() => fn(...args), delay);
	};
	wrapped.cancel = () => clearTimeout(timer);
	return wrapped;
}

export async function copyText(text) {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		const area = document.createElement("textarea");
		area.value = text;
		area.style.position = "fixed";
		area.style.opacity = "0";
		document.body.append(area);
		area.select();
		const ok = document.execCommand("copy");
		area.remove();
		return ok;
	}
}

export function bytes(size) {
	const value = Number(size) || 0;
	if (value < 1024) return `${value} B`;
	if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
	return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function basename(path) {
	const parts = String(path ?? "").split(/[\\/]/).filter(Boolean);
	return parts.at(-1) ?? "";
}

export function dirname(path) {
	const parts = String(path ?? "").split(/[\\/]/).filter(Boolean);
	parts.pop();
	return parts.join("/");
}

export function extension(path) {
	const name = basename(path);
	const index = name.lastIndexOf(".");
	return index > 0 ? name.slice(index + 1).toLowerCase() : "";
}

export function isNearBottom(node, threshold = 90) {
	if (!node) return true;
	return node.scrollHeight - node.scrollTop - node.clientHeight < threshold;
}

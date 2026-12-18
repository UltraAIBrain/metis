// HTTP + SSE client for the local pi web server.

export const workerId = new URLSearchParams(location.search).get("worker");
export function scoped(path) {
	return workerId ? path + (path.includes("?") ? "&" : "?") + "worker=" + encodeURIComponent(workerId) : path;
}

async function request(path, options = {}) {
	path = scoped(path);
	const response = await fetch(path, {
		headers: { "content-type": "application/json" },
		...options,
	});
	const text = await response.text();
	let payload = null;
	try {
		payload = text ? JSON.parse(text) : null;
	} catch {
		throw new Error(text.slice(0, 200) || `HTTP ${response.status}`);
	}
	if (!response.ok || payload?.ok === false) {
		throw new Error(payload?.error ?? `HTTP ${response.status}`);
	}
	return payload;
}

const searches = new Map();

export const api = {
	resources: () => request("/api/resources"),
	workers: body => request("/api/workers", body ? { method: "POST", body: JSON.stringify(body) } : {}),
	reconnect: () => request("/api/reconnect", { method: "POST", body: "{}" }),
	bootstrap: () => request("/api/bootstrap"),
	refresh: () => request("/api/bootstrap", { method: "POST", body: "{}" }),
	prompt: (body) => request("/api/prompt", { method: "POST", body: JSON.stringify(body) }),
	abort: () => request("/api/abort", { method: "POST", body: "{}" }),
	clearQueue: () => request("/api/queue/clear", { method: "POST", body: "{}" }),
	setModel: (provider, modelId) =>
		request("/api/model", { method: "POST", body: JSON.stringify({ provider, modelId }) }),
	setThinking: (level) => request("/api/thinking", { method: "POST", body: JSON.stringify({ level }) }),
	newSession: (workspace, name) => request("/api/session/new", { method: "POST", body: JSON.stringify({ workspace, name }) }),
	addWorkspace: (path) => request("/api/workspaces", { method: "POST", body: JSON.stringify({ path }) }),
	removeWorkspace: (path) => request("/api/workspaces/remove", { method: "POST", body: JSON.stringify({ path }) }),
	renameWorkspace: (path, name) => request("/api/workspaces/rename", { method: "POST", body: JSON.stringify({ path, name }) }),
	revealPath: (path) => request("/api/workspaces/reveal", { method: "POST", body: JSON.stringify({ path }) }),
	switchSession: (path) => request("/api/session/switch", { method: "POST", body: JSON.stringify({ path }) }),
	forkSession: () => request("/api/session/fork", { method: "POST", body: "{}" }),
	preferences: (body) => request("/api/preferences", { method: "POST", body: JSON.stringify(body) }),
	history: (trash) => request("/api/history?trash=" + Number(trash)),
	changeHistory: (paths, restore) => request("/api/session/" + (restore ? "restore" : "delete"), {
		method: "POST", body: JSON.stringify({ paths }),
	}),
	renameSession: (name) => request("/api/session/rename", { method: "POST", body: JSON.stringify({ name }) }),
	compact: () => request("/api/compact", { method: "POST", body: "{}" }),
	exportHtml: () => request("/api/export", { method: "POST", body: "{}" }),
	setPolicy: (policy, cwd) => request("/api/policy", { method: "POST", body: JSON.stringify({ policy, cwd }) }),
	respondExtension: (body) => request("/api/extension/respond", { method: "POST", body: JSON.stringify(body) }),
	files: (path) => request(`/api/files?path=${encodeURIComponent(path ?? ".")}`),
	searchFiles: async (query, cursor = "", source = "tree") => {
		searches.get(source)?.abort();
		const controller = new AbortController();
		searches.set(source, controller);
		try {
			return await request("/api/files/search?" + new URLSearchParams({ q: query, cursor }), { signal: controller.signal });
		} finally {
			if (searches.get(source) === controller) searches.delete(source);
		}
	},
	fileContent: (path) => request(`/api/files/content?path=${encodeURIComponent(path)}`),
	browseFolders: (path) => request(`/api/fs/browse${path ? `?path=${encodeURIComponent(path)}` : ""}`),
	terminalSession: (cwd) => request("/api/terminal/session", { method: "POST", body: JSON.stringify({ cwd: cwd ?? "" }) }),
	terminalInterrupt: (sessionId) => request("/api/terminal/interrupt", { method: "POST", body: JSON.stringify({ sessionId }) }),
	terminalClose: (sessionId) => request("/api/terminal/close", { method: "POST", body: JSON.stringify({ sessionId }) }),
	terminalComplete: (sessionId, line, cursor) =>
		request(`/api/terminal/complete?${new URLSearchParams({ sessionId: sessionId ?? "", line, cursor: String(cursor) }).toString()}`),
	log: () => request("/api/log"),
};

export function connectEvents(handlers = {}) {
	let source = null;
	let retry = 0;
	let closed = false;

	const open = () => {
		source = new EventSource(scoped("/api/events"));
		source.addEventListener("open", () => {
			retry = 0;
			handlers.onOpen?.();
		});
		source.addEventListener("snapshot", (event) => {
			handlers.onSnapshot?.(JSON.parse(event.data));
		});
		source.addEventListener("agent", (event) => {
			handlers.onAgent?.(JSON.parse(event.data));
		});
		source.addEventListener("metrics", (event) => {
			handlers.onMetrics?.(JSON.parse(event.data));
		});
		source.addEventListener("notice", (event) => {
			handlers.onNotice?.(JSON.parse(event.data));
		});
		source.addEventListener("extension_ui", (event) => {
			handlers.onExtensionUi?.(JSON.parse(event.data));
		});
		source.addEventListener("extension_ui_resolved", (event) => {
			handlers.onExtensionResolved?.(JSON.parse(event.data));
		});
		source.onerror = async () => {
			source?.close();
			if (closed) return;
			if (workerId) {
				try {
					const response = await fetch(scoped("/api/bootstrap"));
					if (response.status === 410) {
						closed = true;
						handlers.onDisconnect?.();
						handlers.onNotice?.({ level: "info", text: "并行会话已关闭，请返回主窗口。" });
						return;
					}
				} catch { /* reconnect when the network returns */ }
			}
			retry = Math.min(retry + 1, 6);
			handlers.onDisconnect?.(retry);
			setTimeout(open, Math.min(1000 * 2 ** retry, 8000));
		};
	};

	open();
	return {
		close() {
			closed = true;
			source?.close();
		},
	};
}

export async function runTerminal(command, sessionId, { onStart, onOutput, onExit } = {}) {
	const response = await fetch(scoped("/api/terminal"), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ command, sessionId: sessionId ?? "" }),
	});
	if (!response.ok) {
		let message = `HTTP ${response.status}`;
		try {
			const payload = await response.json();
			message = payload.error ?? message;
		} catch {
			// ignore
		}
		throw new Error(message);
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		let index = buffer.indexOf("\n");
		while (index >= 0) {
			const line = buffer.slice(0, index);
			buffer = buffer.slice(index + 1);
			if (line.trim()) {
				let record = null;
				try {
					record = JSON.parse(line);
				} catch {
					index = buffer.indexOf("\n");
					continue;
				}
				if (record.type === "start") onStart?.(record);
				else if (record.type === "out") onOutput?.(record.text, record.stream);
				else if (record.type === "exit") onExit?.(record);
			}
			index = buffer.indexOf("\n");
		}
	}
}

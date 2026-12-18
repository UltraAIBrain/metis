import { updateBlocks, resultText } from "../public/js/stream.js";
import type { PiRecord } from "./pi-bridge.ts";

type Data = Record<string, unknown>;

export class RunState {
	private toolChars: number;
	constructor(toolChars: number) { this.toolChars = toolChars; }

	live = { blocks: [] as unknown[], startedAt: 0, source: null as unknown };
	tools = new Map<string, Data>();
	queue: Data = { steering: [], followUp: [] };
	widgets = new Map<string, Data>();

	update(record: PiRecord, entries: unknown[]) {
		const message = record.message as Data | undefined;
		const id = String(record.toolCallId ?? "");
		switch (record.type) {
			case "agent_start":
				this.tools.clear();
				this.live = { blocks: [], startedAt: Date.now(), source: null };
				break;
			case "message_start":
				if (message?.role === "assistant") this.live = { blocks: [], startedAt: Date.now(), source: message };
				if (message?.role === "user") this.append(entries, message);
				break;
			case "message_update":
				updateBlocks(this.live, record.assistantMessageEvent);
				break;
			case "message_end":
				if (message?.role === "assistant") {
					this.append(entries, message);
					this.live = { blocks: [], startedAt: 0, source: null };
				}
				break;
			case "tool_execution_start":
				this.tools.set(id, { status: "running", name: record.toolName, args: record.args, output: "" });
				break;
			case "tool_execution_update":
				this.tools.set(id, { ...this.tools.get(id), output: resultText(record.partialResult).slice(-this.toolChars) });
				break;
			case "tool_execution_end":
				this.tools.set(id, { ...this.tools.get(id), status: "done", output: resultText(record.result).slice(-this.toolChars),
					isError: !!record.isError, durationMs: record.durationMs });
				break;
			case "queue_update":
				this.queue = { steering: record.steering ?? [], followUp: record.followUp ?? [] };
				break;
			case "agent_settled":
				this.tools.clear();
				this.live = { blocks: [], startedAt: 0, source: null };
				this.queue = { steering: [], followUp: [] };
		}
	}

	private append(entries: unknown[], message: Data) {
		entries.push({ type: "message", id: "stream-" + entries.length, timestamp: new Date().toISOString(), message });
	}

	widget(record: PiRecord) {
		const status = record.method === "setStatus";
		const key = String(status ? record.statusKey : record.widgetKey);
		const id = record.method + ":" + key;
		const lines = status ? [record.statusText] : record.widgetLines;
		this.widgets.delete(id);
		if (!Array.isArray(lines)) return;
		const text = lines.filter(line => typeof line === "string").join("\n").slice(0, 8192);
		if (!text) return;
		if (this.widgets.size >= 32) this.widgets.delete(this.widgets.keys().next().value!);
		this.widgets.set(id, { key, text, below: status || record.widgetPlacement === "belowEditor" });
	}
}

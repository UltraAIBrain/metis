// Shared by the RPC snapshot and the browser event stream.
function liveBlock(live, index, type) {
	const blocks = live.blocks;
	while (blocks.length <= index) blocks.push(null);
	if (!blocks[index] || blocks[index].type !== type) {
		blocks[index] = type === "thinking" ? { type, thinking: "" } : type === "text" ? { type, text: "" } : { type, partial: "" };
	}
	return blocks[index];
}

export function updateBlocks(live, event) {
	if (!event) return;
	const index = typeof event.contentIndex === "number" ? event.contentIndex : 0;
	if (!Number.isInteger(index) || index < 0 || index > 10000) return;
	switch (event.type) {
		case "start":
			break;
		case "thinking_start":
			live.blocks[index] = { type: "thinking", thinking: "" };
			break;
		case "thinking_delta": {
			const block = liveBlock(live, index, "thinking");
			block.thinking += event.delta ?? "";
			break;
		}
		case "thinking_end": {
			const block = liveBlock(live, index, "thinking");
			block.thinking = event.content ?? block.thinking;
			break;
		}
		case "text_start":
			live.blocks[index] = { type: "text", text: "" };
			break;
		case "text_delta": {
			const block = liveBlock(live, index, "text");
			block.text += event.delta ?? "";
			break;
		}
		case "text_end": {
			const block = liveBlock(live, index, "text");
			block.text = event.content ?? block.text;
			break;
		}
		case "toolcall_start":
			live.blocks[index] = { type: "toolCall", id: event.id, name: event.toolName, arguments: {}, partial: "" };
			break;
		case "toolcall_delta": {
			const block = liveBlock(live, index, "toolCall");
			block.partial = (block.partial ?? "") + (event.delta ?? "");
			break;
		}
		case "toolcall_end": {
			live.blocks[index] = { type: "toolCall", ...(event.toolCall ?? {}) };
			break;
		}
		case "done":
		case "error":
			if (event.message) live.source = event.message;
			break;
		default:
			break;
	}
}

export function resultText(result) {
	if (!result) return "";
	if (typeof result === "string") return result;
	const content = result.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((block) => (block?.type === "text" ? block.text : block?.type === "image" ? "[图片]" : ""))
			.filter(Boolean)
			.join("\n");
	}
	return "";
}

import { api, scoped } from "./api.js";

const host = document.querySelector("main");
const label = document.querySelector("header span");
const button = document.querySelector("button");
const endpoint = scoped("/api/terminal/pty");

async function setup() {
	const { workspace, policy } = await api.bootstrap();
	if (!workspace.cwd || policy === "readonly") throw Error("请先选择工作区，并确认当前策略允许执行命令。");
	const [{ Terminal }, { FitAddon }] = await Promise.all([
		import("/vendor/xterm.mjs"), import("/vendor/fit.mjs"),
	]).catch(() => { throw Error("交互终端需要可选依赖，请在项目目录运行 npm ci 后刷新。"); });
	label.textContent = workspace.cwd + " · 本机 shell，关闭页面将结束进程";
	button.disabled = false;
	button.onclick = async () => {
		const controller = new AbortController();
		const term = new Terminal({ cursorBlink: true, fontSize: 15, theme: { background: "#142023" }, scrollback: 5000 });
		const fit = new FitAddon();
		term.loadAddon(fit);
		term.open(host);
		fit.fit();
		term.focus();
		const observer = new ResizeObserver(() => fit.fit());
		observer.observe(host);
		button.textContent = "结束终端";
		button.onclick = () => controller.abort();
		const post = async body => {
			const res = await fetch(endpoint, {
				method: "POST", headers: { "content-type": "application/json" },
				body: JSON.stringify(body), signal: controller.signal,
			});
			if (!res.ok) throw Error((await res.json()).error);
			return res;
		};
		let failure;
		try {
			const res = await post({ cwd: workspace.cwd, cols: term.cols, rows: term.rows });
			let buffer = "";
			for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
				buffer += chunk;
				const lines = buffer.split("\n");
				buffer = lines.pop();
				for (const line of lines) {
					if (!line) continue;
					const { data, id } = JSON.parse(line);
					if (id) {
						let tail = Promise.resolve();
						const send = payload => {
							tail = tail.then(() => post({ id, ...payload })).catch(error => {
								failure ??= error;
								controller.abort();
							});
						};
						term.onData(data => send({ data }));
						term.onResize(send);
					} else term.write(data);
				}
			}
		} catch (error) {
			if (!controller.signal.aborted) failure = error;
		} finally {
			controller.abort();
			observer.disconnect();
			term.dispose();
			label.textContent = failure?.message ?? "终端已结束";
			button.textContent = "重新加载";
			button.onclick = () => location.reload();
		}
	};
}

setup().catch(error => { label.textContent = error.message; });

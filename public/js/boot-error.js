// Surface boot-time module errors instead of leaving a blank shell.
// Kept in its own file so index.html can be served under a strict CSP.
(function () {
	const report = (message, detail) => {
		try {
			let host = document.getElementById("bootError");
			if (!host) {
				host = document.createElement("pre");
				host.id = "bootError";
				host.style.cssText =
					"position:fixed;left:12px;right:12px;bottom:12px;z-index:9999;max-height:42vh;overflow:auto;background:#2b1013;color:#ffd7d9;font:12px/1.6 ui-monospace,Consolas,monospace;padding:12px;border-radius:10px;white-space:pre-wrap;box-shadow:0 18px 48px rgba(0,0,0,.35)";
				document.body.appendChild(host);
			}
			host.textContent += `${message}\n${detail || ""}\n\n`;
		} catch {}
	};
	window.addEventListener("error", (event) => {
		if (event.target && event.target.tagName === "SCRIPT") return report("脚本加载失败", event.target.src);
		report(event.message, `${event.filename || ""}:${event.lineno || 0}:${event.colno || 0}`);
	});
	window.addEventListener("unhandledrejection", (event) => {
		report("未处理的 Promise 异常", String((event.reason && (event.reason.stack || event.reason.message)) || event.reason));
	});
})();

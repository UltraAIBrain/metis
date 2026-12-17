// Apply the saved appearance before the first paint so a dark-theme user never sees a light flash.
// A classic script in <head> rather than an inline one, so the strict CSP (no inline scripts) still
// holds. The storage keys and bounds mirror store.js / app.js, which remain the source of truth.
(function () {
	try {
		const theme = new URLSearchParams(location.search).get("theme");
		if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;
		else if (localStorage.getItem("pi-web-theme") === "dark") document.documentElement.dataset.theme = "dark";
		const saved = localStorage.getItem("pi-web-font-scale-v4");
		const legacy = saved === null ? Number(localStorage.getItem("pi-web-font-scale-v3")) : 0;
		const scale = saved === null ? (legacy === 1.2 ? 1 : legacy) : Number(saved);
		if (scale >= 0.8 && scale <= 1.5) document.documentElement.style.setProperty("--ui-scale", String(scale));
		const width = Number(localStorage.getItem("pi-web-sidebar-width"));
		if (Number.isFinite(width) && width >= 240) document.documentElement.style.setProperty("--sidebar-width", `${Math.min(width, 560)}px`);
	} catch {
		// storage unavailable (private mode, blocked): app.js applies its defaults
	}
})();

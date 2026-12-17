export const floatingSidebar = matchMedia("(max-width: 880px)");
export const floatingRail = matchMedia("(max-width: 1100px)");

let desktopSidebarOpen = true;

export function syncFloatingPanels() {
	const sidebar = document.querySelector("#sidebar");
	const left = floatingSidebar.matches && !sidebar.classList.contains("hidden");
	const right = floatingRail.matches && document.querySelector("#railToggle").getAttribute("aria-expanded") === "true";
	document.querySelector("#panelShade").hidden = !(left || right);
	document.querySelector("#main").inert = left || right;
	sidebar.inert = right;
}

export function setSidebarOpen(open) {
	if (!floatingSidebar.matches) desktopSidebarOpen = open;
	document.querySelector("#sidebar").classList.toggle("hidden", !open);
	document.querySelector("#sidebarToggle").setAttribute("aria-expanded", String(open));
	syncFloatingPanels();
}

export function closeFloatingSidebar() {
	if (floatingSidebar.matches) setSidebarOpen(false);
}

export function syncSidebar() {
	setSidebarOpen(!floatingSidebar.matches && desktopSidebarOpen);
}

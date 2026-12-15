// Inline icon set (stroke based, 24x24 grid) so the app needs no icon dependency.

const PATHS = {
	plus: '<path d="M12 5v14M5 12h14"/>',
	"arrow-up": '<path d="M12 19V5M5 12l7-7 7 7"/>',
	"arrow-left": '<path d="M19 12H5M12 19l-7-7 7-7"/>',
	"arrow-down": '<path d="M12 5v14M19 12l-7 7-7-7"/>',
	stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2.5" fill="currentColor" stroke="none"/>',
	"chevron-down": '<path d="m6 9 6 6 6-6"/>',
	"chevron-up": '<path d="m6 15 6-6 6 6"/>',
	"chevron-right": '<path d="m9 18 6-6-6-6"/>',
	"chevron-left": '<path d="m15 18-6-6 6-6"/>',
	search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.3-3.3"/>',
	refresh: '<path d="M20.5 12a8.5 8.5 0 1 1-2.6-6.1"/><path d="M20.5 4.5V10h-5.5"/>',
	dots: '<circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
	"panel-right": '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M15 4v16"/>',
	"panel-left": '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M9 4v16"/>',
	columns: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M9 4v16M15 4v16"/>',
	folder: '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.2l2 2.2h7.8A2.5 2.5 0 0 1 21 9.7v7.8A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5z"/>',
	"folder-open": '<path d="M3 8V6a2 2 0 0 1 2-2h3.4l2 2.2H19a2 2 0 0 1 2 2V9"/><path d="M3.5 9h17l-2 9.2a2 2 0 0 1-2 1.6H5.6a2 2 0 0 1-2-1.6z"/>',
	terminal: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="m7.5 9.5 3 2.7-3 2.7M13 15h4"/>',
	globe: '<circle cx="12" cy="12" r="9"/><path d="M3.2 12h17.6"/><path d="M12 3a15 15 0 0 1 0 18 15 15 0 0 1 0-18z"/>',
	grid: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6"/>',
	copy: '<rect x="8.5" y="8.5" width="12" height="12" rx="2.4"/><path d="M15.5 8.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2h2.5"/>',
	check: '<path d="m20 6.5-11 11-5-5"/>',
	"check-circle": '<circle cx="12" cy="12" r="9"/><path d="m8 12.2 2.7 2.7L16.2 9"/>',
	pencil: '<path d="M12 20h9"/><path d="M16.6 3.6a2.2 2.2 0 0 1 3.1 3.1L7.4 19 3 20l1-4.4z"/>',
	share: '<circle cx="18" cy="5.5" r="2.6"/><circle cx="6" cy="12" r="2.6"/><circle cx="18" cy="18.5" r="2.6"/><path d="m8.3 10.8 7.4-4M8.3 13.2l7.4 4"/>',
	"thumbs-up": '<path d="M7 10.5V21"/><path d="M14.6 3.4a2.6 2.6 0 0 1 3.1 3.4L16.8 10h4.1a2 2 0 0 1 2 2.4l-1.2 6.4a2 2 0 0 1-2 1.6H7V10l4.3-5.5a2 2 0 0 1 3.3-1.1z"/>',
	"thumbs-down": '<path d="M17 13.5V3"/><path d="M9.4 20.6a2.6 2.6 0 0 1-3.1-3.4L7.2 14H3.1a2 2 0 0 1-2-2.4L2.3 5.2a2 2 0 0 1 2-1.6H17v10l-4.3 5.5a2 2 0 0 1-3.3 1.5z"/>',
	code: '<path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/>',
	puzzle: '<path d="M10 4.5a2 2 0 1 1 4 0V6h3.5A1.5 1.5 0 0 1 19 7.5V11h1.5a2 2 0 1 1 0 4H19v3.5A1.5 1.5 0 0 1 17.5 20H14v-1.5a2 2 0 1 0-4 0V20H6.5A1.5 1.5 0 0 1 5 18.5V15H3.5a2 2 0 1 1 0-4H5V7.5A1.5 1.5 0 0 1 6.5 6H10z"/>',
	clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5.4l3.4 2"/>',
	book: '<path d="M4 19.2A2.8 2.8 0 0 1 6.8 16.4H20"/><path d="M6.8 2H20v20H6.8A2.8 2.8 0 0 1 4 19.2V4.8A2.8 2.8 0 0 1 6.8 2z"/>',
	settings: '<circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2v.2a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-2.9-1.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3 15a2 2 0 1 1 0-4h.2a1.7 1.7 0 0 0 1.2-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 10 4.1V4a2 2 0 1 1 4 0v.2a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1A1.7 1.7 0 0 0 20.9 11H21a2 2 0 1 1 0 4z"/>',
	x: '<path d="M18 6 6 18M6 6l12 12"/>',
	image: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.8" cy="9.8" r="1.6"/><path d="m21 15.5-4.5-4.5L5.5 20"/>',
	file: '<path d="M14 2.5H6.5a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V8z"/><path d="M14 2.5V8h5.5"/>',
	"file-code": '<path d="M14 2.5H6.5a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V8z"/><path d="M14 2.5V8h5.5"/><path d="m10 12.5-2 2 2 2M14 12.5l2 2-2 2"/>',
	external: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6"/><path d="M10 14 21 3"/>',
	sparkles: '<path d="M12 3.2 13.8 8 18.6 9.8 13.8 11.6 12 16.4 10.2 11.6 5.4 9.8 10.2 8z"/><path d="M18.5 15.5l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z"/>',
	alert: '<path d="M10.3 3.6 2.6 17a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 3.6a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 16.5h.01"/>',
	trash: '<path d="M3 6h18"/><path d="M8 6V4.2A1.2 1.2 0 0 1 9.2 3h5.6A1.2 1.2 0 0 1 16 4.2V6"/><path d="M19 6l-1 14a2 2 0 0 1-2 1.9H8A2 2 0 0 1 6 20L5 6"/>',
	sun: '<circle cx="12" cy="12" r="4.2"/><path d="M12 2v2.2M12 19.8V22M4.2 4.2 5.8 5.8M18.2 18.2l1.6 1.6M2 12h2.2M19.8 12H22M4.2 19.8l1.6-1.6M18.2 5.8l1.6-1.6"/>',
	moon: '<path d="M20.8 13.2A8.6 8.6 0 1 1 10.8 3.2a6.8 6.8 0 0 0 10 10z"/>',
	cpu: '<rect x="6" y="6" width="12" height="12" rx="2.2"/><rect x="9.6" y="9.6" width="4.8" height="4.8" rx="1"/><path d="M9 2.5V6M15 2.5V6M9 18v3.5M15 18v3.5M2.5 9H6M2.5 15H6M18 9h3.5M18 15h3.5"/>',
	wrench: '<path d="M15.2 7.6a3.8 3.8 0 0 0 5 5L21 21H14l-4.8-7.4"/><path d="M9.2 13.6 3 7.4A4.8 4.8 0 0 1 9.8 1l3.6 3.6"/>',
	message: '<path d="M21 14.5a2.5 2.5 0 0 1-2.5 2.5H8l-4 4V5.5A2.5 2.5 0 0 1 6.5 3h12A2.5 2.5 0 0 1 21 5.5z"/>',
	layers: '<path d="m12 2.8 8.6 4.7L12 12.2 3.4 7.5z"/><path d="m3.4 12.2 8.6 4.7 8.6-4.7"/><path d="m3.4 16.9 8.6 4.7 8.6-4.7"/>',
	chart: '<path d="M3.5 3.5v17h17"/><path d="m7.5 15 3.5-3.6 2.8 2.4 5.2-6"/>',
	lock: '<rect x="4" y="10.5" width="16" height="10" rx="2.2"/><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5"/>',
	play: '<path d="m8 4.8 11 7.2-11 7.2z"/>',
	eye: '<path d="M2.2 12S5.8 5.4 12 5.4 21.8 12 21.8 12 18.2 18.6 12 18.6 2.2 12 2.2 12z"/><circle cx="12" cy="12" r="2.8"/>',
	download: '<path d="M12 3.5v11.5"/><path d="m7.5 11 4.5 4 4.5-4"/><path d="M4 20.5h16"/>',
	"git-branch": '<circle cx="6" cy="4" r="2.2"/><circle cx="6" cy="20" r="2.2"/><circle cx="18" cy="7" r="2.2"/><path d="M6 6.2v11.6"/><path d="M18 9.2v1.4a4 4 0 0 1-4 4H8"/>',
	"circle-dot": '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="2.6" fill="currentColor" stroke="none"/>',
	zap: '<path d="M13.5 2 4 13.5h6.2L10.5 22 20 10.5h-6.2z"/>',
	gauge: '<path d="M12 13.5 15.5 10"/><path d="M3.4 19a9.2 9.2 0 1 1 17.2 0"/>',
	command: '<path d="M8.5 4.5A2.5 2.5 0 1 0 6 7h12a2.5 2.5 0 1 0-2.5-2.5V19a2.5 2.5 0 1 0 2.5-2.5H6a2.5 2.5 0 1 0 2.5 2.5z"/>',
	"corner-down-left": '<path d="M9 10 4 15l5 5"/><path d="M20 4v7a4 4 0 0 1-4 4H4"/>',
	list: '<path d="M8.5 6h12M8.5 12h12M8.5 18h12"/><path d="M3.6 6h.01M3.6 12h.01M3.6 18h.01"/>',
	filter: '<path d="M3.5 5h17l-6.6 7.8v6.4l-3.8 1.8v-8.2z"/>',
	maximize: '<path d="M8 3.5H4.5A1 1 0 0 0 3.5 4.5V8M16 3.5h3.5a1 1 0 0 1 1 1V8M8 20.5H4.5a1 1 0 0 1-1-1V16M16 20.5h3.5a1 1 0 0 0 1-1V16"/>',
	"rotate-cw": '<path d="M20.5 5.5v5h-5"/><path d="M20.2 10.5a8.6 8.6 0 1 0-2.4 8.6"/>',
	info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.8h.01"/>',
};

export function icon(name, size = 16, className = "") {
	const body = PATHS[name] ?? PATHS["circle-dot"];
	return `<svg class="icon ${className}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

export function iconEl(name, size = 16, className = "") {
	const template = document.createElement("template");
	template.innerHTML = icon(name, size, className).trim();
	return template.content.firstElementChild;
}

export function piMark(size = 28) {
	return `<svg viewBox="0 0 32 32" width="${size}" height="${size}" aria-hidden="true">
		<rect x="1" y="1" width="30" height="30" rx="9" fill="currentColor"/>
		<path d="M8 11.5h16" stroke="#fff" stroke-width="2.6" stroke-linecap="round" fill="none"/>
		<path d="M12.6 11.5v10.2M19.4 11.5v7.8c0 2.2 1.3 3 2.9 3" stroke="#fff" stroke-width="2.6" stroke-linecap="round" fill="none"/>
	</svg>`;
}

/**
 * Two-tone workspace folder: closed has a flat tabbed silhouette with a fold seam,
 * open flares out with a lifted front flap and a stronger fill.
 */
export function folderGlyph(open, size = 19) {
	if (open) {
		return `<svg class="icon folder-glyph open" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" aria-hidden="true">
			<path d="M3.1 7.4A2.4 2.4 0 0 1 5.5 5h3.25c.62 0 1.2.24 1.64.66l1.25 1.24h6.56A2.4 2.4 0 0 1 20.6 9.3v1.35H3.1z" fill="currentColor" fill-opacity=".34"/>
			<path d="M3.1 7.4A2.4 2.4 0 0 1 5.5 5h3.25c.62 0 1.2.24 1.64.66l1.25 1.24h6.56A2.4 2.4 0 0 1 20.6 9.3v1.35H3.1z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>
			<path d="M5.7 10.65h14.45a1.55 1.55 0 0 1 1.5 1.94l-1.45 5.3a2.6 2.6 0 0 1-2.5 1.93H5.5a2.4 2.4 0 0 1-2.4-2.4v-5.27a1.5 1.5 0 0 1 1.5-1.5z" fill="currentColor" fill-opacity=".22"/>
			<path d="M5.7 10.65h14.45a1.55 1.55 0 0 1 1.5 1.94l-1.45 5.3a2.6 2.6 0 0 1-2.5 1.93H5.5a2.4 2.4 0 0 1-2.4-2.4v-5.27a1.5 1.5 0 0 1 1.5-1.5z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>
		</svg>`;
	}
	return `<svg class="icon folder-glyph closed" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" aria-hidden="true">
		<path d="M3.1 7A2.4 2.4 0 0 1 5.5 4.6h3.3c.64 0 1.25.25 1.7.7l1.15 1.15h6.85a2.4 2.4 0 0 1 2.4 2.4v8.05a2.4 2.4 0 0 1-2.4 2.4H5.5a2.4 2.4 0 0 1-2.4-2.4z" fill="currentColor" fill-opacity=".14"/>
		<path d="M3.1 7A2.4 2.4 0 0 1 5.5 4.6h3.3c.64 0 1.25.25 1.7.7l1.15 1.15h6.85a2.4 2.4 0 0 1 2.4 2.4v8.05a2.4 2.4 0 0 1-2.4 2.4H5.5a2.4 2.4 0 0 1-2.4-2.4z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>
		<path d="M3.7 9.45h16.6" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" opacity=".5"/>
	</svg>`;
}

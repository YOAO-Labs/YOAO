export const WORKBENCH_SELECT_CURSOR_SVG = [
  `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">`,
  `<path d="M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z" fill="#111318" stroke="#ffffff" stroke-width="1.6" stroke-linejoin="round"/>`,
  `</svg>`,
].join("");

export const WORKBENCH_CROSSHAIR_CURSOR_SVG = [
  `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20">`,
  `<g stroke="#0b0d12" stroke-width="2.6" stroke-linecap="round">`,
  `<line x1="10" y1="2" x2="10" y2="7.2"/>`,
  `<line x1="10" y1="12.8" x2="10" y2="18"/>`,
  `<line x1="2" y1="10" x2="7.2" y2="10"/>`,
  `<line x1="12.8" y1="10" x2="18" y2="10"/>`,
  `</g>`,
  `<g stroke="#ffffff" stroke-width="1.2" stroke-linecap="round">`,
  `<line x1="10" y1="2" x2="10" y2="7.2"/>`,
  `<line x1="10" y1="12.8" x2="10" y2="18"/>`,
  `<line x1="2" y1="10" x2="7.2" y2="10"/>`,
  `<line x1="12.8" y1="10" x2="18" y2="10"/>`,
  `</g>`,
  `</svg>`,
].join("");

export const WORKBENCH_SELECT_CURSOR = `url("data:image/svg+xml,${encodeURIComponent(WORKBENCH_SELECT_CURSOR_SVG)}") 4 4, default`;

export const WORKBENCH_CROSSHAIR_CURSOR = `url("data:image/svg+xml,${encodeURIComponent(WORKBENCH_CROSSHAIR_CURSOR_SVG)}") 10 10, crosshair`;

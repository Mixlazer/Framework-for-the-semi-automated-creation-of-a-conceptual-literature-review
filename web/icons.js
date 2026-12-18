const paths = {
  help:'<circle cx="12" cy="12" r="9.5"/><path d="M9 9a3 3 0 1 1 4.7 2.45c-1.1.7-1.7 1.05-1.7 2.55M12 17h.01"/>',
  logo:'<path d="M5 12h14M12 5v14m-5-5-2-2 2-2m7-3-2-2-2 2m7 3 2 2-2 2m-7 3 2 2 2-2"/>',
  gear:'<circle cx="12" cy="12" r="3"/><path d="M9.8 3.6h4.4l.5 2.4 2 .9 2.1-.9 2.1 3.6-1.6 1.7v2.2l1.6 1.6-2.1 3.6-2.1-.8-2 .9-.5 2.2H9.8l-.5-2.2-2-.9-2.1.8-2.1-3.6 1.6-1.6v-2.2L3.1 9.6l2.1-3.6 2.1.9 2-.9z"/>',
  search:'<circle cx="10.8" cy="10.8" r="5.6"/><path d="m15 15 4.5 4.5"/>',
  check:'<path d="m5 12 4 4L19 6"/>', cross:'<path d="m6 6 12 12M18 6 6 18"/>',
  clock:'<circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/>', external:'<path d="M14 4h6v6m0-6-9 9m8-1v7H5V5h7"/>',
  link:'<path d="M9 15l6-6m-7 9-1 1a3.5 3.5 0 0 1-5-5l4-4a3.5 3.5 0 0 1 4.7-.3m2.6 4.6a3.5 3.5 0 0 0 4.7-.3l4-4a3.5 3.5 0 0 0-5-5l-1 1"/>',
  left:'<path d="m14 6-6 6 6 6"/>', right:'<path d="m10 6 6 6-6 6"/>', down:'<path d="m6 10 6 6 6-6"/>',
  up:'<path d="m6 14 6-6 6 6"/>', plus:'<path d="M12 5v14M5 12h14"/>', minus:'<path d="M5 12h14"/>',
  layers:'<path d="m3 8 9-5 9 5-9 5zm0 4 9 5 9-5m-18 4 9 5 9-5"/>',
  journal:'<path d="M4 5h16v14H4zm4 4h8m-8 3h8m-8 3h5"/>',
  undo:'<path d="m8 7-4 4 4 4m-4-4h11a4 4 0 1 1 0 8h-4"/>',
  moon:'<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4 8.6 8.6 0 1 0 20 14.5z"/>',
  sun:'<circle cx="12" cy="12" r="4"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10 2 2m0-14-2 2M5 19l2-2"/>',
  folder:'<path d="M3 6h7l2 2h9v12H3z"/>',
  graph:'<circle cx="5" cy="12" r="2"/><circle cx="18" cy="5" r="2"/><circle cx="18" cy="19" r="2"/><path d="m7 11 9-5M7 13l9 5m2-11v10"/>',
  copy:'<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M5 16H4a1 1 0 0 1-1-1V5a2 2 0 0 1 2-2h10a1 1 0 0 1 1 1v1"/>',
  file:'<path d="M7 3h7l4 4v14H6V3zm7 0v5h4M9 12h6m-6 4h6"/>',
  download:'<path d="M12 3v12m-5-5 5 5 5-5M5 16v4h14v-4"/>',
  refresh:'<path d="M4 11a8 8 0 1 1 2 6m-2-2v3h4m12-7v-4h-4"/>',
  spark:'<path d="M12 3c1 5 4 8 9 9-5 1-8 4-9 9-1-5-4-8-9-9 5-1 8-4 9-9z"/>',
  info:'<circle cx="12" cy="12" r="8"/><path d="M12 11v5m0-8h.01"/>',
};

export function icon(name, size=20) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ""}</svg>`;
}

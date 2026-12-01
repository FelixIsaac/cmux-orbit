// Crisp 1.5px monochrome vector icon set — zero emojis in UI chrome.
const PATHS = {
  orbit: `<circle cx="12" cy="12" r="7.5" stroke-dasharray="36 11" stroke-linecap="round"/><circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none"/><circle cx="17.5" cy="6.8" r="1.4" fill="var(--accent)" stroke="none"/>`,
  plus: `<path d="M12 5v14M5 12h14"/>`,
  search: `<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>`,
  inbox: `<path d="M4 13V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v7"/><path d="M4 13h4.5l1.5 2.5h4l1.5-2.5H20v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-5Z"/>`,
  relay: `<path d="M7 17 17 7M9 7h8v8"/>`,
  swap: `<path d="M16 3l4 4-4 4"/><path d="M20 7H4"/><path d="M8 21l-4-4 4-4"/><path d="M4 17h16"/>`,
  vault: `<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>`,
  sessions: `<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>`,
  doc: `<path d="M6 3h8l4 4v14a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z"/><path d="M14 3v4h4"/><path d="M8 12h8M8 16h5"/>`,
  git: `<circle cx="6" cy="6" r="2.2"/><circle cx="18" cy="8" r="2.2"/><circle cx="6" cy="18" r="2.2"/><path d="M6 8.2v7.6"/><path d="M18 10.2c0 3.8-4 4.8-12 4.8"/>`,
  terminal: `<path d="m5 8 4 4-4 4"/><path d="M12 16h7"/>`,
  globe: `<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/><path d="M12 3.5a12.5 12.5 0 0 1 0 17 12.5 12.5 0 0 1 0-17Z"/>`,
  sliders: `<path d="M4 7h10M18 7h2"/><circle cx="16" cy="7" r="2"/><path d="M4 17h4M12 17h8"/><circle cx="10" cy="17" r="2"/>`,
  back: `<path d="m15 6-6 6 6 6"/>`,
  chevronDown: `<path d="m6 9 6 6 6-6"/>`,
  chevronRight: `<path d="m9 6 6 6-6 6"/>`,
  check: `<path d="m5 12.5 4.2 4.2L19 7"/>`,
  x: `<path d="M18 6 6 18M6 6l12 12"/>`,
  copy: `<rect x="9" y="9" width="10" height="10" rx="1.5"/><path d="M6 15H5a1.5 1.5 0 0 1-1.5-1.5v-8A1.5 1.5 0 0 1 5 4h8a1.5 1.5 0 0 1 1.5 1.5V6"/>`,
  share: `<path d="M12 3v12"/><path d="m8 7 4-4 4 4"/><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/>`,
  paperclip: `<path d="m16.5 6.5-7.8 7.8a2.5 2.5 0 1 0 3.5 3.5l8.2-8.2a4 4 0 1 0-5.7-5.7L6.2 12.4a5.5 5.5 0 1 0 7.8 7.8l7-7"/>`,
  send: `<path d="M12 19V5"/><path d="m6 11 6-6 6 6"/>`,
  stop: `<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/>`,
  sun: `<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2.5 12h2M19.5 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>`,
  moon: `<path d="M20 14.5A8 8 0 1 1 9.5 4a6.3 6.3 0 0 0 10.5 10.5Z"/>`,
  coffee: `<path d="M5 8h11v6a4 4 0 0 1-4 4H9a4 4 0 0 1-4-4V8Z"/><path d="M16 9h2a2 2 0 0 1 0 4h-2"/><path d="M8 4v1.5M12 4v1.5"/>`,
  refresh: `<path d="M20 11a8 8 0 1 0-2 5.3"/><path d="M20 4v7h-7"/>`,
  pin: `<path d="M12 17v5"/><path d="M7 4h10l-1 5 2 3H6l2-3-1-5Z"/>`,
  trash: `<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M7 7l1 13h8l1-13"/>`,
  folder: `<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.3l1.7 2h9A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5v-11Z"/>`,
  external: `<path d="M14 4h6v6"/><path d="M10 14 20 4"/><path d="M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5"/>`,
  bell: `<path d="M18 15H6c1.2-1.2 1.8-3 1.8-5a4.2 4.2 0 1 1 8.4 0c0 2 .6 3.8 1.8 5Z"/><path d="M10 18a2 2 0 0 0 4 0"/>`,
  reply: `<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5V20"/>`,
  cpu: `<rect x="7" y="7" width="10" height="10" rx="1.5"/><path d="M10 4v3M14 4v3M10 17v3M14 17v3M4 10h3M4 14h3M17 10h3M17 14h3"/>`,
  play: `<path d="M7 5.5v13l11-6.5-11-6.5Z"/>`,
  sleep: `<path d="M4 7h6l-6 6h6"/><path d="M13 11h7l-7 7h7"/>`,
  shield: `<path d="M12 3 4.5 6.2v5.4c0 4.6 3.2 8.7 7.5 9.9 4.3-1.2 7.5-5.3 7.5-9.9V6.2L12 3Z"/><path d="m9.5 12 1.8 1.8 3.5-3.6"/>`,
  activity: `<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>`,
};

export function icon(name, size = 16, cls = "") {
  const body = PATHS[name] || PATHS.doc;
  const classAttr = cls ? ` class="ic ${cls}"` : ` class="ic"`;
  return `<svg${classAttr} width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

export const PROVIDER_META = {
  claude: { label: "Claude", abbr: "CL" },
  codex: { label: "Codex", abbr: "CX" },
  antigravity: { label: "Antigravity", abbr: "AG" },
  grok: { label: "Grok", abbr: "GK" },
  pi: { label: "Pi", abbr: "PI" },
  markdown: { label: "Markdown", abbr: "MD" },
  browser: { label: "Browser", abbr: "WB" },
  shell: { label: "Shell", abbr: "SH" },
};

export function providerLabel(kind) {
  const k = String(kind || "shell").toLowerCase();
  return (PROVIDER_META[k] || PROVIDER_META.shell).label;
}

export function providerAbbr(kind) {
  const k = String(kind || "shell").toLowerCase();
  return (PROVIDER_META[k] || PROVIDER_META.shell).abbr;
}

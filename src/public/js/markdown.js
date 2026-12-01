import { icon } from "./icons.js";

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatRelativeTime(input) {
  if (!input) return "";
  let ms = typeof input === "number" ? (input < 1e12 ? input * 1000 : input) : Date.parse(input);
  if (!Number.isFinite(ms)) return "";
  const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diff < 12) return "now";
  if (diff < 60) return `${diff}s`;
  const mins = Math.floor(diff / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  return `${days}d`;
}

export function shortPath(p) {
  if (!p) return "";
  return String(p).replace(/^\/Users\/[^/]+/, "~");
}

function slugifyHeading(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 64) || "section";
}

export function extractHeadings(md) {
  const headings = [];
  const seen = new Map();
  const lines = String(md || "").split("\n");
  let inCode = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (/^```/.test(trimmed)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const m = trimmed.match(/^(#{1,3})\s+(.+?)(?:\s+#+)?$/);
    if (!m) continue;
    const level = m[1].length;
    const text = m[2].replace(/[*_`~]/g, "").trim();
    let slug = slugifyHeading(text);
    const count = seen.get(slug) || 0;
    seen.set(slug, count + 1);
    if (count > 0) slug = `${slug}-${count}`;
    headings.push({ level, text, id: `doc-${slug}` });
  }
  return headings;
}

const IMAGE_PATH_RE = /(\/Users\/[^\s"'`<>()]+?\.(?:png|jpe?g|gif|webp|svg))/gi;
const LOCAL_FILE_RE = /(?:^|[\s(])((?:~\/|\/Users\/|[a-zA-Z0-9._-]+\/)[a-zA-Z0-9._\/-]+\.(?:md|mdx|ts|tsx|js|jsx|json|css|html|py|swift|go|rs|sh|yaml|yml|toml|txt|sql))/g;

let markedConfigured = false;
function ensureMarked() {
  if (markedConfigured || typeof window.marked === "undefined") return;
  markedConfigured = true;
  if (typeof window.marked.setOptions === "function") {
    window.marked.setOptions({
      gfm: true,
      breaks: true,
    });
  }
}

function sanitizeRenderedHtml(html) {
  const tpl = document.createElement("template");
  tpl.innerHTML = html;

  const disallowed = tpl.content.querySelectorAll("script, iframe, object, embed, style, form");
  disallowed.forEach((el) => el.remove());

  const all = tpl.content.querySelectorAll("*");
  for (const el of all) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim().toLowerCase();
      if (name.startsWith("on")) {
        el.removeAttribute(attr.name);
      } else if ((name === "href" || name === "src") && (val.startsWith("javascript:") || val.startsWith("vbscript:"))) {
        el.removeAttribute(attr.name);
      }
    }
    if (el.tagName === "A") {
      const href = el.getAttribute("href") || "";
      if (/^https?:\/\//i.test(href)) {
        el.setAttribute("target", "_blank");
        el.setAttribute("rel", "noopener noreferrer");
      }
    }
  }
  return tpl;
}

const MAX_MD_CACHE = 160;
const mdCache = new Map();

export function renderMarkdown(rawText, { addHeadingIds = false, linkifyFiles = true } = {}) {
  if (!rawText) return "";
  ensureMarked();

  const src = String(rawText);
  const canCache = src.length <= 24_000;
  const cacheKey = canCache ? `${addHeadingIds ? 1 : 0}:${linkifyFiles ? 1 : 0}:${src}` : "";
  if (canCache && mdCache.has(cacheKey)) {
    const cached = mdCache.get(cacheKey);
    mdCache.delete(cacheKey);
    mdCache.set(cacheKey, cached);
    return cached;
  }

  let processed = src;
  // Render absolute local image references neatly via /api/media
  processed = processed.replace(IMAGE_PATH_RE, (full) => {
    if (full.includes("/api/media")) return full;
    return `![image](/api/media?path=${encodeURIComponent(full)})`;
  });

  let html = "";
  try {
    if (typeof window.marked?.parse === "function") {
      html = window.marked.parse(processed);
    } else if (typeof window.marked === "function") {
      html = window.marked(processed);
    } else {
      html = `<p>${escapeHtml(processed).replace(/\n/g, "<br>")}</p>`;
    }
  } catch {
    html = `<pre>${escapeHtml(processed)}</pre>`;
  }

  const tpl = sanitizeRenderedHtml(html);

  // Enhance headings with stable IDs for Docs TOC
  if (addHeadingIds) {
    const seen = new Map();
    tpl.content.querySelectorAll("h1, h2, h3").forEach((h) => {
      let slug = slugifyHeading(h.textContent || "");
      const count = seen.get(slug) || 0;
      seen.set(slug, count + 1);
      if (count > 0) slug = `${slug}-${count}`;
      h.id = `doc-${slug}`;
    });
  }

  // Enhance code blocks with subtle language label + copy button
  tpl.content.querySelectorAll("pre").forEach((pre) => {
    const code = pre.querySelector("code");
    if (!code) return;
    const langMatch = (code.className || "").match(/language-([a-zA-Z0-9_+-]+)/);
    const lang = langMatch ? langMatch[1] : "";
    const wrap = document.createElement("div");
    wrap.className = "md-code-block";

    const bar = document.createElement("div");
    bar.className = "md-code-bar";
    bar.innerHTML = `<span class="md-code-lang">${escapeHtml(lang || "code")}</span><button type="button" class="md-code-copy" data-copy-code>${icon("copy", 13)}<span>Copy</span></button>`;

    pre.parentNode.insertBefore(wrap, pre);
    wrap.appendChild(bar);
    wrap.appendChild(pre);
  });

  // Wrap Markdown tables in a scrollable container so multi-column tables never collapse on narrow phones
  tpl.content.querySelectorAll("table").forEach((table) => {
    if (table.parentNode?.classList?.contains("md-table-wrap")) return;
    const wrap = document.createElement("div");
    wrap.className = "md-table-wrap";
    table.parentNode.insertBefore(wrap, table);
    wrap.appendChild(table);
  });

  // Enhance inline code file paths into clickable file links
  if (linkifyFiles) {
    tpl.content.querySelectorAll("code").forEach((code) => {
      if (code.closest("pre")) return;
      const txt = (code.textContent || "").trim();
      if (/^(?:~\/|\/Users\/|[a-zA-Z0-9._-]+\/)[a-zA-Z0-9._\/-]+\.(?:md|mdx|ts|tsx|js|jsx|json|css|html|py|swift|go|rs|sh|yaml|yml|toml|txt|sql)(?::\d+(?::\d+)?)?$/.test(txt)) {
        const cleanFile = txt.replace(/:\d+(?::\d+)?$/, "");
        code.classList.add("md-file-ref");
        code.dataset.openFile = cleanFile;
        code.setAttribute("role", "button");
        code.setAttribute("tabindex", "0");
        code.setAttribute("title", `Open ${cleanFile}`);
      }
    });
  }

  // Enhance images for lightbox preview
  tpl.content.querySelectorAll("img").forEach((img) => {
    img.classList.add("md-inline-img");
    img.setAttribute("loading", "lazy");
    img.dataset.lightboxSrc = img.getAttribute("src") || "";
  });

  const div = document.createElement("div");
  div.appendChild(tpl.content);
  const out = div.innerHTML;
  if (canCache) {
    mdCache.set(cacheKey, out);
    if (mdCache.size > MAX_MD_CACHE) {
      const oldestKey = mdCache.keys().next().value;
      if (oldestKey !== undefined) mdCache.delete(oldestKey);
    }
  }
  return out;
}

export function extractInlineFileMentions(text) {
  const out = new Set();
  const s = String(text || "");
  let m;
  LOCAL_FILE_RE.lastIndex = 0;
  while ((m = LOCAL_FILE_RE.exec(s)) !== null) {
    if (m[1]) out.add(m[1]);
  }
  return Array.from(out);
}

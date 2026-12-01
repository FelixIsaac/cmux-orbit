import { apiAction, apiGet, ensureCookieSession, getAuthStatus, initAuthFromUrl, logoutOrbit, OrbitSocket, uploadFile } from "./api.js";
import { icon, providerAbbr, providerLabel } from "./icons.js";
import { escapeHtml, extractHeadings, formatRelativeTime, renderMarkdown, shortPath } from "./markdown.js";
import {
  initTelemetry,
  markPromptAck,
  markPromptDone,
  markPromptFirstUpdate,
  recordStreamRender,
  setBreadcrumb,
  startPromptTrace,
  track,
} from "./telemetry.js";
import { TerminalController } from "./terminal.js";
import {
  renderAgentMessageModal,
  renderAnalyticsModal,
  renderFeedCardHtml,
  renderInboxPage,
  renderInspectorDrawer,
  renderLightboxModal,
  renderPromptFallbackHtml,
  renderRelayPage,
  renderSpawnModal,
  renderVaultPage,
} from "./views.js";

initAuthFromUrl();

function defaultMessageLimit() {
  return window.innerWidth < 920 ? 24 : 40;
}

const state = {
  wsConnected: false,
  cmuxConnected: true,
  authStatus: null,
  dashboard: null,
  providerCatalog: [],

  // Navigation
  navTab: "sessions", // sessions | inbox | relay | vault
  mobileView: "list", // list | detail
  searchQuery: "",
  filterMode: "all", // all | attention | active
  collapsedWorkspaces: new Set(),

  // Active Surface
  selectedWorkspaceId: null,
  selectedSurfaceId: null,
  surfaceDetail: null,
  surfaceMode: "stream", // stream | docs | diff | cli | browser
  messageLimit: defaultMessageLimit(),
  lastStreamSig: "",
  lastDetailPayloadKB: 0,
  lastFeedSig: "",
  lastSidebarSig: "",
  lastHeaderSig: "",
  lastConnBannerSig: "",
  openDisclosures: new Set(),
  closedDisclosures: new Set(),
  userChosenModeForSurface: new Set(),
  pendingTurn: null, // { surfaceId, text, sentAt, baselineCount, baselineLastUserText, justSent }
  streamPinnedToBottom: true,
  programmaticScroll: false,
  programmaticScrollTop: null,
  lastWsSurfacePushAt: 0,
  bootedAt: Date.now(),
  surfaceLoadSeq: 0,
  loadingSurface: false,
  draftsBySurface: new Map(),
  preserveScrollAnchor: null,

  // Docs & Diff subviews
  workspaceMdFiles: [],
  activeDocPath: null,
  activeDocContent: null,
  diffSource: "all", // all | unstaged | staged
  gitDiff: null,
  loadingDiff: false,

  // Composer
  composerText: "",
  composerMode: "ask", // ask | shell | hook
  attachments: [],
  slashCommands: [],
  slashOpen: false,
  slashIndex: 0,
  modelPopoverOpen: false,
  sending: false,

  // Feed Interactive State
  questionSelections: {},
  planFeedback: {},

  // Inbox / Relay / Vault
  agentMessages: [],
  relay: {
    mode: "existing",
    targetKey: "",
    deliveryMode: "terminal",
    spawnWorkspaceId: "",
    provider: "claude",
    model: "",
    effort: "",
    instruction: "",
    content: "",
    fromLabel: "cmux Orbit",
  },
  vault: {
    query: "",
    agent: "all",
    items: [],
    loading: false,
    selected: null,
    transcript: [],
    loadingTranscript: false,
  },

  // Modals & Inspector
  modal: null, // null | "spawn" | "inspector" | "agent-msg" | "lightbox" | "analytics"
  lightboxSrc: "",
  analytics: {
    loading: false,
    hours: 24,
    summary: null,
    error: "",
  },
  inspector: {
    statusLane: "auto",
    todos: [],
  },
  spawn: {
    target: "workspace",
    provider: "claude",
    model: "",
    effort: "",
    cwd: "",
    title: "",
    initialPrompt: "",
    dirBrowser: null,
  },
  agentMsgDraft: {
    targetKey: "",
    deliveryMode: "hook",
    replyToMessageId: "",
    replySender: "",
    text: "",
  },
};

const terminalCtrl = new TerminalController();
let socket = null;
let vaultSearchTimer = null;

// ==================== UTILITIES ====================

function toast(message, isError = false) {
  const root = document.getElementById("toast-root");
  if (!root) return;
  const el = document.createElement("div");
  el.className = `toast${isError ? " error" : ""}`;
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => el.remove(), isError ? 4200 : 2400);
}

async function copyText(text, label = "Copied") {
  try {
    await navigator.clipboard.writeText(text);
    toast(label);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    toast(label);
  }
}

async function shareMarkdown(title, text) {
  if (navigator.share) {
    try {
      await navigator.share({ title: title || "cmux Orbit", text });
      return;
    } catch (err) {
      if (err?.name === "AbortError") return;
    }
  }
  await copyText(text, "Copied Markdown to clipboard");
}

function flashCopied(btn) {
  if (!btn) return;
  if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
  btn.innerHTML = `${icon("check", 12)} Copied`;
  clearTimeout(btn._copyTimer);
  btn._copyTimer = setTimeout(() => {
    if (btn.dataset.origHtml) {
      btn.innerHTML = btn.dataset.origHtml;
      delete btn.dataset.origHtml;
    }
  }, 1500);
}

async function withButtonBusy(btn, fn) {
  if (!btn) return fn();
  if (btn.dataset.busy === "1") return;
  btn.dataset.busy = "1";
  btn.disabled = true;
  try {
    return await fn();
  } finally {
    delete btn.dataset.busy;
    btn.disabled = false;
  }
}

function saveNavSession() {
  try {
    sessionStorage.setItem(
      "orbit_nav_state",
      JSON.stringify({
        workspaceId: state.selectedWorkspaceId,
        surfaceId: state.selectedSurfaceId,
        navTab: state.navTab,
        surfaceMode: state.surfaceMode,
        mobileView: state.mobileView,
      })
    );
  } catch {}
  try {
    if (state.selectedWorkspaceId && state.selectedSurfaceId && !window.location.hash.includes("e2ee=")) {
      const nextHash = `#ws=${encodeURIComponent(state.selectedWorkspaceId)}&s=${encodeURIComponent(state.selectedSurfaceId)}`;
      if (window.location.hash !== nextHash) {
        window.history.replaceState({}, "", window.location.pathname + window.location.search + nextHash);
      }
    }
  } catch {}
}

function loadNavSession() {
  let saved = null;
  try {
    const raw = sessionStorage.getItem("orbit_nav_state");
    if (raw) saved = JSON.parse(raw);
  } catch {}
  let hashWs = null;
  let hashSurf = null;
  try {
    const h = (window.location.hash || "").replace(/^#/, "");
    if (h && !h.includes("e2ee=")) {
      const p = new URLSearchParams(h);
      hashWs = p.get("ws");
      hashSurf = p.get("s");
    }
  } catch {}
  return {
    workspaceId: hashSurf ? hashWs : saved?.workspaceId || hashWs,
    surfaceId: hashSurf || saved?.surfaceId || null,
    navTab: saved?.navTab || "sessions",
    surfaceMode: saved?.surfaceMode || null,
    mobileView: saved?.mobileView || null,
    fromHash: Boolean(hashSurf),
  };
}

function getSelectedWorkspace() {
  return (state.dashboard?.workspaces || []).find((w) => w.id === state.selectedWorkspaceId) || null;
}

function getSelectedSurface() {
  const ws = getSelectedWorkspace();
  if (!ws) return state.surfaceDetail?.surface || null;
  return (ws.surfaces || []).find((s) => s.id === state.selectedSurfaceId) || state.surfaceDetail?.surface || null;
}

function getInboxCount() {
  const snap = state.dashboard;
  if (!snap) return 0;
  return (snap.feedItems?.length || 0) + (snap.unreadNotificationsCount || 0) + (snap.queuedAgentMessagesCount || 0);
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem("orbit_theme", next);
  } catch {}
  const meta = document.getElementById("meta-theme-color");
  if (meta) meta.setAttribute("content", next === "light" ? "#F7F6F3" : "#111113");
  terminalCtrl.applyTheme();
  renderSidebarHeader();
}

// ==================== SHELL MOUNT ====================

function mountShell() {
  const app = document.getElementById("app");
  app.dataset.mobileView = state.mobileView;
  app.innerHTML = `
    <aside class="sidebar" id="sidebar">
      <div id="sidebar-head"></div>
      <div id="sidebar-nav"></div>
      <div id="sidebar-offline"></div>
      <div id="sidebar-attention"></div>
      <div id="sidebar-controls"></div>
      <div class="sidebar-scroll" id="sidebar-list"></div>
      <nav class="mobile-bottom-nav" id="mobile-bottom-nav"></nav>
    </aside>
    <main class="main-stage" id="main-stage">
      <div id="stage-header"></div>
      <div id="stage-mobile-modes"></div>
      <div id="stage-tabs"></div>
      <div id="stage-conn-banner"></div>
      <div class="stage-body-wrap">
        <div class="stage-body" id="stage-body"></div>
        <button type="button" class="scroll-to-bottom-btn" id="scroll-to-bottom-btn" data-scroll-bottom aria-label="Jump to latest" style="display:none;"></button>
      </div>
      <div id="stage-feed"></div>
      <div id="stage-composer"></div>
    </main>
  `;
}

// ==================== SIDEBAR RENDERING ====================

function renderSidebarHeader() {
  const el = document.getElementById("sidebar-head");
  if (!el) return;
  const caffeine = !!state.dashboard?.hostStatus?.caffeineEnabled;
  const isLight = document.documentElement.dataset.theme === "light";
  const hostName = state.dashboard?.hostStatus?.macDisplayName || state.dashboard?.hostName || "cmux Orbit";
  const dotCls = !state.wsConnected || !state.cmuxConnected ? "offline" : "live";

  const auth = state.authStatus;
  const authLabel = auth
    ? [
        auth.email ? `Verified: ${auth.email}` : `Auth: ${auth.authMethod}`,
        auth.e2eeKeyId ? `E2EE AES-256-GCM (${auth.e2eeKeyId})` : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "Security Status";
  const isRemoteAuth = auth && auth.authMethod && auth.authMethod !== "loopback";

  el.innerHTML = `
    <div class="sidebar-head">
      <div class="brand" title="${escapeHtml(hostName)}">
        ${icon("orbit", 17)}
        <span class="brand-name">cmux Orbit</span>
        <span class="conn-dot ${dotCls}" title="${dotCls === "live" ? "Connected to cmux" : "Disconnected"}"></span>
      </div>
      <div class="sidebar-actions">
        <button type="button" class="icon-btn" title="App Health & Analytics" data-open-modal="analytics">
          ${icon("activity", 15)}
        </button>
        <button type="button" class="icon-btn ${auth?.e2eeKeyId ? "active" : ""}" title="${escapeHtml(authLabel)}" data-security-info="${isRemoteAuth ? "remote" : "local"}">
          ${icon("shield", 15)}
        </button>
        <button type="button" class="icon-btn ${caffeine ? "active" : ""}" title="${caffeine ? "Disable Keep Awake" : "Keep Mac Awake"}" data-toggle-caffeine>
          ${icon("coffee", 15)}
        </button>
        <button type="button" class="icon-btn" title="Switch Theme" data-toggle-theme>
          ${icon(isLight ? "moon" : "sun", 15)}
        </button>
        <button type="button" class="icon-btn primary" title="New Session" data-open-modal="spawn">
          ${icon("plus", 15)}
        </button>
      </div>
    </div>
  `;
}

function renderNavTabs() {
  const inboxCount = getInboxCount();
  const badgeHtml = inboxCount > 0 ? `<span class="nav-badge">${inboxCount > 99 ? "99+" : inboxCount}</span>` : "";

  const tabs = [
    { id: "sessions", label: "Sessions", ic: "sessions" },
    { id: "inbox", label: "Inbox", ic: "inbox", badge: badgeHtml },
    { id: "relay", label: "Relay", ic: "swap" },
    { id: "vault", label: "Vault", ic: "vault" },
  ];

  const desktopEl = document.getElementById("sidebar-nav");
  if (desktopEl) {
    desktopEl.innerHTML = `
      <div class="nav-tabs" role="tablist">
        ${tabs.map((t) => `
          <button type="button" role="tab" aria-selected="${state.navTab === t.id}" class="nav-tab ${state.navTab === t.id ? "active" : ""}" data-nav-tab="${t.id}">
            <span>${t.label}</span>${t.badge || ""}
          </button>
        `).join("")}
      </div>
    `;
  }

  const mobileEl = document.getElementById("mobile-bottom-nav");
  if (mobileEl) {
    mobileEl.innerHTML = tabs.map((t) => `
      <button type="button" class="mobile-nav-btn ${state.navTab === t.id ? "active" : ""}" data-nav-tab="${t.id}">
        ${icon(t.ic, 18)}
        <span>${t.label}</span>
        ${t.badge || ""}
      </button>
    `).join("");
  }
}

function renderSidebarOfflineAndAttention() {
  const offEl = document.getElementById("sidebar-offline");
  if (offEl) {
    if (!state.cmuxConnected) {
      offEl.innerHTML = `
        <div class="offline-banner">
          <span>cmux is unreachable on Mac</span>
          <button type="button" class="btn btn-sm btn-accent" data-launch-cmux>Launch</button>
        </div>
      `;
    } else {
      offEl.innerHTML = "";
    }
  }

  const attEl = document.getElementById("sidebar-attention");
  if (attEl) {
    const pending = state.dashboard?.feedItems?.length || 0;
    if (pending > 0 && state.navTab === "sessions") {
      attEl.innerHTML = `
        <div class="attention-strip">
          <span><strong>${pending}</strong> pending approval${pending === 1 ? "" : "s"}</span>
          <button type="button" class="btn btn-accent btn-sm" data-nav-tab="inbox">Review</button>
        </div>
      `;
    } else {
      attEl.innerHTML = "";
    }
  }
}

function renderSidebarControls() {
  const el = document.getElementById("sidebar-controls");
  if (!el) return;
  const snap = state.dashboard;
  const total = snap?.totalSurfaces || 0;
  const att = snap?.needsInputCount || 0;
  const active = snap?.runningCount || 0;

  // Preserve search input focus if already rendered
  const existingInput = el.querySelector("#sidebar-search");
  if (existingInput) {
    el.querySelectorAll(".filter-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.filter === state.filterMode);
    });
    const counts = { all: total, attention: att, active };
    el.querySelectorAll(".filter-count").forEach((c) => {
      const k = c.dataset.countFor;
      if (k in counts) c.textContent = String(counts[k]);
    });
    return;
  }

  el.innerHTML = `
    <div class="sidebar-controls">
      <div class="search-field">
        ${icon("search", 14)}
        <input id="sidebar-search" type="search" placeholder="Filter workspaces..." value="${escapeHtml(state.searchQuery)}" />
      </div>
      <div class="filter-strip">
        <button type="button" class="filter-btn ${state.filterMode === "all" ? "active" : ""}" data-filter="all">All <span class="filter-count" data-count-for="all">${total}</span></button>
        <button type="button" class="filter-btn ${state.filterMode === "attention" ? "active" : ""}" data-filter="attention">Attention <span class="filter-count" data-count-for="attention">${att}</span></button>
        <button type="button" class="filter-btn ${state.filterMode === "active" ? "active" : ""}" data-filter="active">Active <span class="filter-count" data-count-for="active">${active}</span></button>
      </div>
    </div>
  `;
}

let scrollRaf = 0;

function updateScrollToBottomBtn() {
  const btn = document.getElementById("scroll-to-bottom-btn");
  const bodyEl = document.getElementById("stage-body");
  if (!btn || !bodyEl) return;

  const inStream = state.navTab === "sessions" && state.surfaceMode === "stream" && Boolean(state.surfaceDetail);
  const distFromBottom = bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight;
  const show = inStream && !state.streamPinnedToBottom && bodyEl.clientHeight > 0 && distFromBottom > 160;

  if (!show) {
    btn.style.display = "none";
    btn.classList.remove("visible");
    return;
  }

  const surf = state.surfaceDetail?.surface;
  const isLive = surf?.state === "running" || Boolean(state.surfaceDetail?.liveStream?.isStreaming);
  btn.innerHTML = isLive
    ? `<span class="live-pulse"></span><span>New output</span>${icon("chevronDown", 14)}`
    : `<span>Jump to latest</span>${icon("chevronDown", 14)}`;
  btn.style.display = "inline-flex";
  btn.classList.add("visible");
}

function scrollStreamToBottom({ smooth = false } = {}) {
  const bodyEl = document.getElementById("stage-body");
  if (!bodyEl || bodyEl.clientHeight === 0) return;

  state.programmaticScroll = true;
  if (smooth) {
    bodyEl.scrollTo({ top: bodyEl.scrollHeight, behavior: "smooth" });
    state.programmaticScrollTop = bodyEl.scrollHeight - bodyEl.clientHeight;
  } else {
    bodyEl.scrollTop = bodyEl.scrollHeight;
    state.programmaticScrollTop = bodyEl.scrollTop;
  }

  if (scrollRaf) cancelAnimationFrame(scrollRaf);
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0;
    if (!smooth && state.programmaticScroll && state.streamPinnedToBottom && bodyEl.clientHeight > 0) {
      bodyEl.scrollTop = bodyEl.scrollHeight;
      state.programmaticScrollTop = bodyEl.scrollTop;
    }
    requestAnimationFrame(() => {
      state.programmaticScroll = false;
      updateScrollToBottomBtn();
    });
  });
}

function renderSidebarList() {
  const el = document.getElementById("sidebar-list");
  if (!el) return;

  const workspaces = state.dashboard?.workspaces || [];
  const q = state.searchQuery.toLowerCase().trim();

  if (!state.dashboard) {
    state.lastSidebarSig = "";
    el.innerHTML = `<div class="empty-state"><p>Connecting to cmux...</p></div>`;
    return;
  }

  const filteredWorkspaces = workspaces
    .map((ws) => {
      const surfaces = (ws.surfaces || []).filter((s) => {
        if (state.filterMode === "attention" && s.state !== "needs_input" && !s.hasHumanObligation) return false;
        if (state.filterMode === "active" && s.state !== "running") return false;
        if (!q) return true;
        return (
          (ws.title || "").toLowerCase().includes(q) ||
          (ws.cwd || "").toLowerCase().includes(q) ||
          (s.title || "").toLowerCase().includes(q) ||
          (s.agentKind || "").toLowerCase().includes(q) ||
          (s.lastPreview || "").toLowerCase().includes(q)
        );
      });
      return { ...ws, surfaces };
    })
    .filter((ws) => ws.surfaces.length > 0 || (!q && state.filterMode === "all"));

  const sig = JSON.stringify({
    nav: state.navTab,
    sel: state.selectedSurfaceId,
    f: state.filterMode,
    q,
    col: Array.from(state.collapsedWorkspaces),
    ws: filteredWorkspaces.map((w) => [
      w.id,
      w.title,
      w.unreadCount,
      w.isPinned,
      w.surfaces.map((s) => [s.id, s.title, s.state, s.hasHumanObligation, s.hasUnread, s.lastPreview]),
    ]),
  });
  if (sig === state.lastSidebarSig) return;
  state.lastSidebarSig = sig;

  const prevScroll = el.scrollTop;

  if (filteredWorkspaces.length === 0) {
    el.innerHTML = `
      <div class="empty-state" style="padding:36px 16px;">
        <h3>No matching sessions</h3>
        <p>${q ? "Try clearing your search filter." : "Start a new Claude, Codex, Antigravity, or Grok session."}</p>
        <button type="button" class="btn btn-sm btn-accent" data-open-modal="spawn">${icon("plus", 13)} New Session</button>
      </div>
    `;
    return;
  }

  el.innerHTML = filteredWorkspaces.map((ws) => {
    const collapsed = state.collapsedWorkspaces.has(ws.id) && !q;
    const ports = Array.isArray(ws.listeningPorts) && ws.listeningPorts.length > 0
      ? `:${ws.listeningPorts[0]}`
      : "";

    return `
      <div class="ws-group">
        <button type="button" class="ws-header" data-toggle-ws="${escapeHtml(ws.id)}">
          <span class="ws-header-main">
            ${icon(collapsed ? "chevronRight" : "chevronDown", 13)}
            <span class="ws-title">${escapeHtml(ws.title || "Workspace")}</span>
            ${ws.isPinned ? icon("pin", 11) : ""}
          </span>
          <span class="ws-meta-right tabular">
            ${ports ? `<span class="mono">${escapeHtml(ports)}</span>` : ""}
            ${ws.unreadCount > 0 ? `<span class="nav-badge">${ws.unreadCount}</span>` : ""}
          </span>
        </button>
        ${!collapsed ? `
          ${ws.cwd ? `<div class="ws-cwd mono">${escapeHtml(shortPath(ws.cwd))}</div>` : ""}
          <div class="surface-list">
            ${ws.surfaces.map((s) => {
              const isSelected = state.navTab === "sessions" && state.selectedSurfaceId === s.id;
              const dotClass = s.hasHumanObligation || s.state === "needs_input"
                ? "needs_input"
                : s.state === "running"
                ? "running"
                : s.hasUnread
                ? "unread"
                : "idle";
              const preview = s.obligationSummary || s.lastPreview || "";
              return `
                <button type="button" class="surface-row ${isSelected ? "active" : ""}" data-select-surface="${escapeHtml(s.id)}" data-select-ws="${escapeHtml(ws.id)}">
                  <span class="status-dot ${dotClass}"></span>
                  <span class="surface-row-body">
                    <span class="surface-row-top">
                      <span class="surface-row-title">${escapeHtml(s.title || providerLabel(s.agentKind))}</span>
                      <span class="surface-row-time">${escapeHtml(formatRelativeTime(s.lastActivityAt))}</span>
                    </span>
                    <span class="surface-row-sub">
                      <span class="provider-tag ${dotClass === "needs_input" ? "accent" : ""}">${escapeHtml(providerAbbr(s.agentKind))}</span>
                      <span class="surface-row-preview">${escapeHtml(preview || providerLabel(s.agentKind))}</span>
                    </span>
                  </span>
                </button>
              `;
            }).join("")}
          </div>
        ` : ""}
      </div>
    `;
  }).join("");
  el.scrollTop = prevScroll;
}

// ==================== MAIN STAGE RENDERING ====================

function getAvailableModes(surface) {
  if (!surface) return [];
  if (surface.kind === "browser") {
    return [
      { id: "browser", label: "Browser" },
      { id: "docs", label: "Docs" },
      { id: "diff", label: "Diff" },
    ];
  }
  if (surface.kind === "markdown") {
    return [
      { id: "docs", label: "Docs" },
      { id: "diff", label: "Diff" },
    ];
  }
  return [
    { id: "stream", label: "Stream" },
    { id: "docs", label: "Docs" },
    { id: "diff", label: "Diff" },
    { id: "cli", label: "CLI" },
  ];
}

function renderStageHeader() {
  const headerEl = document.getElementById("stage-header");
  const mobileModesEl = document.getElementById("stage-mobile-modes");
  const tabsEl = document.getElementById("stage-tabs");
  if (!headerEl || !mobileModesEl || !tabsEl) return;

  if (state.navTab !== "sessions") {
    const nonSessSig = `tab:${state.navTab}`;
    if (state.lastHeaderSig === nonSessSig) return;
    state.lastHeaderSig = nonSessSig;
    headerEl.innerHTML = `
      <header class="stage-header">
        <div class="stage-header-left">
          <button type="button" class="icon-btn mobile-back-btn" data-mobile-back>${icon("back", 17)}</button>
          <div class="stage-title-group">
            <h2 class="stage-title">${state.navTab === "inbox" ? "Inbox" : state.navTab === "relay" ? "Relay" : "Vault"}</h2>
          </div>
        </div>
        <div class="stage-header-right">
          <button type="button" class="icon-btn" title="Refresh" data-refresh-all>${icon("refresh", 15)}</button>
        </div>
      </header>
    `;
    mobileModesEl.innerHTML = "";
    tabsEl.innerHTML = "";
    return;
  }

  const ws = getSelectedWorkspace();
  const surface = getSelectedSurface();
  if (!surface) {
    const emptySig = "sessions:empty";
    if (state.lastHeaderSig === emptySig) return;
    state.lastHeaderSig = emptySig;
    headerEl.innerHTML = `
      <header class="stage-header">
        <div class="stage-header-left">
          <button type="button" class="icon-btn mobile-back-btn" data-mobile-back>${icon("back", 17)}</button>
          <div class="stage-title-group">
            <h2 class="stage-title">Select a session</h2>
          </div>
        </div>
      </header>
    `;
    mobileModesEl.innerHTML = "";
    tabsEl.innerHTML = "";
    return;
  }

  const headerSig = JSON.stringify([
    ws?.id || "",
    ws?.title || "",
    surface.id,
    surface.title,
    surface.state,
    surface.hasHumanObligation,
    surface.agentKind,
    surface.cwd || ws?.cwd || "",
    state.surfaceMode,
    (ws?.surfaces || []).map((s) => `${s.id}:${s.title}:${s.state}:${s.hasHumanObligation}`),
  ]);
  if (headerSig === state.lastHeaderSig) return;
  state.lastHeaderSig = headerSig;

  const modes = getAvailableModes(surface);
  const modesHtml = `
    <div class="segmented" role="tablist">
      ${modes.map((m) => `
        <button type="button" role="tab" aria-selected="${state.surfaceMode === m.id}" class="seg-btn ${state.surfaceMode === m.id ? "active" : ""}" data-surface-mode="${m.id}">${m.label}</button>
      `).join("")}
    </div>
  `;
  const dotCls =
    surface.hasHumanObligation || surface.state === "needs_input"
      ? "needs_input"
      : surface.state === "running"
      ? "running"
      : surface.hasUnread
      ? "unread"
      : "idle";

  headerEl.innerHTML = `
    <header class="stage-header">
      <div class="stage-header-left">
        <button type="button" class="icon-btn mobile-back-btn" data-mobile-back>${icon("back", 17)}</button>
        <div class="stage-title-group">
          <div class="stage-title-row">
            <span class="status-dot ${dotCls}" style="margin-top:0;" title="${escapeHtml(surface.state || "idle")}"></span>
            <h2 class="stage-title">${escapeHtml(surface.title || providerLabel(surface.agentKind))}</h2>
          </div>
          <div class="stage-subtitle">
            <span>${escapeHtml(providerLabel(surface.agentKind))}</span>
            ${ws ? `<span>·</span><span>${escapeHtml(ws.title)}</span>` : ""}
            ${surface.cwd || ws?.cwd ? `<span>·</span><span class="mono">${escapeHtml(shortPath(surface.cwd || ws?.cwd))}</span>` : ""}
          </div>
        </div>
      </div>
      <div class="stage-header-right">
        ${modesHtml}
        <button type="button" class="icon-btn" title="Relay to another provider" data-quick-relay>${icon("swap", 15)}</button>
        <button type="button" class="icon-btn" title="Workspace & Surface Controls" data-open-modal="inspector">${icon("sliders", 15)}</button>
      </div>
    </header>
  `;

  mobileModesEl.innerHTML = `
    <div class="mobile-mode-bar">
      ${modes.map((m) => `
        <button type="button" class="seg-btn ${state.surfaceMode === m.id ? "active" : ""}" data-surface-mode="${m.id}">${m.label}</button>
      `).join("")}
    </div>
  `;

  const wsSurfaces = ws?.surfaces || [];
  if (wsSurfaces.length > 1) {
    tabsEl.innerHTML = `
      <div class="surface-tab-strip">
        ${wsSurfaces.map((s) => `
          <button type="button" class="surface-tab ${s.id === surface.id ? "active" : ""}" data-select-surface="${escapeHtml(s.id)}" data-select-ws="${escapeHtml(ws.id)}">
            <span class="status-dot ${s.hasHumanObligation || s.state === "needs_input" ? "needs_input" : s.state === "running" ? "running" : "idle"}" style="margin-top:0;"></span>
            <span>${escapeHtml(s.title || providerLabel(s.agentKind))}</span>
          </button>
        `).join("")}
        <button type="button" class="surface-tab-add" title="New Tab in Workspace" data-spawn-tab-here>${icon("plus", 14)}</button>
      </div>
    `;
    tabsEl.querySelector(".surface-tab.active")?.scrollIntoView({ inline: "nearest", block: "nearest" });
  } else {
    tabsEl.innerHTML = "";
  }
}

function renderStageConnBanner() {
  const el = document.getElementById("stage-conn-banner");
  if (!el) return;
  const booting = Date.now() - state.bootedAt < 2500;
  let mode = "";
  if (!state.cmuxConnected) mode = "cmux_offline";
  else if (!state.wsConnected && !booting) mode = "ws_reconnecting";

  if (mode === state.lastConnBannerSig) return;
  state.lastConnBannerSig = mode;

  if (mode === "cmux_offline") {
    el.innerHTML = `
      <div class="stage-conn-banner error">
        <span>cmux is unreachable on Mac</span>
        <button type="button" class="btn btn-sm btn-accent" data-launch-cmux>Launch</button>
      </div>
    `;
  } else if (mode === "ws_reconnecting") {
    el.innerHTML = `
      <div class="stage-conn-banner">
        <span style="display:inline-flex;align-items:center;gap:7px;"><span class="live-pulse"></span><span>Reconnecting live stream…</span></span>
        <button type="button" class="btn btn-sm" data-retry-ws>Retry</button>
      </div>
    `;
  } else {
    el.innerHTML = "";
  }
}

function renderStageFeed() {
  const el = document.getElementById("stage-feed");
  if (!el) return;
  if (state.navTab !== "sessions" || !state.surfaceDetail) {
    if (state.lastFeedSig !== "") {
      state.lastFeedSig = "";
      el.innerHTML = "";
    }
    return;
  }

  const detail = state.surfaceDetail;
  const sig = JSON.stringify({
    feed: detail.feedItem?.id || "",
    feedStatus: detail.feedItem?.status || "",
    qSel: detail.feedItem ? Array.from(state.questionSelections[detail.feedItem.requestId || detail.feedItem.id] || []) : [],
    prompt: detail.detectedPrompt?.title || "",
    opts: detail.detectedPrompt?.options?.length || 0,
  });

  if (sig === state.lastFeedSig) return;
  state.lastFeedSig = sig;

  if (detail.feedItem) {
    el.innerHTML = `<div class="feed-dock">${renderFeedCardHtml(detail.feedItem, state)}</div>`;
  } else if (detail.detectedPrompt && detail.detectedPrompt.options?.length > 0) {
    el.innerHTML = `<div class="feed-dock">${renderPromptFallbackHtml(detail.detectedPrompt, detail.workspaceId, detail.surface.id)}</div>`;
  } else {
    el.innerHTML = "";
  }
}

function isPendingTurnActive(detail) {
  const p = state.pendingTurn;
  if (!p || !detail || p.surfaceId !== detail.surface?.id) return false;
  const msgs = detail.messages || [];
  const totalCount = detail.totalMessageCount ?? msgs.length;
  // Reconcile: if the transcript now contains a newer turn or a matching user turn at the tail, clear pendingTurn
  if (totalCount > p.baselineCount) {
    const tailUsers = msgs.slice(-3).filter((m) => m.role === "user");
    const normPending = p.text.replace(/\s+/g, " ").trim();
    const matchedUser =
      normPending.length > 0 &&
      tailUsers.some((u) => {
        const ut = (u.text || "").replace(/\s+/g, " ").trim();
        return (
          ut.length > 0 &&
          (ut === normPending ||
            ut.includes(normPending.slice(0, 40)) ||
            normPending.includes(ut.slice(0, 40)))
        );
      });
    const lastIsNewAssistant = msgs[msgs.length - 1]?.role === "assistant" && totalCount > p.baselineCount;
    if (matchedUser || totalCount > p.baselineCount + 1 || lastIsNewAssistant) {
      state.pendingTurn = null;
      return false;
    }
  }
  // Safety timeout once surface settles idle after 20s
  if (Date.now() - p.sentAt > 20_000 && detail.surface?.state !== "running" && !detail.liveStream?.isStreaming) {
    state.pendingTurn = null;
    return false;
  }
  return true;
}

function getLivePhaseLabel(liveStream, providerName, hasPending) {
  if (hasPending && (!liveStream || !liveStream.isStreaming)) return `Sending to ${providerName}…`;
  const phase = liveStream?.phase;
  if (phase === "thinking") return `${providerName} is thinking…`;
  if (phase === "tooling") return `${providerName} is running a tool…`;
  if (phase === "responding") return `${providerName} is responding…`;
  return `${providerName} is working…`;
}

function buildStreamItems(detail) {
  const messages = detail.messages || [];
  const surface = detail.surface;
  const live = detail.liveStream || null;
  const pendingActive = isPendingTurnActive(detail);
  const isRunning = surface.state === "running" || Boolean(live?.isStreaming);
  const provName = providerLabel(surface.agentKind);

  if (messages.length === 0 && !pendingActive && !live?.thinking && !live?.text) {
    const fallbackText = detail.liveProseSnippet || detail.cleanTerminalText || "";
    const emptyHtml = `
      <div class="stream-wrap" data-surface-id="${escapeHtml(surface.id)}">
        ${fallbackText ? `
          <div class="live-status-row" data-stream-part="live-footer" data-turn-sig="${escapeHtml(String(fallbackText.length))}">
            <div class="live-status-head">
              ${isRunning ? `<span class="live-pulse"></span><span>${escapeHtml(getLivePhaseLabel(live, provName, false))}</span>` : `<span>Terminal Output</span>`}
            </div>
            <pre class="live-snippet">${escapeHtml(fallbackText.slice(-3000))}</pre>
          </div>
        ` : `
          <div class="empty-state" data-stream-part="empty">
            <h3>${escapeHtml(surface.title || provName)}</h3>
            <p>Send a prompt below or switch to CLI to view the live terminal.</p>
          </div>
        `}
      </div>
    `;
    return { isEmpty: true, surfaceId: surface.id, emptyHtml, items: [] };
  }

  const lastMsg = messages[messages.length - 1];
  const lastIsAssistant = Boolean(lastMsg && lastMsg.role === "assistant" && !pendingActive);
  let renderedLiveThinking = false;
  let renderedLiveText = false;
  const items = [];

  if (detail.hasEarlierMessages) {
    const earlierRemaining = Math.max(0, (detail.totalMessageCount || 0) - messages.length);
    const earlierSig = String(earlierRemaining);
    items.push({
      key: "load-earlier",
      sig: earlierSig,
      isTurn: false,
      renderHtml: () => `
        <div class="load-earlier-row" data-stream-part="load-earlier" data-turn-sig="${escapeHtml(earlierSig)}">
          <button type="button" class="btn btn-sm" data-load-earlier>Load earlier turns (${earlierRemaining} more)</button>
        </div>
      `,
    });
  }

  messages.forEach((msg, idx) => {
    const isUser = msg.role === "user";
    const msgKey = msg.id || `m-${idx}`;
    const thinkKey = `think:${msgKey}`;
    const tools = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];
    const isLiveAssistant = isRunning && lastIsAssistant && idx === messages.length - 1;

    // Merge any live PTY / Grok updates.jsonl thinking or response delta onto the active assistant turn
    let displayThinking = msg.thinking || "";
    if (isLiveAssistant && live?.thinking) {
      const probe = live.thinking.slice(0, 48).trim();
      if (!displayThinking || (probe && !displayThinking.includes(probe))) {
        displayThinking = displayThinking ? `${displayThinking}\n\n${live.thinking}` : live.thinking;
      }
      renderedLiveThinking = true;
    }

    let displayText = msg.text || "";
    if (isLiveAssistant && live?.text) {
      const probe = live.text.slice(-48).trim();
      if (!displayText || (probe && !displayText.includes(probe))) {
        displayText = displayText ? `${displayText}\n\n${live.text}` : live.text;
      }
      renderedLiveText = true;
    }

    const isActivelyThinking = isLiveAssistant && (live?.phase === "thinking" || (!displayText && Boolean(displayThinking)));
    const thinkOpen = state.openDisclosures.has(thinkKey) || (isLiveAssistant && !state.closedDisclosures.has(thinkKey));
    const toolSig = tools.map((t, tIdx) => {
      const tKey = `tool:${msgKey}:${t.id || tIdx}`;
      return `${t.id || ""}:${t.status || ""}:${t.output?.length || 0}:${state.openDisclosures.has(tKey) ? 1 : 0}`;
    }).join(",");
    const turnSig = [
      msgKey,
      displayText.length,
      displayText.slice(-32),
      displayThinking.length,
      displayThinking.slice(-32),
      toolSig,
      isLiveAssistant ? `live:${live?.phase || ""}:${live?.statusText || ""}` : "settled",
      thinkOpen ? "1" : "0",
    ].join("|");

    items.push({
      key: msgKey,
      sig: turnSig,
      isTurn: true,
      renderHtml: () => `
        <article class="turn ${isUser ? "turn-user" : ""}" data-turn-key="${escapeHtml(msgKey)}" data-turn-sig="${escapeHtml(turnSig)}">
          <div class="turn-head">
            <div class="turn-meta">
              <span class="turn-author">${isUser ? "You" : escapeHtml(provName)}</span>
              ${msg.model ? `<span class="mono" style="font-size:11px;">${escapeHtml(msg.model)}</span>` : ""}
              ${msg.timestamp ? `<span class="tabular">${escapeHtml(formatRelativeTime(msg.timestamp))}</span>` : ""}
            </div>
            <div class="turn-actions">
              <button type="button" class="turn-action-btn" data-copy-turn="${idx}" title="Copy Markdown">${icon("copy", 12)} Copy</button>
              <button type="button" class="turn-action-btn" data-share-turn="${idx}" title="Share">${icon("share", 12)} Share</button>
              <button type="button" class="turn-action-btn" data-relay-turn="${idx}" title="Relay to another provider">${icon("relay", 12)} Relay</button>
            </div>
          </div>

          ${displayThinking ? `
            <div class="disclosure-list">
              <details class="disclosure disclosure-thinking ${isActivelyThinking ? "disclosure-live" : ""}" data-disclosure-key="${escapeHtml(thinkKey)}" ${thinkOpen ? "open" : ""}>
                <summary>
                  <span class="disclosure-name">
                    ${isActivelyThinking ? `<span class="disclosure-status-dot running"></span>` : ""}
                    <span>${isActivelyThinking ? "Thinking…" : "Thinking"}</span>
                  </span>
                  <span class="disclosure-summary-text">${escapeHtml(displayThinking.slice(0, 110).replace(/\s+/g, " "))}</span>
                </summary>
                <div class="disclosure-body" ${isLiveAssistant ? `data-live-autoscroll="1"` : ""}>${escapeHtml(displayThinking)}</div>
              </details>
            </div>
          ` : ""}

          ${tools.length > 0 ? `
            <div class="disclosure-list">
              ${tools.map((t, tIdx) => {
                const tKey = `tool:${msgKey}:${t.id || tIdx}`;
                const detailBody = [t.input ? `Input:\n${t.input}` : "", t.output ? `Output:\n${t.output}` : ""].filter(Boolean).join("\n\n");
                const tRunning = t.status === "running";
                const tError = t.status === "error";
                return `
                  <details class="disclosure ${tRunning ? "disclosure-live" : ""}" data-disclosure-key="${escapeHtml(tKey)}" ${state.openDisclosures.has(tKey) ? "open" : ""}>
                    <summary>
                      <span class="disclosure-name">
                        ${tRunning ? `<span class="disclosure-status-dot running"></span>` : tError ? `<span class="disclosure-status-dot error"></span>` : ""}
                        <span>${escapeHtml(t.name || "tool")}</span>
                      </span>
                      <span class="disclosure-summary-text">${escapeHtml(t.summary || "")}</span>
                    </summary>
                    ${detailBody ? `<div class="disclosure-body">${escapeHtml(detailBody.slice(0, 6000))}</div>` : ""}
                  </details>
                `;
              }).join("")}
            </div>
          ` : ""}

          ${displayText ? `
            <div class="prose">${renderMarkdown(displayText)}${isLiveAssistant && (live?.phase === "responding" || renderedLiveText) ? `<span class="stream-caret" aria-hidden="true"></span>` : ""}</div>
          ` : ""}
        </article>
      `,
    });
  });

  if (pendingActive) {
    const pText = state.pendingTurn.text;
    items.push({
      key: "pending-user",
      sig: pText,
      isTurn: true,
      renderHtml: () => `
        <article class="turn turn-user turn-pending" data-turn-key="pending-user" data-turn-sig="${escapeHtml(pText)}">
          <div class="turn-head">
            <div class="turn-meta">
              <span class="turn-author">You</span>
              <span class="turn-pending-badge">Sent</span>
            </div>
          </div>
          <div class="prose">${renderMarkdown(pText)}</div>
        </article>
      `,
    });
  }

  // Separate live streaming assistant turn when streaming starts BEFORE the first assistant JSONL record lands
  const needsStandaloneLiveTurn =
    (isRunning || pendingActive) &&
    !lastIsAssistant &&
    Boolean(live?.thinking || live?.text);

  if (needsStandaloneLiveTurn) {
    const standaloneThinkKey = `think:live:${surface.id}`;
    const standaloneThinkOpen = !state.closedDisclosures.has(standaloneThinkKey);
    const liveSig = `${live?.phase || ""}:${(live?.thinking || "").length}:${(live?.text || "").length}:${(live?.text || "").slice(-32)}:${standaloneThinkOpen ? 1 : 0}`;
    items.push({
      key: "live-assistant",
      sig: liveSig,
      isTurn: true,
      renderHtml: () => `
        <article class="turn" data-turn-key="live-assistant" data-turn-sig="${escapeHtml(liveSig)}">
          <div class="turn-head">
            <div class="turn-meta">
              <span class="turn-author">${escapeHtml(provName)}</span>
              <span class="turn-pending-badge">${escapeHtml(live?.phase === "thinking" ? "Thinking" : live?.phase === "responding" ? "Streaming" : "Live")}</span>
            </div>
          </div>
          ${live?.thinking ? `
            <div class="disclosure-list">
              <details class="disclosure disclosure-thinking disclosure-live" data-disclosure-key="${escapeHtml(standaloneThinkKey)}" ${standaloneThinkOpen ? "open" : ""}>
                <summary>
                  <span class="disclosure-name">
                    <span class="disclosure-status-dot running"></span>
                    <span>Thinking…</span>
                  </span>
                  <span class="disclosure-summary-text">${escapeHtml(live.thinking.slice(0, 110).replace(/\s+/g, " "))}</span>
                </summary>
                <div class="disclosure-body" data-live-autoscroll="1">${escapeHtml(live.thinking)}</div>
              </details>
            </div>
          ` : ""}
          ${live?.text ? `
            <div class="prose">${renderMarkdown(live.text)}<span class="stream-caret" aria-hidden="true"></span></div>
          ` : ""}
        </article>
      `,
    });
  }

  const hasStructuredLive = renderedLiveThinking || renderedLiveText || needsStandaloneLiveTurn || Boolean(lastIsAssistant && (lastMsg?.thinking || lastMsg?.text));
  const showRawFallbackSnippet = !hasStructuredLive && Boolean(detail.liveProseSnippet);
  const phaseLabel = getLivePhaseLabel(live, provName, pendingActive);
  const phaseDetail = live?.activeTool || live?.statusText || "";

  if (isRunning || pendingActive) {
    const footerSig = `${phaseLabel}|${phaseDetail}|${showRawFallbackSnippet ? (detail.liveProseSnippet || "").slice(-120) : ""}`;
    items.push({
      key: "live-footer",
      sig: footerSig,
      isTurn: false,
      renderHtml: () => `
        <div class="live-status-row ${showRawFallbackSnippet ? "" : "live-status-compact"}" data-stream-part="live-footer" data-turn-sig="${escapeHtml(footerSig)}">
          <div class="live-status-head">
            <span class="live-pulse ${live?.phase === "thinking" ? "thinking" : ""}"></span>
            <span>${escapeHtml(phaseLabel)}</span>
            ${phaseDetail ? `<span class="live-phase-pill" title="${escapeHtml(phaseDetail)}">${escapeHtml(phaseDetail)}</span>` : ""}
          </div>
          ${showRawFallbackSnippet ? `<pre class="live-snippet">${escapeHtml(detail.liveProseSnippet.slice(-900))}</pre>` : ""}
        </div>
      `,
    });
  }

  return { isEmpty: false, surfaceId: surface.id, emptyHtml: "", items };
}

function parseSingleElement(html) {
  const tpl = document.createElement("template");
  tpl.innerHTML = html.trim();
  return tpl.content.firstElementChild;
}

function renderStreamContent(detail) {
  const built = buildStreamItems(detail);
  if (built.isEmpty) return built.emptyHtml;
  return `
    <div class="stream-wrap" data-surface-id="${escapeHtml(built.surfaceId)}">
      ${built.items.map((it) => it.renderHtml()).join("")}
    </div>
  `;
}

function renderDocsContent(detail) {
  const nativeDoc = detail?.markdownDocument;
  const activeDoc = state.activeDocContent || (nativeDoc ? { path: nativeDoc.path, name: nativeDoc.name, content: nativeDoc.content } : null);
  const files = state.workspaceMdFiles || [];
  const headings = activeDoc?.content ? extractHeadings(activeDoc.content) : [];

  return `
    <div class="subview-wrap">
      ${files.length > 0 ? `
        <div class="doc-file-strip">
          ${nativeDoc ? `
            <button type="button" class="pill-tab ${!state.activeDocPath ? "active" : ""}" data-doc-pick="">
              ${icon("doc", 13)} ${escapeHtml(nativeDoc.name || "Active Document")}
            </button>
          ` : ""}
          ${files.map((f) => `
            <button type="button" class="pill-tab ${state.activeDocPath === f.path ? "active" : ""}" data-doc-pick="${escapeHtml(f.path)}">
              ${icon("doc", 13)} ${escapeHtml(f.relPath || f.name)}
            </button>
          `).join("")}
        </div>
      ` : ""}

      ${activeDoc ? `
        <div class="doc-toolbar">
          <div style="min-width:0;">
            <div style="font-size:14px;font-weight:600;">${escapeHtml(activeDoc.name || "Document")}</div>
            <div class="mono" style="font-size:11.5px;color:var(--ink-muted);">${escapeHtml(shortPath(activeDoc.path || ""))}</div>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;">
            <button type="button" class="btn btn-sm" data-doc-copy>${icon("copy", 13)} Copy</button>
            <button type="button" class="btn btn-sm" data-doc-share>${icon("share", 13)} Share</button>
            <button type="button" class="btn btn-sm" data-doc-relay>${icon("relay", 13)} Relay</button>
            ${activeDoc.path ? `<button type="button" class="btn btn-sm" data-doc-open-mac>${icon("external", 13)} Open on Mac</button>` : ""}
          </div>
        </div>

        ${headings.length > 1 ? `
          <div class="doc-toc">
            ${headings.slice(0, 14).map((h) => `
              <a href="#${escapeHtml(h.id)}" class="doc-toc-link" data-doc-toc="${escapeHtml(h.id)}" style="padding-left:${(h.level - 1) * 10 + 7}px;">${escapeHtml(h.text)}</a>
            `).join("")}
          </div>
        ` : ""}

        <article class="prose doc-article">
          ${renderMarkdown(activeDoc.content || "", { addHeadingIds: true })}
        </article>
      ` : `
        <div class="empty-state">
          <h3>No Markdown file open</h3>
          <p>${files.length > 0 ? "Pick a workspace Markdown file above, or click any file path inside the stream." : "No .md files were found in this workspace directory."}</p>
        </div>
      `}
    </div>
  `;
}

function renderDiffContent() {
  const diff = state.gitDiff;
  return `
    <div class="subview-wrap">
      <div class="doc-toolbar">
        <div style="display:flex;align-items:center;gap:10px;">
          <div class="segmented">
            ${["all", "unstaged", "staged"].map((src) => `
              <button type="button" class="seg-btn ${state.diffSource === src ? "active" : ""}" data-diff-source="${src}">${src[0].toUpperCase() + src.slice(1)}</button>
            `).join("")}
          </div>
          ${diff?.branch ? `<span class="mono" style="font-size:12px;color:var(--ink-secondary);">${icon("git", 13)} ${escapeHtml(diff.branch)}</span>` : ""}
        </div>
        <div style="display:flex;align-items:center;gap:10px;">
          ${diff && !diff.clean ? `<span class="mono" style="font-size:12px;"><span class="stat-add">+${diff.totalAdditions}</span> <span class="stat-del">-${diff.totalDeletions}</span></span>` : ""}
          <button type="button" class="btn btn-sm" data-diff-refresh>${icon("refresh", 13)} Refresh</button>
        </div>
      </div>

      ${state.loadingDiff ? `
        <div class="empty-state"><p>Inspecting git changes...</p></div>
      ` : !diff || !diff.isGitRepo ? `
        <div class="empty-state"><h3>Not a Git repository</h3><p>No git status available for this workspace directory.</p></div>
      ` : diff.clean || !diff.files?.length ? `
        <div class="empty-state"><h3>Working tree clean</h3><p>No ${state.diffSource === "all" ? "" : state.diffSource + " "}changes in ${escapeHtml(diff.branch || "repo")}.</p></div>
      ` : `
        <div style="display:flex;flex-direction:column;gap:12px;">
          ${diff.files.map((f) => `
            <div class="diff-file-card">
              <div class="diff-file-head">
                <span class="mono" style="font-weight:500;">${escapeHtml(f.status)} ${escapeHtml(f.path)}</span>
                <span class="mono" style="font-size:11.5px;"><span class="stat-add">+${f.additions}</span> <span class="stat-del">-${f.deletions}</span></span>
              </div>
              ${f.patch ? `
                <div class="diff-patch">
                  ${f.patch.split("\n").map((ln) => {
                    const cls = ln.startsWith("+") && !ln.startsWith("+++")
                      ? "add"
                      : ln.startsWith("-") && !ln.startsWith("---")
                      ? "del"
                      : ln.startsWith("@@")
                      ? "hunk"
                      : "";
                    return `<div class="diff-line ${cls}">${escapeHtml(ln)}</div>`;
                  }).join("")}
                </div>
              ` : ""}
            </div>
          `).join("")}
        </div>
      `}
    </div>
  `;
}

function renderBrowserContent(detail) {
  const info = detail?.browserInfo || { url: "", title: detail?.surface?.title || "Browser" };
  return `
    <div class="subview-wrap">
      <div class="browser-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
          <div style="display:flex;align-items:center;gap:8px;">
            ${icon("globe", 16)}
            <strong>${escapeHtml(info.title || "Browser Surface")}</strong>
          </div>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn btn-sm" data-surf-op="browser_reload">${icon("refresh", 13)} Reload</button>
            ${info.url ? `<a href="${escapeHtml(info.url)}" target="_blank" rel="noopener noreferrer" class="btn btn-sm">${icon("external", 13)} Open</a>` : ""}
          </div>
        </div>
        <div class="browser-url">${escapeHtml(info.url || "No URL reported")}</div>
      </div>
    </div>
  `;
}

function renderStageBody(force = false) {
  const bodyEl = document.getElementById("stage-body");
  if (!bodyEl) return;

  if (state.navTab === "inbox") {
    terminalCtrl.dispose();
    state.lastStreamSig = "";
    bodyEl.innerHTML = renderInboxPage(state);
    updateScrollToBottomBtn();
    return;
  }
  if (state.navTab === "relay") {
    terminalCtrl.dispose();
    state.lastStreamSig = "";
    bodyEl.innerHTML = renderRelayPage(state);
    updateScrollToBottomBtn();
    return;
  }
  if (state.navTab === "vault") {
    terminalCtrl.dispose();
    state.lastStreamSig = "";
    bodyEl.innerHTML = renderVaultPage(state);
    updateScrollToBottomBtn();
    return;
  }

  const detail = state.surfaceDetail;
  if (!detail) {
    terminalCtrl.dispose();
    state.lastStreamSig = "";
    if (state.selectedSurfaceId && state.loadingSurface) {
      bodyEl.innerHTML = `
        <div class="stream-loading">
          <div class="skeleton-line wide"></div>
          <div class="skeleton-line"></div>
          <div class="skeleton-line short"></div>
        </div>
      `;
    } else {
      bodyEl.innerHTML = `
        <div class="empty-state">
          <h3>No session selected</h3>
          <p>Choose a workspace surface from the sidebar, or launch a new session.</p>
          <button type="button" class="btn btn-accent btn-sm" data-open-modal="spawn">${icon("plus", 14)} New Session</button>
        </div>
      `;
    }
    updateScrollToBottomBtn();
    return;
  }

  if (state.surfaceMode === "cli") {
    state.lastStreamSig = "cli";
    if (!bodyEl.querySelector(".cli-shell")) {
      bodyEl.innerHTML = `
        <div class="cli-shell">
          <div class="cli-term-host" id="cli-term-host"></div>
          <div class="cli-keybar">
            <button type="button" class="cli-key" data-cli-key="escape">Esc</button>
            <button type="button" class="cli-key" data-cli-key="tab">Tab</button>
            <button type="button" class="cli-key" data-cli-key="ctrl+c">Ctrl+C</button>
            <button type="button" class="cli-key" data-cli-key="up">↑</button>
            <button type="button" class="cli-key" data-cli-key="down">↓</button>
            <button type="button" class="cli-key" data-cli-key="enter">Enter</button>
          </div>
        </div>
      `;
    }
    const host = bodyEl.querySelector("#cli-term-host");
    terminalCtrl.mount(host, detail.workspaceId, detail.surface.id);
    terminalCtrl.update(detail.rawTerminalAnsi || detail.rawTerminalText || "");
    updateScrollToBottomBtn();
    return;
  }

  terminalCtrl.dispose();

  if (state.surfaceMode === "docs") {
    state.lastStreamSig = "docs";
    bodyEl.innerHTML = renderDocsContent(detail);
    updateScrollToBottomBtn();
    return;
  }

  if (state.surfaceMode === "diff") {
    state.lastStreamSig = "diff";
    bodyEl.innerHTML = renderDiffContent();
    updateScrollToBottomBtn();
    return;
  }

  if (state.surfaceMode === "browser") {
    state.lastStreamSig = "browser";
    bodyEl.innerHTML = renderBrowserContent(detail);
    updateScrollToBottomBtn();
    return;
  }

  // Stream mode — surgical keyed DOM reconciliation so live streaming never flickers or loses selection
  const pendingActive = isPendingTurnActive(detail);
  const lastMsg = detail.messages?.[detail.messages.length - 1];
  const sig = [
    detail.surface.id,
    detail.streamHash || [
      detail.surface.state,
      detail.messages?.length || 0,
      detail.totalMessageCount || 0,
      lastMsg?.id || "",
      lastMsg?.text?.length || 0,
      lastMsg?.thinking?.length || 0,
      lastMsg?.toolCalls?.length || 0,
      detail.liveStream?.phase || "",
      detail.liveStream?.thinking?.length || 0,
      detail.liveStream?.text?.length || 0,
      detail.liveProseSnippet || "",
    ].join(":"),
    pendingActive ? `pending:${state.pendingTurn.sentAt}` : "",
  ].join("|");

  if (!force && sig === state.lastStreamSig) {
    if (state.streamPinnedToBottom && bodyEl.clientHeight > 0 && bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight > 4) {
      scrollStreamToBottom();
    }
    updateScrollToBottomBtn();
    return;
  }

  const prevTop = bodyEl.scrollTop;
  const isNewSurface = !state.lastStreamSig.startsWith(detail.surface.id + "|");
  const shouldForceScrollBottom =
    !state.preserveScrollAnchor &&
    (isNewSurface || state.streamPinnedToBottom || Boolean(state.pendingTurn?.justSent));
  if (state.pendingTurn?.justSent) state.pendingTurn.justSent = false;
  state.lastStreamSig = sig;

  const existingWrap = !isNewSurface ? bodyEl.querySelector(`.stream-wrap[data-surface-id="${CSS.escape(detail.surface.id)}"]`) : null;
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  const payloadKB = detail._payloadKB || state.lastDetailPayloadKB || 0;
  let rebuiltTurns = 0;
  let skippedTurns = 0;

  if (!existingWrap) {
    bodyEl.innerHTML = renderStreamContent(detail);
    rebuiltTurns = detail.messages?.length || 0;
  } else {
    // Capture scroll state of open disclosure bodies before patching
    const disclosureScrolls = new Map();
    existingWrap.querySelectorAll("details[data-disclosure-key]").forEach((det) => {
      const body = det.querySelector(".disclosure-body");
      if (body && det.open) {
        const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 36;
        disclosureScrolls.set(det.dataset.disclosureKey, { scrollTop: body.scrollTop, atBottom });
      }
    });

    const built = buildStreamItems(detail);
    if (built.isEmpty) {
      bodyEl.innerHTML = built.emptyHtml;
    } else {
      const oldByKey = new Map();
      for (const child of Array.from(existingWrap.children)) {
        const k = child.dataset.turnKey || child.dataset.streamPart;
        if (k) oldByKey.set(k, child);
      }

      const keptKeys = new Set();
      let cursor = existingWrap.firstElementChild;

      for (const item of built.items) {
        keptKeys.add(item.key);
        const oldNode = oldByKey.get(item.key);

        if (oldNode && oldNode.dataset.turnSig && oldNode.dataset.turnSig === item.sig) {
          // Unchanged turn — skip HTML/markdown rebuild and keep DOM node intact
          if (item.isTurn) skippedTurns += 1;
          if (oldNode !== cursor) {
            existingWrap.insertBefore(oldNode, cursor);
          } else {
            cursor = cursor.nextElementSibling;
          }
        } else if (oldNode) {
          // Changed item (typically the active streaming turn) — rebuild only this element
          if (item.isTurn) rebuiltTurns += 1;
          const nextNode = parseSingleElement(item.renderHtml());
          if (nextNode) {
            existingWrap.replaceChild(nextNode, oldNode);
            if (oldNode === cursor) {
              cursor = nextNode.nextElementSibling;
            }
          }
        } else {
          if (item.isTurn) rebuiltTurns += 1;
          const nextNode = parseSingleElement(item.renderHtml());
          if (nextNode) {
            existingWrap.insertBefore(nextNode, cursor);
          }
        }
      }

      // Remove any obsolete children (e.g. pending-user once reconciled, or live-footer when idle)
      for (const child of Array.from(existingWrap.children)) {
        const k = child.dataset.turnKey || child.dataset.streamPart;
        if (!k || !keptKeys.has(k)) {
          child.remove();
        }
      }

      // Restore disclosure scroll positions and auto-scroll live thinking streams
      existingWrap.querySelectorAll("details[data-disclosure-key]").forEach((det) => {
        if (!det.open) return;
        const body = det.querySelector(".disclosure-body");
        if (!body) return;
        const prev = disclosureScrolls.get(det.dataset.disclosureKey);
        if (body.dataset.liveAutoscroll === "1" && (!prev || prev.atBottom)) {
          body.scrollTop = body.scrollHeight;
        } else if (prev) {
          body.scrollTop = prev.scrollTop;
        }
      });
    }
  }

  const renderMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
  recordStreamRender({
    renderMs,
    turnCount: detail.messages?.length || 0,
    rebuiltTurns,
    skippedTurns,
    payloadKB,
  });

  if (state.preserveScrollAnchor && (detail.messages?.length || 0) > state.preserveScrollAnchor.prevMsgCount) {
    const anchor = state.preserveScrollAnchor;
    state.preserveScrollAnchor = null;
    const delta = bodyEl.scrollHeight - anchor.prevScrollHeight;
    state.programmaticScroll = true;
    bodyEl.scrollTop = Math.max(0, anchor.prevScrollTop + delta);
    state.programmaticScrollTop = bodyEl.scrollTop;
    requestAnimationFrame(() => {
      state.programmaticScroll = false;
      updateScrollToBottomBtn();
    });
  } else if (shouldForceScrollBottom) {
    state.streamPinnedToBottom = true;
    scrollStreamToBottom();
  } else {
    state.programmaticScroll = true;
    bodyEl.scrollTop = prevTop;
    requestAnimationFrame(() => {
      state.programmaticScroll = false;
      updateScrollToBottomBtn();
    });
  }
}

// ==================== COMPOSER RENDERING ====================

function getFilteredSlashCommands() {
  const txt = state.composerText;
  if (!txt.startsWith("/") || txt.includes("\n")) return [];
  const token = txt.slice(1).split(/\s+/)[0].toLowerCase();
  return (state.slashCommands || [])
    .filter((c) => !token || c.name.toLowerCase().includes(token) || (c.description || "").toLowerCase().includes(token))
    .slice(0, 12);
}

function renderComposer(force = false) {
  const dock = document.getElementById("stage-composer");
  if (!dock) return;

  const surface = getSelectedSurface();
  const shouldShow =
    state.navTab === "sessions" &&
    surface &&
    surface.kind !== "markdown" &&
    surface.kind !== "browser" &&
    state.surfaceMode === "stream";

  if (!shouldShow) {
    dock.innerHTML = "";
    return;
  }

  const isRunning =
    surface.state === "running" ||
    (state.surfaceDetail?.surface?.id === surface.id && Boolean(state.surfaceDetail?.liveStream?.isStreaming));
  const currentModel = state.surfaceDetail?.telemetry?.model || "Model";

  // Mount skeleton once to preserve textarea focus & cursor
  if (force || !dock.querySelector("#composer-input")) {
    dock.innerHTML = `
      <div class="composer-dock">
        <div class="composer-inner">
          <div id="composer-popover"></div>
          <div class="composer-box" id="composer-dropzone">
            <div id="composer-attachments"></div>
            <textarea id="composer-input" class="composer-input" rows="1" placeholder="Message ${escapeHtml(providerLabel(surface.agentKind))}... (type / for commands)"></textarea>
            <div class="composer-bar">
              <div class="composer-bar-left">
                <input type="file" id="composer-file-input" hidden multiple />
                <button type="button" class="icon-btn" style="width:28px;height:28px;" title="Attach file or image" data-attach-trigger>${icon("paperclip", 15)}</button>
                <button type="button" class="chip-trigger" id="composer-mode-btn" data-cycle-composer-mode></button>
                <button type="button" class="chip-trigger" id="composer-model-btn" data-toggle-model-pop></button>
              </div>
              <div class="composer-bar-right">
                <button type="button" class="stop-btn" id="composer-stop-btn" title="Interrupt agent (Esc)" data-surf-interrupt="soft" style="display:none;">${icon("stop", 12)}</button>
                <button type="button" class="send-btn" id="composer-send-btn" title="Send (Enter)">${icon("send", 14)}</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  const ta = dock.querySelector("#composer-input");
  if (ta && ta.value !== state.composerText) {
    ta.value = state.composerText;
    autoResizeTextarea(ta);
  }
  if (ta) {
    ta.placeholder =
      state.composerMode === "shell"
        ? "Run shell command..."
        : state.composerMode === "hook"
        ? "Send via cmux agent hook inbox..."
        : `Message ${providerLabel(surface.agentKind)}... (type / for commands)`;
  }

  const modeBtn = dock.querySelector("#composer-mode-btn");
  if (modeBtn) {
    const label = state.composerMode === "ask" ? "Ask" : state.composerMode === "shell" ? "Shell" : "Hook";
    modeBtn.className = `chip-trigger ${state.composerMode !== "ask" ? "active" : ""}`;
    modeBtn.innerHTML = `<span>${label}</span>`;
    modeBtn.title = "Switch delivery mode (Ask / Shell / Hook)";
  }

  const modelBtn = dock.querySelector("#composer-model-btn");
  if (modelBtn) {
    modelBtn.className = `chip-trigger ${state.modelPopoverOpen ? "active" : ""}`;
    modelBtn.innerHTML = `${icon("cpu", 13)}<span>${escapeHtml(currentModel)}</span>`;
  }

  const stopBtn = dock.querySelector("#composer-stop-btn");
  if (stopBtn) stopBtn.style.display = isRunning ? "inline-flex" : "none";

  const sendBtn = dock.querySelector("#composer-send-btn");
  if (sendBtn) sendBtn.disabled = state.sending || (!state.composerText.trim() && state.attachments.length === 0);

  // Attachments strip
  const attEl = dock.querySelector("#composer-attachments");
  if (attEl) {
    attEl.innerHTML = state.attachments.length > 0
      ? `<div class="composer-attachments">${state.attachments.map((a, i) => `
          <span class="attach-pill">
            <span class="mono">${escapeHtml(a.filename)}</span>
            <button type="button" data-remove-attach="${i}" aria-label="Remove">${icon("x", 12)}</button>
          </span>
        `).join("")}</div>`
      : "";
  }

  // Popovers (Slash commands OR Model selector)
  const popEl = dock.querySelector("#composer-popover");
  if (popEl) {
    const slashItems = state.slashOpen ? getFilteredSlashCommands() : [];
    if (slashItems.length > 0) {
      if (state.slashIndex >= slashItems.length) state.slashIndex = 0;
      popEl.innerHTML = `
        <div class="popover-panel">
          <div class="popover-head"><span>Slash Commands</span><span class="mono">↵ to insert</span></div>
          ${slashItems.map((cmd, idx) => `
            <button type="button" class="popover-row ${idx === state.slashIndex ? "selected" : ""}" data-pick-slash="${escapeHtml(cmd.command)}">
              <span class="mono" style="font-weight:500;">${escapeHtml(cmd.command)}</span>
              <span class="popover-row-desc">${escapeHtml(cmd.description || "")}</span>
            </button>
          `).join("")}
        </div>
      `;
    } else if (state.modelPopoverOpen) {
      const kind = surface.agentKind === "shell" ? "claude" : surface.agentKind;
      const prov = state.providerCatalog.find((p) => p.provider === kind) || state.providerCatalog[0];
      const models = prov?.models || [];
      popEl.innerHTML = `
        <div class="popover-panel">
          <div class="popover-head">
            <span>Switch Model (${escapeHtml(prov?.label || providerLabel(kind))})</span>
            <button type="button" class="icon-btn" style="width:22px;height:22px;" data-toggle-model-pop>${icon("x", 13)}</button>
          </div>
          ${models.length === 0 ? `
            <div style="padding:10px;font-size:12.5px;color:var(--ink-muted);">No discovered models for this provider.</div>
          ` : models.map((m) => `
            <button type="button" class="popover-row" data-switch-model="${escapeHtml(m.id)}">
              <span style="font-weight:500;">${escapeHtml(m.displayName)}</span>
              <span class="popover-row-desc">${escapeHtml(m.description || m.id)}</span>
            </button>
          `).join("")}
        </div>
      `;
    } else {
      popEl.innerHTML = "";
    }
  }
}

function autoResizeTextarea(ta) {
  ta.style.height = "auto";
  ta.style.height = `${Math.min(180, Math.max(42, ta.scrollHeight))}px`;
}

// ==================== MODAL RENDERING ====================

function renderModal() {
  const root = document.getElementById("modal-root");
  if (!root) return;
  if (!state.modal) {
    root.innerHTML = "";
    return;
  }
  if (state.modal === "spawn") {
    root.innerHTML = renderSpawnModal(state);
  } else if (state.modal === "inspector") {
    root.innerHTML = renderInspectorDrawer(state, getSelectedWorkspace(), getSelectedSurface());
  } else if (state.modal === "agent-msg") {
    root.innerHTML = renderAgentMessageModal(state);
  } else if (state.modal === "lightbox") {
    root.innerHTML = renderLightboxModal(state.lightboxSrc);
  } else if (state.modal === "analytics") {
    root.innerHTML = renderAnalyticsModal(state);
  }
}

function renderAll(forceBody = false) {
  const app = document.getElementById("app");
  if (app) app.dataset.mobileView = state.mobileView;
  renderSidebarHeader();
  renderNavTabs();
  renderSidebarOfflineAndAttention();
  renderSidebarControls();
  renderSidebarList();
  renderStageHeader();
  renderStageConnBanner();
  renderStageFeed();
  renderStageBody(forceBody);
  renderComposer();
  renderModal();
}

// ==================== DATA LOADING ====================

async function loadProviders() {
  try {
    const catalog = await apiGet("/api/models");
    state.providerCatalog = Array.isArray(catalog) ? catalog : [];
    const first = state.providerCatalog.find((p) => p.provider === state.spawn.provider) || state.providerCatalog[0];
    if (first && !state.spawn.model) {
      state.spawn.model = first.defaultModelId || first.models?.[0]?.id || "";
      const m = first.models?.find((x) => x.id === state.spawn.model) || first.models?.[0];
      state.spawn.effort = m?.defaultEffortId || m?.efforts?.[0]?.id || "";
    }
    const relProv = state.providerCatalog.find((p) => p.provider === state.relay.provider) || state.providerCatalog[0];
    if (relProv && !state.relay.model) {
      state.relay.model = relProv.defaultModelId || relProv.models?.[0]?.id || "";
      const m = relProv.models?.find((x) => x.id === state.relay.model) || relProv.models?.[0];
      state.relay.effort = m?.defaultEffortId || m?.efforts?.[0]?.id || "";
    }
  } catch {}
}

async function selectSurface(workspaceId, surfaceId, { switchToDetail = true, keepScrollAnchor = false, restoredMode = null } = {}) {
  const changed = state.selectedSurfaceId !== surfaceId || state.selectedWorkspaceId !== workspaceId;
  if (changed && state.selectedSurfaceId) {
    if (state.composerText) state.draftsBySurface.set(state.selectedSurfaceId, state.composerText);
    else state.draftsBySurface.delete(state.selectedSurfaceId);
    state.composerText = state.draftsBySurface.get(surfaceId) || "";
    state.attachments = [];
  }

  state.selectedWorkspaceId = workspaceId;
  state.selectedSurfaceId = surfaceId;
  state.navTab = "sessions";
  if (switchToDetail) state.mobileView = "detail";

  if (changed) {
    state.surfaceLoadSeq += 1;
    state.surfaceDetail = null;
    state.loadingSurface = true;
    state.streamPinnedToBottom = true;
    state.messageLimit = defaultMessageLimit();
    state.activeDocPath = null;
    state.activeDocContent = null;
    state.gitDiff = null;
    state.slashOpen = false;
    state.modelPopoverOpen = false;
    state.lastStreamSig = "";
    state.lastFeedSig = "";
    state.lastDetailPayloadKB = 0;
    if (state.pendingTurn && state.pendingTurn.surfaceId !== surfaceId) {
      state.pendingTurn = null;
    }
    track("feature_use", { feature: "select_surface" });
    setBreadcrumb("select_surface");
  } else if (switchToDetail && !keepScrollAnchor) {
    state.streamPinnedToBottom = true;
  }

  const seq = state.surfaceLoadSeq;
  const surface = getSelectedSurface();
  if (surface) {
    if (surface.kind === "markdown") state.surfaceMode = "docs";
    else if (surface.kind === "browser") state.surfaceMode = "browser";
    else if (changed) {
      state.surfaceMode = restoredMode || (surface.agentKind === "shell" ? "cli" : "stream");
    }
  }

  saveNavSession();
  renderAll(true);
  if (changed) {
    document.querySelector("#sidebar-list .surface-row.active")?.scrollIntoView({ block: "nearest" });
  }
  if (!changed && switchToDetail && !keepScrollAnchor && state.surfaceMode === "stream") {
    scrollStreamToBottom();
  }
  socket?.watch(workspaceId, surfaceId, state.messageLimit);

  try {
    const detail = await apiGet(
      `/api/surface?workspaceId=${encodeURIComponent(workspaceId)}&surfaceId=${encodeURIComponent(surfaceId)}&limit=${state.messageLimit}`
    );
    if (state.selectedSurfaceId === surfaceId && seq === state.surfaceLoadSeq) {
      state.loadingSurface = false;
      applySurfaceDetail(detail, true);
      loadSlashCommands(detail.surface.agentKind, detail.surface.cwd || getSelectedWorkspace()?.cwd);
      loadWorkspaceMdFiles(detail.surface.cwd || getSelectedWorkspace()?.cwd);
    }
  } catch (err) {
    if (state.selectedSurfaceId === surfaceId && seq === state.surfaceLoadSeq) {
      state.loadingSurface = false;
      renderStageBody(true);
    }
    toast(err.message || "Failed to load surface", true);
  }
}

let pendingDetailApply = null;
let detailApplyTimer = null;
let detailApplyRaf = 0;

function scheduleSurfaceDetailApply(detail) {
  if (!detail || detail.surface?.id !== state.selectedSurfaceId) return;
  if (typeof detail._payloadKB === "number") {
    state.lastDetailPayloadKB = detail._payloadKB;
  }
  const isNewOrSettled =
    !state.surfaceDetail ||
    state.surfaceDetail.surface?.id !== detail.surface?.id ||
    (detail.surface?.state !== "running" && !detail.liveStream?.isStreaming);

  if (isNewOrSettled) {
    if (detailApplyTimer) {
      clearTimeout(detailApplyTimer);
      detailApplyTimer = null;
    }
    if (detailApplyRaf) {
      cancelAnimationFrame(detailApplyRaf);
      detailApplyRaf = 0;
    }
    pendingDetailApply = null;
    applySurfaceDetail(detail, false);
    return;
  }

  pendingDetailApply = detail;
  if (detailApplyTimer || detailApplyRaf) return;
  const throttleMs = window.innerWidth < 920 ? 120 : 60;
  detailApplyTimer = setTimeout(() => {
    detailApplyTimer = null;
    detailApplyRaf = requestAnimationFrame(() => {
      detailApplyRaf = 0;
      const d = pendingDetailApply;
      pendingDetailApply = null;
      if (d && d.surface?.id === state.selectedSurfaceId) {
        applySurfaceDetail(d, false);
      }
    });
  }, throttleMs);
}

function applySurfaceDetail(detail, force = false) {
  const prevMsgCount = state.surfaceDetail?.totalMessageCount ?? state.surfaceDetail?.messages?.length ?? 0;
  const nextMsgCount = detail?.totalMessageCount ?? detail?.messages?.length ?? 0;
  if (typeof detail?._payloadKB === "number") {
    state.lastDetailPayloadKB = detail._payloadKB;
  }
  state.surfaceDetail = detail;
  state.loadingSurface = false;
  if (detail.surface.kind === "markdown" && state.surfaceMode === "stream") {
    state.surfaceMode = "docs";
  } else if (detail.surface.kind === "browser" && state.surfaceMode === "stream") {
    state.surfaceMode = "browser";
  } else if (
    detail.modeDefault === "terminal" &&
    state.surfaceMode === "stream" &&
    !state.userChosenModeForSurface.has(detail.surface.id)
  ) {
    state.surfaceMode = "cli";
  }
  renderStageHeader();
  renderStageFeed();
  renderStageBody(force);
  renderComposer();

  const stillRunning = detail.surface?.state === "running" || Boolean(detail.liveStream?.isStreaming);
  if (
    !state.pendingTurn &&
    (stillRunning || nextMsgCount > prevMsgCount)
  ) {
    markPromptFirstUpdate();
  } else if (stillRunning && (detail.liveStream?.thinking || detail.liveStream?.text)) {
    markPromptFirstUpdate();
  }
  if (!stillRunning && !state.pendingTurn) {
    markPromptDone();
  }
}

async function loadAnalytics(hours = state.analytics.hours) {
  state.analytics.hours = hours;
  state.analytics.loading = true;
  state.analytics.error = "";
  if (state.modal === "analytics") renderModal();
  try {
    const summary = await apiGet(`/api/telemetry/summary?hours=${encodeURIComponent(hours)}`);
    state.analytics.summary = summary;
  } catch (err) {
    state.analytics.error = err.message || "Failed to load analytics";
  } finally {
    state.analytics.loading = false;
    if (state.modal === "analytics") renderModal();
  }
}

async function loadSlashCommands(agentKind, cwd) {
  try {
    const qs = new URLSearchParams({ agent: agentKind || "claude" });
    if (cwd) qs.set("cwd", cwd);
    const list = await apiGet(`/api/slash-commands?${qs.toString()}`);
    state.slashCommands = Array.isArray(list) ? list : [];
  } catch {
    state.slashCommands = [];
  }
}

async function loadWorkspaceMdFiles(cwd) {
  if (!cwd) {
    state.workspaceMdFiles = [];
    return;
  }
  try {
    const files = await apiGet(`/api/workspace-files?cwd=${encodeURIComponent(cwd)}`);
    state.workspaceMdFiles = Array.isArray(files) ? files : [];
    if (state.surfaceMode === "docs") renderStageBody(true);
  } catch {
    state.workspaceMdFiles = [];
  }
}

async function openFileInDocs(filePath) {
  const cwd = state.surfaceDetail?.surface?.cwd || getSelectedWorkspace()?.cwd || "";
  try {
    const qs = new URLSearchParams({ path: filePath });
    if (cwd) qs.set("cwd", cwd);
    const preview = await apiGet(`/api/file?${qs.toString()}`);
    state.activeDocPath = preview.path || filePath;
    state.activeDocContent = preview;
    state.surfaceMode = "docs";
    renderStageHeader();
    renderStageBody(true);
    renderComposer();
  } catch (err) {
    toast(err.message || "Could not read file", true);
  }
}

async function loadGitDiff() {
  const cwd = state.surfaceDetail?.surface?.cwd || getSelectedWorkspace()?.cwd || "";
  if (!cwd) {
    state.gitDiff = null;
    renderStageBody(true);
    return;
  }
  state.loadingDiff = true;
  renderStageBody(true);
  try {
    state.gitDiff = await apiGet(`/api/git?cwd=${encodeURIComponent(cwd)}&source=${encodeURIComponent(state.diffSource)}`);
  } catch (err) {
    toast(err.message || "Git diff failed", true);
  } finally {
    state.loadingDiff = false;
    if (state.surfaceMode === "diff") renderStageBody(true);
  }
}

async function loadInboxData() {
  try {
    const msgs = await apiGet("/api/agent-messages?limit=40");
    state.agentMessages = Array.isArray(msgs) ? msgs : [];
  } catch {}
  if (state.navTab === "inbox") renderStageBody(true);
}

async function loadVault() {
  state.vault.loading = true;
  if (state.navTab === "vault") renderStageBody(true);
  try {
    const q = state.vault.query.trim();
    let items = [];
    if (q) {
      const searched = await apiGet(`/api/vault/search?q=${encodeURIComponent(q)}&limit=35`).catch(() => null);
      if (Array.isArray(searched)) {
        items = state.vault.agent === "all"
          ? searched
          : searched.filter((s) => (s.agent || "").toLowerCase() === state.vault.agent);
      } else {
        const qs = new URLSearchParams({ q });
        if (state.vault.agent !== "all") qs.set("agent", state.vault.agent);
        items = await apiGet(`/api/vault?${qs.toString()}`);
      }
    } else {
      const qs = new URLSearchParams();
      if (state.vault.agent !== "all") qs.set("agent", state.vault.agent);
      items = await apiGet(`/api/vault?${qs.toString()}`);
    }
    state.vault.items = Array.isArray(items) ? items : [];
  } catch (err) {
    toast(err.message || "Vault load failed", true);
  } finally {
    state.vault.loading = false;
    if (state.navTab === "vault") renderStageBody(true);
  }
}

async function loadInspectorData(workspaceId) {
  if (!workspaceId) return;
  try {
    const [statusRes, todosRes] = await Promise.all([
      apiGet(`/api/workspace-status?workspaceId=${encodeURIComponent(workspaceId)}`).catch(() => null),
      apiGet(`/api/todos?workspaceId=${encodeURIComponent(workspaceId)}`).catch(() => null),
    ]);
    state.inspector.statusLane = statusRes?.status || statusRes?.lane || "auto";
    state.inspector.todos = Array.isArray(todosRes?.todos) ? todosRes.todos : Array.isArray(todosRes?.items) ? todosRes.items : Array.isArray(todosRes) ? todosRes : [];
    if (state.modal === "inspector") renderModal();
  } catch {}
}

// ==================== ACTIONS ====================

async function syncActiveSurface({ force = false } = {}) {
  if (!state.selectedWorkspaceId || !state.selectedSurfaceId) return;
  const wsId = state.selectedWorkspaceId;
  const surfId = state.selectedSurfaceId;
  try {
    const detail = await apiGet(
      `/api/surface?workspaceId=${encodeURIComponent(wsId)}&surfaceId=${encodeURIComponent(surfId)}&limit=${state.messageLimit}`
    );
    if (state.selectedSurfaceId === surfId) {
      applySurfaceDetail(detail, force);
    }
  } catch {}
}

async function sendComposer() {
  const surface = getSelectedSurface();
  if (!surface || state.sending) return;

  const textParts = [];
  if (state.attachments.length > 0) {
    textParts.push(state.attachments.map((a) => a.filePath).join(" "));
  }
  if (state.composerText.trim()) {
    textParts.push(state.composerText.trim());
  }
  const fullText = textParts.join("\n").trim();
  if (!fullText) return;

  const prevText = state.composerText;
  const prevAttachments = [...state.attachments];
  const isHookMode = state.composerMode === "hook";
  const detailMsgs = state.surfaceDetail?.messages || [];
  const traceId = startPromptTrace({
    agentKind: surface.agentKind,
    mode: state.composerMode,
    turnCount: detailMsgs.length,
  });

  // Instant optimistic UI: clear composer & show user turn + live streaming indicator immediately (<16ms)
  state.sending = true;
  state.composerText = "";
  state.draftsBySurface.delete(surface.id);
  state.attachments = [];
  state.slashOpen = false;
  state.streamPinnedToBottom = true;
  if (!isHookMode) {
    state.pendingTurn = {
      surfaceId: surface.id,
      text: fullText,
      sentAt: Date.now(),
      baselineCount: state.surfaceDetail?.totalMessageCount ?? detailMsgs.length,
      justSent: true,
    };
  }
  const ta = document.getElementById("composer-input");
  if (ta) {
    ta.value = "";
    autoResizeTextarea(ta);
  }
  renderComposer();
  if (state.surfaceMode === "stream" && state.surfaceDetail) {
    renderStageBody(false);
  }

  try {
    if (isHookMode) {
      await apiAction("send_agent_message", {
        targetWorkspaceId: state.selectedWorkspaceId,
        targetSurfaceId: surface.id,
        text: fullText,
        deliveryMode: "hook",
      });
      markPromptAck(traceId, true);
      toast("Sent to agent inbox");
    } else {
      await apiAction("send_prompt", {
        workspaceId: state.selectedWorkspaceId,
        surfaceId: surface.id,
        text: fullText,
        submit: true,
      });
      markPromptAck(traceId, true);
    }
    socket?.refresh();
    // Follow-up fast sync only if WS hasn't pushed since this prompt was sent
    const sentAt = state.pendingTurn?.sentAt || Date.now();
    setTimeout(() => {
      if (state.lastWsSurfacePushAt < sentAt) {
        syncActiveSurface();
      }
    }, 450);
  } catch (err) {
    markPromptAck(traceId, false, err?.message || "Failed to send");
    // Clean optimistic rollback on error
    state.pendingTurn = null;
    if (!state.composerText) {
      state.composerText = prevText;
      state.attachments = prevAttachments;
    }
    toast(err.message || "Failed to send", true);
    renderStageBody(true);
  } finally {
    state.sending = false;
    renderComposer();
    if (window.innerWidth >= 920) {
      document.getElementById("composer-input")?.focus();
    }
  }
}

async function handleFileUploads(files) {
  for (const file of Array.from(files || [])) {
    try {
      const res = await uploadFile(file);
      state.attachments.push(res);
      renderComposer();
      toast(`Attached ${res.filename}`);
    } catch (err) {
      toast(err.message || "Upload failed", true);
    }
  }
}

function openRelayWithContent(text, fromLabel) {
  state.relay.content = text || "";
  state.relay.fromLabel = fromLabel || getSelectedSurface()?.title || "cmux Orbit";
  if (!state.relay.spawnWorkspaceId && state.selectedWorkspaceId) {
    state.relay.spawnWorkspaceId = state.selectedWorkspaceId;
  }
  state.navTab = "relay";
  state.mobileView = "detail";
  renderAll(true);
}

// ==================== DASHBOARD SYNC ====================

function applyDashboard(snap) {
  state.dashboard = snap;
  state.cmuxConnected = snap?.cmuxConnected !== false;

  if (!state.relay.spawnWorkspaceId && snap?.workspaces?.[0]?.id) {
    state.relay.spawnWorkspaceId = snap.workspaces[0].id;
  }

  const isDesktop = window.innerWidth >= 920;

  // On initial load, restore saved surface (or URL hash deep-link) if present, else pick Mac's focused surface
  if (!state.selectedSurfaceId && snap?.workspaces?.length > 0) {
    const saved = loadNavSession();
    let targetWs = null;
    let targetSurf = null;
    if (saved.surfaceId) {
      for (const w of snap.workspaces) {
        const s = (w.surfaces || []).find((x) => x.id === saved.surfaceId);
        if (s) {
          targetWs = w;
          targetSurf = s;
          break;
        }
      }
    }
    if (!targetWs || !targetSurf) {
      targetWs = snap.workspaces.find((w) => w.isSelected) || snap.workspaces[0];
      targetSurf = targetWs.surfaces?.find((s) => s.isFocused) || targetWs.surfaces?.[0];
    }
    if (targetWs && targetSurf) {
      const shouldDetail = isDesktop || saved.fromHash || saved.mobileView === "detail";
      selectSurface(targetWs.id, targetSurf.id, {
        switchToDetail: shouldDetail,
        restoredMode: saved.surfaceMode,
      });
      return;
    }
  }

  // Recover gracefully if the currently selected surface was closed in cmux
  if (state.selectedSurfaceId && snap?.workspaces?.length > 0 && !state.loadingSurface) {
    const stillExists = snap.workspaces.some((w) =>
      (w.surfaces || []).some((s) => s.id === state.selectedSurfaceId)
    );
    if (!stillExists) {
      const prevWs = snap.workspaces.find((w) => w.id === state.selectedWorkspaceId) || snap.workspaces[0];
      const nextSurf = prevWs?.surfaces?.[0];
      if (prevWs && nextSurf) {
        selectSurface(prevWs.id, nextSurf.id, { switchToDetail: isDesktop || state.mobileView === "detail" });
        return;
      }
      state.selectedSurfaceId = null;
      state.surfaceDetail = null;
    }
  }

  renderSidebarHeader();
  renderNavTabs();
  renderSidebarOfflineAndAttention();
  renderSidebarControls();
  renderSidebarList();
  renderStageConnBanner();
  if (state.navTab === "sessions") {
    renderStageHeader();
  } else if (state.navTab === "inbox") {
    renderStageBody(true);
  }
}

// ==================== EVENT DELEGATION ====================

function setupEvents() {
  // Click delegation
  document.addEventListener("click", async (e) => {
    const target = e.target;

    // Dismiss composer popovers when clicking outside
    if (
      (state.modelPopoverOpen || state.slashOpen) &&
      !target.closest("#composer-popover") &&
      !target.closest("[data-toggle-model-pop]") &&
      !target.closest("#composer-input")
    ) {
      state.modelPopoverOpen = false;
      state.slashOpen = false;
      renderComposer();
    }

    // Close modal on scrim click or close button
    const closeBtn = target.closest("[data-close-modal]");
    if (closeBtn) {
      if (closeBtn.classList.contains("scrim") && target !== closeBtn) {
        // clicked inside modal card, ignore
      } else {
        state.modal = null;
        renderModal();
        return;
      }
    }

    // Security Badge & Sign Out
    if (target.closest("[data-security-info]")) {
      const auth = state.authStatus;
      const summary = auth
        ? `${auth.email || auth.authMethod} · E2EE ${auth.e2eeKeyId || "active"}`
        : "E2EE active";
      if (auth && auth.authMethod !== "loopback" && auth.authMethod !== "cloudflare_access") {
        if (window.confirm(`${summary}\n\nSign out of this Orbit session?`)) {
          await logoutOrbit();
          window.location.reload();
        }
      } else {
        toast(summary);
      }
      return;
    }

    // Theme & Caffeine
    if (target.closest("[data-toggle-theme]")) {
      toggleTheme();
      return;
    }
    if (target.closest("[data-toggle-caffeine]")) {
      const cur = !!state.dashboard?.hostStatus?.caffeineEnabled;
      try {
        await apiAction("toggle_caffeine", { enabled: !cur });
        toast(!cur ? "Mac keep-awake enabled" : "Mac keep-awake disabled");
        socket?.refresh();
      } catch (err) {
        toast(err.message, true);
      }
      return;
    }
    if (target.closest("[data-launch-cmux]")) {
      apiAction("launch_cmux").then(() => toast("Launching cmux on Mac...")).catch((err) => toast(err.message, true));
      return;
    }
    if (target.closest("[data-retry-ws]")) {
      socket?.ensureConnected();
      syncActiveSurface();
      toast("Reconnecting...");
      return;
    }
    if (target.closest("[data-refresh-all]")) {
      track("feature_use", { feature: "manual_refresh" });
      socket?.refresh();
      if (state.navTab === "inbox") loadInboxData();
      if (state.navTab === "vault") loadVault();
      toast("Refreshed");
      return;
    }

    // Primary Navigation Tabs
    const navBtn = target.closest("[data-nav-tab]");
    if (navBtn) {
      const tab = navBtn.dataset.navTab;
      state.navTab = tab;
      if (tab === "sessions") {
        state.mobileView = window.innerWidth < 920 ? "list" : "detail";
      } else {
        state.mobileView = "detail";
        if (tab === "inbox") loadInboxData();
        if (tab === "vault" && state.vault.items.length === 0) loadVault();
      }
      renderAll(true);
      return;
    }

    // Mobile Back
    if (target.closest("[data-mobile-back]")) {
      state.mobileView = "list";
      if (state.navTab !== "sessions") state.navTab = "sessions";
      saveNavSession();
      renderAll(true);
      return;
    }

    // Sidebar filter
    const filterBtn = target.closest("[data-filter]");
    if (filterBtn) {
      state.filterMode = filterBtn.dataset.filter;
      renderSidebarControls();
      renderSidebarList();
      return;
    }

    // Toggle workspace collapse
    const wsBtn = target.closest("[data-toggle-ws]");
    if (wsBtn) {
      const id = wsBtn.dataset.toggleWs;
      if (state.collapsedWorkspaces.has(id)) state.collapsedWorkspaces.delete(id);
      else state.collapsedWorkspaces.add(id);
      renderSidebarList();
      return;
    }

    // Select surface
    const surfBtn = target.closest("[data-select-surface]");
    if (surfBtn) {
      selectSurface(surfBtn.dataset.selectWs, surfBtn.dataset.selectSurface, { switchToDetail: true });
      return;
    }

    // Jump to surface (from Inbox / Notifications)
    const jumpBtn = target.closest("[data-jump-surface]");
    if (jumpBtn) {
      const wsId = jumpBtn.dataset.jumpWs || findWorkspaceIdForSurface(jumpBtn.dataset.jumpSurface);
      if (wsId) selectSurface(wsId, jumpBtn.dataset.jumpSurface, { switchToDetail: true });
      return;
    }

    // Surface mode switch
    const modeBtn = target.closest("[data-surface-mode]");
    if (modeBtn) {
      state.surfaceMode = modeBtn.dataset.surfaceMode;
      if (state.selectedSurfaceId) state.userChosenModeForSurface.add(state.selectedSurfaceId);
      track("feature_use", { feature: "switch_mode", mode: state.surfaceMode });
      setBreadcrumb("switch_mode");
      saveNavSession();
      renderStageHeader();
      renderStageBody(true);
      renderComposer();
      if (state.surfaceMode === "diff") loadGitDiff();
      if (state.surfaceMode === "docs") {
        loadWorkspaceMdFiles(state.surfaceDetail?.surface?.cwd || getSelectedWorkspace()?.cwd);
      }
      return;
    }

    // Open Modals
    const modalBtn = target.closest("[data-open-modal]");
    if (modalBtn) {
      const m = modalBtn.dataset.openModal;
      if (m === "spawn") {
        state.spawn.target = "workspace";
        state.spawn.cwd = getSelectedWorkspace()?.cwd || state.dashboard?.recentDirectories?.[0]?.path || "";
        state.spawn.dirBrowser = null;
      } else if (m === "inspector") {
        loadInspectorData(state.selectedWorkspaceId);
      } else if (m === "agent-msg") {
        state.agentMsgDraft = { targetKey: "", deliveryMode: "hook", replyToMessageId: "", replySender: "", text: "" };
      } else if (m === "analytics") {
        state.modal = m;
        renderModal();
        loadAnalytics(state.analytics.hours);
        return;
      }
      state.modal = m;
      renderModal();
      return;
    }

    // Analytics Modal Controls
    const anHoursBtn = target.closest("[data-analytics-hours]");
    if (anHoursBtn) {
      const h = Number(anHoursBtn.dataset.analyticsHours) || 24;
      loadAnalytics(h);
      return;
    }
    if (target.closest("[data-analytics-refresh]")) {
      loadAnalytics(state.analytics.hours);
      return;
    }
    if (target.closest("[data-analytics-copy]")) {
      if (state.analytics.summary) {
        copyText(JSON.stringify(state.analytics.summary, null, 2), "Analytics report copied");
      }
      return;
    }
    if (target.closest("[data-analytics-clear]")) {
      fetch("/api/telemetry/clear", {
        method: "POST",
        headers: { "X-Orbit-Request": "1", ...(localStorage.getItem("orbit_auth_token") ? { "X-Orbit-Token": localStorage.getItem("orbit_auth_token") } : {}) },
        credentials: "same-origin",
      })
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          toast("Telemetry log cleared");
          loadAnalytics(state.analytics.hours);
        })
        .catch((err) => toast(err.message || "Clear failed", true));
      return;
    }

    if (target.closest("[data-spawn-tab-here]")) {
      state.spawn.target = "surface";
      state.spawn.cwd = getSelectedWorkspace()?.cwd || "";
      state.spawn.dirBrowser = null;
      state.modal = "spawn";
      renderModal();
      return;
    }

    if (target.closest("[data-quick-relay]")) {
      const msgs = state.surfaceDetail?.messages || [];
      const lastAssist = [...msgs].reverse().find((m) => m.role === "assistant") || msgs[msgs.length - 1];
      openRelayWithContent(lastAssist?.text || state.activeDocContent?.content || "", getSelectedSurface()?.title);
      return;
    }

    // Stream actions
    if (target.closest("[data-scroll-bottom]")) {
      track("scroll_ux", { action: "jump_to_latest" });
      state.streamPinnedToBottom = true;
      scrollStreamToBottom({ smooth: true });
      return;
    }

    const loadEarlierBtn = target.closest("[data-load-earlier]");
    if (loadEarlierBtn) {
      const wsId = state.selectedWorkspaceId;
      const surfId = state.selectedSurfaceId;
      if (!wsId || !surfId) return;
      track("scroll_ux", { action: "load_earlier" });
      setBreadcrumb("load_earlier");
      const bodyEl = document.getElementById("stage-body");
      const prevScrollHeight = bodyEl ? bodyEl.scrollHeight : 0;
      const prevScrollTop = bodyEl ? bodyEl.scrollTop : 0;
      const prevMsgCount = state.surfaceDetail?.messages?.length || 0;
      state.streamPinnedToBottom = false;
      state.programmaticScroll = false;
      if (bodyEl) {
        state.preserveScrollAnchor = { prevScrollHeight, prevScrollTop, prevMsgCount };
      }
      state.messageLimit += 40;
      const nextLimit = state.messageLimit;
      const seq = state.surfaceLoadSeq;
      loadEarlierBtn.disabled = true;
      loadEarlierBtn.textContent = "Loading earlier turns…";
      socket?.watch(wsId, surfId, nextLimit);
      try {
        const detail = await apiGet(
          `/api/surface?workspaceId=${encodeURIComponent(wsId)}&surfaceId=${encodeURIComponent(surfId)}&limit=${nextLimit}`
        );
        if (state.selectedSurfaceId === surfId && seq === state.surfaceLoadSeq) {
          applySurfaceDetail(detail, true);
        }
      } catch (err) {
        state.preserveScrollAnchor = null;
        loadEarlierBtn.disabled = false;
        toast(err.message || "Failed to load earlier turns", true);
      }
      return;
    }

    const copyCodeBtn = target.closest("[data-copy-code]");
    if (copyCodeBtn) {
      const pre = copyCodeBtn.closest(".md-code-block")?.querySelector("pre");
      if (pre) {
        copyText(pre.textContent || "", "Code copied");
        flashCopied(copyCodeBtn);
      }
      return;
    }

    const fileRef = target.closest("[data-open-file]");
    if (fileRef) {
      openFileInDocs(fileRef.dataset.openFile);
      return;
    }

    const lbImg = target.closest("[data-lightbox-src]");
    if (lbImg) {
      state.lightboxSrc = lbImg.dataset.lightboxSrc;
      state.modal = "lightbox";
      renderModal();
      return;
    }

    const copyTurnBtn = target.closest("[data-copy-turn]");
    if (copyTurnBtn) {
      const msg = state.surfaceDetail?.messages?.[Number(copyTurnBtn.dataset.copyTurn)];
      if (msg) {
        copyText(msg.text || "", "Markdown copied");
        flashCopied(copyTurnBtn);
      }
      return;
    }

    const shareTurnBtn = target.closest("[data-share-turn]");
    if (shareTurnBtn) {
      const msg = state.surfaceDetail?.messages?.[Number(shareTurnBtn.dataset.shareTurn)];
      if (msg) shareMarkdown(getSelectedSurface()?.title || "cmux Orbit", msg.text || "");
      return;
    }

    const relayTurnBtn = target.closest("[data-relay-turn]");
    if (relayTurnBtn) {
      const msg = state.surfaceDetail?.messages?.[Number(relayTurnBtn.dataset.relayTurn)];
      if (msg) openRelayWithContent(msg.text || "", getSelectedSurface()?.title);
      return;
    }

    const copyTextBtn = target.closest("[data-copy-text]");
    if (copyTextBtn) {
      copyText(copyTextBtn.dataset.copyText || "", "Copied");
      return;
    }

    const relayTextBtn = target.closest("[data-relay-text]");
    if (relayTextBtn) {
      openRelayWithContent(relayTextBtn.dataset.relayText || "", relayTextBtn.dataset.relayFrom || "Vault");
      return;
    }

    // Feed Actions
    const permBtn = target.closest("[data-feed-perm]");
    if (permBtn) {
      track("feature_use", { feature: "feed_action" });
      await withButtonBusy(permBtn, async () => {
        try {
          await apiAction("feed_permission_reply", {
            requestId: permBtn.dataset.reqId,
            mode: permBtn.dataset.feedPerm,
          });
          toast("Decision sent");
          socket?.refresh();
        } catch (err) {
          toast(err.message, true);
        }
      });
      return;
    }

    const planBtn = target.closest("[data-feed-plan]");
    if (planBtn) {
      const reqId = planBtn.dataset.reqId;
      const mode = planBtn.dataset.feedPlan;
      await withButtonBusy(planBtn, async () => {
        try {
          await apiAction("feed_exit_plan_reply", {
            requestId: reqId,
            mode,
            feedback: state.planFeedback[reqId] || undefined,
          });
          toast("Plan response sent");
          socket?.refresh();
        } catch (err) {
          toast(err.message, true);
        }
      });
      return;
    }

    const qOptBtn = target.closest("[data-feed-q-opt]");
    if (qOptBtn) {
      const reqId = qOptBtn.dataset.reqId;
      const val = qOptBtn.dataset.feedQOpt;
      const isMulti = qOptBtn.dataset.multi === "1";
      if (!isMulti) {
        await withButtonBusy(qOptBtn, async () => {
          try {
            await apiAction("feed_question_reply", { requestId: reqId, selections: [val] });
            toast("Answer sent");
            socket?.refresh();
          } catch (err) {
            toast(err.message, true);
          }
        });
      } else {
        if (!state.questionSelections[reqId]) state.questionSelections[reqId] = new Set();
        const set = state.questionSelections[reqId];
        if (set.has(val)) set.delete(val);
        else set.add(val);
        state.lastFeedSig = "";
        renderStageFeed();
        if (state.navTab === "inbox") renderStageBody(true);
      }
      return;
    }

    const qSubmitBtn = target.closest("[data-feed-q-submit]");
    if (qSubmitBtn) {
      const reqId = qSubmitBtn.dataset.feedQSubmit;
      const selections = Array.from(state.questionSelections[reqId] || []);
      if (selections.length === 0) {
        toast("Select at least one option", true);
        return;
      }
      await withButtonBusy(qSubmitBtn, async () => {
        try {
          await apiAction("feed_question_reply", { requestId: reqId, selections });
          delete state.questionSelections[reqId];
          toast("Selection submitted");
          socket?.refresh();
        } catch (err) {
          toast(err.message, true);
        }
      });
      return;
    }

    const ansPromptBtn = target.closest("[data-answer-prompt-key]");
    if (ansPromptBtn) {
      await withButtonBusy(ansPromptBtn, async () => {
        try {
          await apiAction("answer_prompt", {
            workspaceId: ansPromptBtn.dataset.wsId,
            surfaceId: ansPromptBtn.dataset.surfId,
            key: ansPromptBtn.dataset.answerPromptKey,
          });
          toast("Sent response");
          socket?.refresh();
        } catch (err) {
          toast(err.message, true);
        }
      });
      return;
    }

    // Docs actions
    const docPick = target.closest("[data-doc-pick]");
    if (docPick) {
      const path = docPick.dataset.docPick;
      if (!path) {
        state.activeDocPath = null;
        state.activeDocContent = null;
        renderStageBody(true);
      } else {
        openFileInDocs(path);
      }
      return;
    }

    const tocLink = target.closest("[data-doc-toc]");
    if (tocLink) {
      e.preventDefault();
      const targetEl = document.getElementById(tocLink.dataset.docToc);
      targetEl?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }

    if (target.closest("[data-doc-copy]")) {
      const content = state.activeDocContent?.content || state.surfaceDetail?.markdownDocument?.content || "";
      copyText(content, "Document copied");
      return;
    }
    if (target.closest("[data-doc-share]")) {
      const doc = state.activeDocContent || state.surfaceDetail?.markdownDocument;
      if (doc) shareMarkdown(doc.name || "Document", doc.content || "");
      return;
    }
    if (target.closest("[data-doc-relay]")) {
      const doc = state.activeDocContent || state.surfaceDetail?.markdownDocument;
      if (doc) openRelayWithContent(doc.content || "", doc.name || "Markdown Doc");
      return;
    }
    if (target.closest("[data-doc-open-mac]")) {
      const doc = state.activeDocContent || state.surfaceDetail?.markdownDocument;
      if (doc?.path) {
        apiAction("surface_action", {
          workspaceId: state.selectedWorkspaceId,
          surfaceId: state.selectedSurfaceId,
          op: "open_markdown",
          filePath: doc.path,
        }).then(() => toast("Opened in cmux on Mac")).catch((err) => toast(err.message, true));
      }
      return;
    }

    // Diff controls
    const diffSrcBtn = target.closest("[data-diff-source]");
    if (diffSrcBtn) {
      state.diffSource = diffSrcBtn.dataset.diffSource;
      loadGitDiff();
      return;
    }
    if (target.closest("[data-diff-refresh]")) {
      loadGitDiff();
      return;
    }

    // CLI keybar
    const cliKey = target.closest("[data-cli-key]");
    if (cliKey && state.selectedWorkspaceId && state.selectedSurfaceId) {
      apiAction("send_key", {
        workspaceId: state.selectedWorkspaceId,
        surfaceId: state.selectedSurfaceId,
        key: cliKey.dataset.cliKey,
      }).catch((err) => toast(err.message, true));
      return;
    }

    // Composer controls
    if (target.closest("[data-attach-trigger]")) {
      document.getElementById("composer-file-input")?.click();
      return;
    }
    const rmAttach = target.closest("[data-remove-attach]");
    if (rmAttach) {
      state.attachments.splice(Number(rmAttach.dataset.removeAttach), 1);
      renderComposer();
      return;
    }
    if (target.closest("[data-cycle-composer-mode]")) {
      const order = ["ask", "shell", "hook"];
      state.composerMode = order[(order.indexOf(state.composerMode) + 1) % order.length];
      renderComposer();
      return;
    }
    if (target.closest("[data-toggle-model-pop]")) {
      state.modelPopoverOpen = !state.modelPopoverOpen;
      state.slashOpen = false;
      renderComposer();
      return;
    }
    const pickSlash = target.closest("[data-pick-slash]");
    if (pickSlash) {
      state.composerText = `${pickSlash.dataset.pickSlash} `;
      state.slashOpen = false;
      renderComposer();
      document.getElementById("composer-input")?.focus();
      return;
    }
    const switchModel = target.closest("[data-switch-model]");
    if (switchModel && state.selectedWorkspaceId && state.selectedSurfaceId) {
      state.modelPopoverOpen = false;
      renderComposer();
      apiAction("send_prompt", {
        workspaceId: state.selectedWorkspaceId,
        surfaceId: state.selectedSurfaceId,
        text: `/model ${switchModel.dataset.switchModel}`,
        submit: true,
      }).then(() => {
        toast(`Switched model to ${switchModel.dataset.switchModel}`);
        socket?.refresh();
      }).catch((err) => toast(err.message, true));
      return;
    }
    if (target.closest("#composer-send-btn")) {
      sendComposer();
      return;
    }

    // Inbox actions
    const replyMsg = target.closest("[data-reply-agent-msg]");
    if (replyMsg) {
      state.agentMsgDraft = {
        targetKey: "",
        deliveryMode: "hook",
        replyToMessageId: replyMsg.dataset.replyAgentMsg,
        replySender: replyMsg.dataset.replySender || "Agent",
        text: "",
      };
      state.modal = "agent-msg";
      renderModal();
      return;
    }
    const markMsg = target.closest("[data-mark-msg-read]");
    if (markMsg) {
      apiAction("mark_agent_messages_read", { ids: [markMsg.dataset.markMsgRead] })
        .then(() => { loadInboxData(); socket?.refresh(); })
        .catch((err) => toast(err.message, true));
      return;
    }
    if (target.closest("[data-notif-read-all]")) {
      apiAction("notification_mark_read", { all: true }).then(() => { toast("All notifications read"); socket?.refresh(); }).catch((err) => toast(err.message, true));
      return;
    }
    const notifRead = target.closest("[data-notif-read]");
    if (notifRead) {
      apiAction("notification_mark_read", { id: notifRead.dataset.notifRead }).then(() => socket?.refresh()).catch((err) => toast(err.message, true));
      return;
    }
    const notifDismiss = target.closest("[data-notif-dismiss]");
    if (notifDismiss) {
      apiAction("notification_dismiss", { id: notifDismiss.dataset.notifDismiss }).then(() => socket?.refresh()).catch((err) => toast(err.message, true));
      return;
    }

    // Relay page interactions
    const relayModeBtn = target.closest("[data-relay-mode]");
    if (relayModeBtn) {
      state.relay.mode = relayModeBtn.dataset.relayMode;
      renderStageBody(true);
      return;
    }
    const relayProvBtn = target.closest("[data-relay-provider]");
    if (relayProvBtn) {
      const pId = relayProvBtn.dataset.relayProvider;
      state.relay.provider = pId;
      const prov = state.providerCatalog.find((p) => p.provider === pId);
      state.relay.model = prov?.defaultModelId || prov?.models?.[0]?.id || "";
      const m = prov?.models?.find((x) => x.id === state.relay.model) || prov?.models?.[0];
      state.relay.effort = m?.defaultEffortId || m?.efforts?.[0]?.id || "";
      renderStageBody(true);
      return;
    }
    if (target.closest("[data-relay-pull-current]")) {
      const msgs = state.surfaceDetail?.messages || [];
      const last = [...msgs].reverse().find((m) => m.role === "assistant") || msgs[msgs.length - 1];
      if (last?.text) {
        state.relay.content = last.text;
        state.relay.fromLabel = getSelectedSurface()?.title || "cmux Orbit";
        renderStageBody(true);
        toast("Pulled latest response");
      }
      return;
    }
    if (target.closest("[data-relay-clear]")) {
      state.relay.instruction = "";
      state.relay.content = "";
      renderStageBody(true);
      return;
    }

    // Vault interactions
    const vaultAgentBtn = target.closest("[data-vault-agent]");
    if (vaultAgentBtn) {
      state.vault.agent = vaultAgentBtn.dataset.vaultAgent;
      loadVault();
      return;
    }
    if (target.closest("[data-vault-refresh]")) {
      loadVault();
      return;
    }
    const vaultOpen = target.closest("[data-vault-open]");
    if (vaultOpen) {
      const item = state.vault.items[Number(vaultOpen.dataset.vaultOpen)];
      if (item) {
        state.vault.selected = item;
        state.vault.transcript = [];
        state.vault.loadingTranscript = true;
        renderStageBody(true);
        try {
          const qs = new URLSearchParams({ file: item.file || "" });
          if (item.agent) qs.set("agent", item.agent);
          const msgs = await apiGet(`/api/vault/transcript?${qs.toString()}`);
          state.vault.transcript = Array.isArray(msgs) ? msgs : [];
        } catch (err) {
          toast(err.message || "Could not open transcript", true);
        } finally {
          state.vault.loadingTranscript = false;
          renderStageBody(true);
        }
      }
      return;
    }
    if (target.closest("[data-vault-back]")) {
      state.vault.selected = null;
      renderStageBody(true);
      return;
    }
    if (target.closest("[data-vault-resume]")) {
      const s = state.vault.selected;
      if (s?.resume_command) {
        try {
          await apiAction("vault_resume", {
            cwd: s.cwd,
            resumeCommand: s.resume_command,
            agent: s.agent,
            title: s.title,
          });
          toast("Resumed session in cmux");
          state.vault.selected = null;
          state.navTab = "sessions";
          socket?.refresh();
          renderAll(true);
        } catch (err) {
          toast(err.message, true);
        }
      }
      return;
    }

    // Spawn modal controls
    const spawnTarget = target.closest("[data-spawn-target]");
    if (spawnTarget && !spawnTarget.disabled) {
      state.spawn.target = spawnTarget.dataset.spawnTarget;
      renderModal();
      return;
    }
    const spawnProv = target.closest("[data-spawn-provider]");
    if (spawnProv) {
      const pId = spawnProv.dataset.spawnProvider;
      state.spawn.provider = pId;
      const prov = state.providerCatalog.find((p) => p.provider === pId);
      state.spawn.model = prov?.defaultModelId || prov?.models?.[0]?.id || "";
      const m = prov?.models?.find((x) => x.id === state.spawn.model) || prov?.models?.[0];
      state.spawn.effort = m?.defaultEffortId || m?.efforts?.[0]?.id || "";
      renderModal();
      return;
    }
    const pickDir = target.closest("[data-spawn-pick-dir]");
    if (pickDir) {
      state.spawn.cwd = pickDir.dataset.spawnPickDir;
      state.spawn.dirBrowser = null;
      renderModal();
      return;
    }
    if (target.closest("[data-spawn-browse]")) {
      try {
        const res = await apiGet(`/api/dirs?path=${encodeURIComponent(state.spawn.cwd || "")}`);
        state.spawn.dirBrowser = res;
        state.spawn.cwd = res.currentPath || state.spawn.cwd;
        renderModal();
      } catch (err) {
        toast(err.message, true);
      }
      return;
    }
    const browsePath = target.closest("[data-spawn-browse-path]");
    if (browsePath) {
      try {
        const res = await apiGet(`/api/dirs?path=${encodeURIComponent(browsePath.dataset.spawnBrowsePath)}`);
        state.spawn.dirBrowser = res;
        state.spawn.cwd = res.currentPath;
        renderModal();
      } catch (err) {
        toast(err.message, true);
      }
      return;
    }

    // Inspector actions
    const laneBtn = target.closest("[data-ws-lane]");
    if (laneBtn && state.selectedWorkspaceId) {
      try {
        await apiAction("workspace_action", {
          workspaceId: state.selectedWorkspaceId,
          op: "set_status",
          status: laneBtn.dataset.wsLane,
        });
        state.inspector.statusLane = laneBtn.dataset.wsLane;
        renderModal();
        toast(`Status set to ${laneBtn.dataset.wsLane}`);
      } catch (err) {
        toast(err.message, true);
      }
      return;
    }
    const todoToggle = target.closest("[data-todo-toggle]");
    if (todoToggle) {
      apiAction("todo_set_state", {
        workspaceId: state.selectedWorkspaceId,
        id: todoToggle.dataset.todoToggle,
        state: todoToggle.dataset.todoNext,
      }).then(() => loadInspectorData(state.selectedWorkspaceId)).catch((err) => toast(err.message, true));
      return;
    }
    const todoDel = target.closest("[data-todo-delete]");
    if (todoDel) {
      apiAction("todo_remove", {
        workspaceId: state.selectedWorkspaceId,
        id: todoDel.dataset.todoDelete,
      }).then(() => loadInspectorData(state.selectedWorkspaceId)).catch((err) => toast(err.message, true));
      return;
    }
    const wsOp = target.closest("[data-ws-op]");
    if (wsOp && state.selectedWorkspaceId) {
      const op = wsOp.dataset.wsOp;
      if (op === "close" && !window.confirm("Close this entire workspace in cmux?")) return;
      apiAction("workspace_action", { workspaceId: state.selectedWorkspaceId, op })
        .then(() => {
          toast(`Workspace: ${op}`);
          if (op === "close") {
            state.modal = null;
            state.selectedWorkspaceId = null;
            state.selectedSurfaceId = null;
          }
          socket?.refresh();
          renderModal();
        })
        .catch((err) => toast(err.message, true));
      return;
    }
    if (target.closest("[data-rename-ws]") && state.selectedWorkspaceId) {
      const cur = getSelectedWorkspace()?.title || "";
      const next = window.prompt("Rename workspace:", cur);
      if (next && next.trim()) {
        apiAction("workspace_action", { workspaceId: state.selectedWorkspaceId, op: "rename", title: next.trim() })
          .then(() => { toast("Workspace renamed"); socket?.refresh(); })
          .catch((err) => toast(err.message, true));
      }
      return;
    }
    if (target.closest("[data-rename-surface]") && state.selectedSurfaceId) {
      const cur = getSelectedSurface()?.title || "";
      const next = window.prompt("Rename tab:", cur);
      if (next && next.trim()) {
        apiAction("surface_action", {
          workspaceId: state.selectedWorkspaceId,
          surfaceId: state.selectedSurfaceId,
          op: "rename",
          title: next.trim(),
        }).then(() => { toast("Tab renamed"); socket?.refresh(); }).catch((err) => toast(err.message, true));
      }
      return;
    }
    const surfInterrupt = target.closest("[data-surf-interrupt]");
    if (surfInterrupt && state.selectedWorkspaceId && state.selectedSurfaceId) {
      const hard = surfInterrupt.dataset.surfInterrupt === "hard";
      await withButtonBusy(surfInterrupt, async () => {
        try {
          await apiAction("interrupt_surface", {
            workspaceId: state.selectedWorkspaceId,
            surfaceId: state.selectedSurfaceId,
            sessionId: getSelectedSurface()?.sessionId,
            hard,
          });
          toast(hard ? "Sent Ctrl+C" : "Interrupted");
        } catch (err) {
          toast(err.message, true);
        }
      });
      return;
    }
    const surfOp = target.closest("[data-surf-op]");
    if (surfOp && state.selectedSurfaceId) {
      const op = surfOp.dataset.surfOp;
      if (op === "close" && !window.confirm("Close this tab in cmux?")) return;
      apiAction("surface_action", {
        workspaceId: state.selectedWorkspaceId,
        surfaceId: state.selectedSurfaceId,
        op,
      }).then(() => {
        toast(`Surface: ${op}`);
        if (op === "close") {
          state.modal = null;
          state.selectedSurfaceId = null;
        }
        socket?.refresh();
        renderModal();
      }).catch((err) => toast(err.message, true));
      return;
    }
  });

  // Track <details> open/close state so live ticks preserve user intent (including collapsing live thinking)
  document.addEventListener("toggle", (e) => {
    const det = e.target;
    if (det?.matches?.("details[data-disclosure-key]")) {
      const key = det.dataset.disclosureKey;
      if (det.open) {
        state.openDisclosures.add(key);
        state.closedDisclosures.delete(key);
      } else {
        state.openDisclosures.delete(key);
        state.closedDisclosures.add(key);
      }
    }
  }, true);

  // Input delegation
  document.addEventListener("input", (e) => {
    const t = e.target;
    if (t.id === "sidebar-search") {
      state.searchQuery = t.value;
      renderSidebarList();
      return;
    }
    if (t.id === "composer-input") {
      state.composerText = t.value;
      autoResizeTextarea(t);
      const shouldSlash = t.value.startsWith("/") && !t.value.includes(" ") && !t.value.includes("\n");
      if (shouldSlash !== state.slashOpen) {
        state.slashOpen = shouldSlash;
        state.slashIndex = 0;
        if (shouldSlash) state.modelPopoverOpen = false;
      }
      renderComposer();
      return;
    }
    if (t.id === "vault-search-input") {
      state.vault.query = t.value;
      clearTimeout(vaultSearchTimer);
      vaultSearchTimer = setTimeout(() => loadVault(), 260);
      return;
    }
    if (t.dataset.planFeedback) {
      state.planFeedback[t.dataset.planFeedback] = t.value;
      return;
    }
    if (t.dataset.relayField) {
      state.relay[t.dataset.relayField] = t.value;
      if (t.dataset.relayField === "model") {
        const prov = state.providerCatalog.find((p) => p.provider === state.relay.provider);
        const m = prov?.models?.find((x) => x.id === t.value);
        state.relay.effort = m?.defaultEffortId || m?.efforts?.[0]?.id || "";
        renderStageBody(true);
      }
      return;
    }
    if (t.dataset.spawnField) {
      state.spawn[t.dataset.spawnField] = t.value;
      if (t.dataset.spawnField === "model") {
        const prov = state.providerCatalog.find((p) => p.provider === state.spawn.provider);
        const m = prov?.models?.find((x) => x.id === t.value);
        state.spawn.effort = m?.defaultEffortId || m?.efforts?.[0]?.id || "";
        renderModal();
      }
      return;
    }
    if (t.dataset.agentMsgField) {
      state.agentMsgDraft[t.dataset.agentMsgField] = t.value;
      return;
    }
  });

  // File input change
  document.addEventListener("change", (e) => {
    if (e.target.id === "composer-file-input" && e.target.files?.length) {
      handleFileUploads(e.target.files);
      e.target.value = "";
    }
  });

  // Paste & drag-drop attachments in composer
  document.addEventListener("paste", (e) => {
    if (document.activeElement?.id !== "composer-input") return;
    const files = Array.from(e.clipboardData?.files || []);
    if (files.length > 0) {
      e.preventDefault();
      handleFileUploads(files);
    }
  });

  document.addEventListener("dragover", (e) => {
    if (e.target.closest?.("#composer-dropzone")) e.preventDefault();
  });

  document.addEventListener("drop", (e) => {
    if (!e.target.closest?.("#composer-dropzone")) return;
    e.preventDefault();
    if (e.dataTransfer?.files?.length) handleFileUploads(e.dataTransfer.files);
  });

  // Keyboard navigation in composer, shortcuts & global Escape
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (window.innerWidth < 920) {
        state.mobileView = "list";
        state.navTab = "sessions";
        renderAll(false);
      }
      const searchEl = document.getElementById("sidebar-search");
      searchEl?.focus();
      searchEl?.select?.();
      return;
    }

    if (e.key === "Escape") {
      if (state.modal) {
        state.modal = null;
        renderModal();
        return;
      }
      if (state.slashOpen || state.modelPopoverOpen) {
        state.slashOpen = false;
        state.modelPopoverOpen = false;
        renderComposer();
        return;
      }
      if (document.activeElement?.id === "sidebar-search") {
        const inp = document.getElementById("sidebar-search");
        if (state.searchQuery) {
          state.searchQuery = "";
          if (inp) inp.value = "";
          renderSidebarList();
        }
        inp?.blur();
        return;
      }
    }

    const fileRef = e.target.closest?.("[data-open-file]");
    if (fileRef && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      openFileInDocs(fileRef.dataset.openFile);
      return;
    }

    if (e.target.id === "composer-input") {
      if (state.slashOpen) {
        const items = getFilteredSlashCommands();
        if (items.length > 0) {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            state.slashIndex = (state.slashIndex + 1) % items.length;
            renderComposer();
            return;
          }
          if (e.key === "ArrowUp") {
            e.preventDefault();
            state.slashIndex = (state.slashIndex - 1 + items.length) % items.length;
            renderComposer();
            return;
          }
          if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
            e.preventDefault();
            state.composerText = `${items[state.slashIndex].command} `;
            state.slashOpen = false;
            renderComposer();
            return;
          }
        }
      }
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendComposer();
      }
    }
  });

  // Form submissions
  document.addEventListener("submit", async (e) => {
    const form = e.target;

    if (form.id === "spawn-form") {
      e.preventDefault();
      const sp = state.spawn;
      const submitBtn = document.querySelector('button[type="submit"][form="spawn-form"], #spawn-form button[type="submit"]');
      await withButtonBusy(submitBtn, async () => {
        try {
          const action = sp.target === "surface" ? "spawn_surface" : "spawn_workspace";
          const res = await apiAction(action, {
            workspaceId: sp.target === "surface" ? state.selectedWorkspaceId : undefined,
            provider: sp.provider,
            model: sp.model || undefined,
            effort: sp.effort || undefined,
            cwd: sp.cwd.trim() || undefined,
            title: sp.title.trim() || undefined,
            initialPrompt: sp.initialPrompt.trim() || undefined,
          });
          state.modal = null;
          state.spawn.title = "";
          state.spawn.initialPrompt = "";
          renderModal();
          toast(`Launched ${providerLabel(sp.provider)}`);
          const snap = await apiGet("/api/dashboard").catch(() => null);
          if (snap) applyDashboard(snap);
          const targetWsId = res.workspaceId || res.data?.workspace_id || state.selectedWorkspaceId;
          const matchedWs = (state.dashboard?.workspaces || []).find((w) => w.id === targetWsId);
          const targetSurfId =
            res.surfaceId ||
            res.data?.surface_id ||
            res.data?.surface?.id ||
            matchedWs?.surfaces?.[matchedWs.surfaces.length - 1]?.id;
          if (targetWsId && targetSurfId) {
            selectSurface(targetWsId, targetSurfId, { switchToDetail: true });
          } else {
            socket?.refresh();
          }
        } catch (err) {
          toast(err.message || "Launch failed", true);
        }
      });
      return;
    }

    if (form.id === "relay-form") {
      e.preventDefault();
      const r = state.relay;
      if (!r.content.trim() && !r.instruction.trim()) {
        toast("Enter Markdown content or an instruction to relay", true);
        return;
      }
      const submitBtn = form.querySelector('button[type="submit"]');
      await withButtonBusy(submitBtn, async () => {
        try {
          if (r.mode === "existing") {
            const [wsId, surfId] = (r.targetKey || "").split("::");
            if (!wsId || !surfId) {
              toast("Select a target surface", true);
              return;
            }
            await apiAction("relay_to_provider", {
              mode: "existing",
              targetWorkspaceId: wsId,
              targetSurfaceId: surfId,
              deliveryMode: r.deliveryMode,
              fromLabel: r.fromLabel || "cmux Orbit",
              instruction: r.instruction,
              content: r.content,
            });
            toast("Relayed to surface");
            selectSurface(wsId, surfId, { switchToDetail: true });
          } else {
            const ws = (state.dashboard?.workspaces || []).find((w) => w.id === r.spawnWorkspaceId);
            const res = await apiAction("relay_to_provider", {
              mode: "spawn",
              targetWorkspaceId: r.spawnWorkspaceId,
              provider: r.provider,
              model: r.model || undefined,
              effort: r.effort || undefined,
              cwd: ws?.cwd || undefined,
              fromLabel: r.fromLabel || "cmux Orbit",
              instruction: r.instruction,
              content: r.content,
            });
            toast(`Spawned ${providerLabel(r.provider)} with relay`);
            socket?.refresh();
            if (res.workspaceId && res.surfaceId) {
              selectSurface(res.workspaceId, res.surfaceId, { switchToDetail: true });
            }
          }
        } catch (err) {
          toast(err.message || "Relay failed", true);
        }
      });
      return;
    }

    if (form.id === "agent-msg-form") {
      e.preventDefault();
      const m = state.agentMsgDraft;
      const submitBtn = document.querySelector('button[type="submit"][form="agent-msg-form"], #agent-msg-form button[type="submit"]');
      await withButtonBusy(submitBtn, async () => {
        try {
          const payload = { text: m.text, deliveryMode: m.deliveryMode };
          if (m.replyToMessageId) {
            payload.replyToMessageId = m.replyToMessageId;
          } else {
            const [wsId, surfId] = (m.targetKey || "").split("::");
            payload.targetWorkspaceId = wsId;
            payload.targetSurfaceId = surfId;
          }
          await apiAction("send_agent_message", payload);
          state.modal = null;
          renderModal();
          toast("Message sent");
          loadInboxData();
          socket?.refresh();
        } catch (err) {
          toast(err.message || "Failed to send message", true);
        }
      });
      return;
    }

    if (form.id === "todo-add-form") {
      e.preventDefault();
      const inp = document.getElementById("todo-add-input");
      const text = inp?.value?.trim();
      if (!text) return;
      try {
        await apiAction("todo_add", { workspaceId: state.selectedWorkspaceId, text });
        inp.value = "";
        loadInspectorData(state.selectedWorkspaceId);
      } catch (err) {
        toast(err.message, true);
      }
      return;
    }
  });

  // Stream scroll tracking & resize bottom-pinning
  const stageBodyEl = document.getElementById("stage-body");
  if (stageBodyEl) {
    stageBodyEl.addEventListener(
      "scroll",
      () => {
        if (
          stageBodyEl.clientHeight === 0 ||
          state.navTab !== "sessions" ||
          state.surfaceMode !== "stream"
        ) {
          return;
        }
        if (
          state.programmaticScroll &&
          Math.abs(stageBodyEl.scrollTop - (state.programmaticScrollTop ?? -9999)) <= 4
        ) {
          return;
        }
        state.programmaticScroll = false;
        const dist = stageBodyEl.scrollHeight - stageBodyEl.scrollTop - stageBodyEl.clientHeight;
        state.streamPinnedToBottom = dist < 80;
        updateScrollToBottomBtn();
      },
      { passive: true }
    );

    if (typeof ResizeObserver !== "undefined") {
      let roRaf = 0;
      let lastObservedBodyH = stageBodyEl.clientHeight;
      const ro = new ResizeObserver(() => {
        if (roRaf) return;
        roRaf = requestAnimationFrame(() => {
          roRaf = 0;
          const h = stageBodyEl.clientHeight;
          const resized = Math.abs(h - lastObservedBodyH) >= 2;
          lastObservedBodyH = h;
          if (
            resized &&
            state.navTab === "sessions" &&
            state.surfaceMode === "stream" &&
            state.streamPinnedToBottom &&
            h > 0
          ) {
            scrollStreamToBottom();
          } else {
            updateScrollToBottomBtn();
          }
        });
      });
      ro.observe(stageBodyEl);
    }

    // Re-pin stream bottom when inline images finish loading asynchronously
    stageBodyEl.addEventListener(
      "load",
      (e) => {
        if (e.target?.tagName === "IMG" && state.streamPinnedToBottom && state.surfaceMode === "stream") {
          scrollStreamToBottom();
        }
      },
      true
    );
  }

  // Mobile iOS keyboard viewport height sync (resize-only, rAF-throttled to avoid Safari scroll loops)
  if (window.visualViewport) {
    let viewportRaf = 0;
    let lastAppliedViewportH = -1;
    const syncViewport = () => {
      if (viewportRaf) return;
      viewportRaf = requestAnimationFrame(() => {
        viewportRaf = 0;
        const app = document.getElementById("app");
        let heightChanged = false;
        if (app && window.innerWidth < 920) {
          const nextH = Math.round(window.visualViewport.height);
          if (Math.abs(nextH - lastAppliedViewportH) >= 2) {
            lastAppliedViewportH = nextH;
            app.style.height = `${nextH}px`;
            heightChanged = true;
          }
          if (window.visualViewport.offsetTop > 0) {
            window.scrollTo(0, 0);
          }
        } else if (app && lastAppliedViewportH !== -1) {
          lastAppliedViewportH = -1;
          app.style.height = "";
          heightChanged = true;
        }
        if (heightChanged && state.streamPinnedToBottom && state.surfaceMode === "stream" && state.navTab === "sessions") {
          scrollStreamToBottom();
        }
      });
    };
    window.visualViewport.addEventListener("resize", syncViewport);
    window.addEventListener("resize", syncViewport);
  }
}

function findWorkspaceIdForSurface(surfaceId) {
  for (const ws of state.dashboard?.workspaces || []) {
    if ((ws.surfaces || []).some((s) => s.id === surfaceId)) return ws.id;
  }
  return null;
}

// ==================== BOOT ====================

async function boot() {
  initTelemetry();
  mountShell();
  setupEvents();
  renderAll(true);

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }

  await ensureCookieSession();

  socket = new OrbitSocket(
    (msg) => {
      if (msg.type === "cmux_status") {
        state.cmuxConnected = !!msg.connected;
        renderSidebarHeader();
        renderSidebarOfflineAndAttention();
        renderStageConnBanner();
      } else if (msg.type === "dashboard" && msg.data) {
        applyDashboard(msg.data);
      } else if (msg.type === "surface_detail" && msg.data) {
        if (msg.data.surface?.id === state.selectedSurfaceId) {
          state.lastWsSurfacePushAt = Date.now();
          if (typeof msg._payloadKB === "number") {
            msg.data._payloadKB = msg._payloadKB;
          }
          scheduleSurfaceDetailApply(msg.data);
        }
      }
    },
    (connected) => {
      state.wsConnected = connected;
      renderSidebarHeader();
      renderStageConnBanner();
      if (connected && state.selectedWorkspaceId && state.selectedSurfaceId) {
        syncActiveSurface();
      }
    },
    (lifecycleState, meta) => {
      track("ws_lifecycle", { state: lifecycleState, ...(meta || {}) });
    }
  );
  socket.connect();
  setTimeout(renderStageConnBanner, 2600);

  // Resilient HTTP fallback watchdog: if WS disconnects or stalls mid-stream, keep active surface fresh
  let fallbackSyncInFlight = false;
  setInterval(async () => {
    if (fallbackSyncInFlight || document.visibilityState === "hidden") return;
    if (state.navTab !== "sessions" || !state.selectedWorkspaceId || !state.selectedSurfaceId) return;
    const isActiveTurn =
      Boolean(state.pendingTurn) ||
      state.surfaceDetail?.surface?.state === "running" ||
      Boolean(state.surfaceDetail?.liveStream?.isStreaming);
    const staleWs = Date.now() - state.lastWsSurfacePushAt > 2500;
    if (!state.wsConnected || (isActiveTurn && staleWs)) {
      fallbackSyncInFlight = true;
      track("ws_lifecycle", { state: "fallback_sync", wsConnected: state.wsConnected });
      try {
        await syncActiveSurface();
      } finally {
        fallbackSyncInFlight = false;
      }
    }
  }, 2200);

  // Wake recovery: when returning to the tab / unlocking phone / regaining network,
  // immediately reconnect WebSocket and pull latest surface state so manual refresh is never needed.
  let lastWakeSync = 0;
  const handleWake = () => {
    if (document.visibilityState === "hidden") return;
    const now = Date.now();
    if (now - lastWakeSync < 600) return;
    lastWakeSync = now;
    socket?.ensureConnected();
    if (state.selectedWorkspaceId && state.selectedSurfaceId) {
      syncActiveSurface();
    }
  };
  document.addEventListener("visibilitychange", handleWake);
  window.addEventListener("focus", handleWake);
  window.addEventListener("pageshow", handleWake);
  window.addEventListener("online", handleWake);

  await Promise.all([
    getAuthStatus()
      .then((auth) => {
        state.authStatus = auth;
        renderSidebarHeader();
      })
      .catch(() => {}),
    loadProviders(),
    apiGet("/api/dashboard").then((snap) => applyDashboard(snap)).catch(() => {}),
  ]);
  track("app_boot", { bootMs: Math.round(Date.now() - state.bootedAt) });
}

boot();

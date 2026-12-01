// Privacy-safe, local-first app health, crash breadcrumb, and latency telemetry client.
// Never records prompt text, message content, auth tokens, or personal credentials.

const STORAGE_KEY = "orbit_telemetry_session";
const MAX_QUEUE = 15;
const FLUSH_INTERVAL_MS = 8000;
const ALIVE_HEARTBEAT_MS = 5000;
const CRASH_LOOKBACK_MS = 30 * 60 * 1000;

let sessionId = "";
let deviceKind = "unknown";
let viewportStr = "";
let initialized = false;
let queue = [];
let flushTimer = null;
let aliveTimer = null;
let errorWindowStart = 0;
let errorWindowCount = 0;
let frameProbeToken = 0;
let activePromptTrace = null;
let lastBreadcrumb = {
  lastAction: "boot",
  lastActionAt: Date.now(),
  lastTurnCount: 0,
  lastPayloadKB: 0,
  lastRenderMs: 0,
  cleanExit: false,
};

function makeSessionId() {
  try {
    if (crypto?.randomUUID) return crypto.randomUUID().slice(0, 12);
  } catch {}
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function detectDeviceKind() {
  try {
    const ua = navigator.userAgent || "";
    const isIOS =
      /iPhone|iPad|iPod/i.test(ua) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (isIOS) {
      const standalone =
        window.matchMedia?.("(display-mode: standalone)")?.matches ||
        navigator.standalone === true;
      return standalone ? "ios-pwa" : "ios-safari";
    }
    if (/Android|Mobile/i.test(ua)) return "mobile-other";
    if (/Safari/i.test(ua) && !/Chrome|CriOS|Edg/i.test(ua)) return "desktop-safari";
    if (/Chrome|Chromium/i.test(ua)) return "desktop-chrome";
    return "desktop-other";
  } catch {
    return "unknown";
  }
}

function currentViewport() {
  try {
    return `${window.innerWidth}x${window.innerHeight}`;
  } catch {
    return "";
  }
}

function persistSessionState(cleanExit) {
  try {
    const record = {
      sessionId,
      device: deviceKind,
      viewport: currentViewport(),
      startedAt: lastBreadcrumb.startedAt || Date.now(),
      lastAliveAt: Date.now(),
      lastAction: lastBreadcrumb.lastAction,
      lastActionAt: lastBreadcrumb.lastActionAt,
      lastTurnCount: lastBreadcrumb.lastTurnCount,
      lastPayloadKB: lastBreadcrumb.lastPayloadKB,
      lastRenderMs: lastBreadcrumb.lastRenderMs,
      cleanExit: Boolean(cleanExit),
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(record));
  } catch {}
}

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushTelemetry(false);
  }, FLUSH_INTERVAL_MS);
}

export function getClientSessionMeta() {
  return {
    sessionId,
    device: deviceKind,
    viewport: currentViewport() || viewportStr,
  };
}

export function track(type, data = {}) {
  try {
    if (!initialized && !sessionId) {
      sessionId = makeSessionId();
      deviceKind = detectDeviceKind();
      viewportStr = currentViewport();
    }
    queue.push({
      ts: Date.now(),
      type,
      sessionId,
      device: deviceKind,
      viewport: currentViewport() || viewportStr,
      data: data && typeof data === "object" ? data : {},
    });
    if (queue.length >= MAX_QUEUE) {
      flushTelemetry(false);
    } else {
      scheduleFlush();
    }
  } catch {}
}

export function flushTelemetry(useBeacon = false) {
  try {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (queue.length === 0) return;
    const batch = queue.splice(0, 60);
    const body = JSON.stringify({
      sessionId,
      device: deviceKind,
      viewport: currentViewport() || viewportStr,
      events: batch,
    });

    if (useBeacon && typeof navigator.sendBeacon === "function") {
      try {
        const ok = navigator.sendBeacon("/api/telemetry", new Blob([body], { type: "text/plain" }));
        if (ok) return;
      } catch {}
    }

    const headers = {
      "Content-Type": "application/json",
      "X-Orbit-Request": "1",
    };
    try {
      const tok = localStorage.getItem("orbit_auth_token") || "";
      if (tok) headers["X-Orbit-Token"] = tok;
    } catch {}

    fetch("/api/telemetry", {
      method: "POST",
      credentials: "same-origin",
      keepalive: true,
      headers,
      body,
    }).catch(() => {});
  } catch {}
}

export function setBreadcrumb(action, extra = {}) {
  try {
    lastBreadcrumb.lastAction = String(action || "unknown").slice(0, 64);
    lastBreadcrumb.lastActionAt = Date.now();
    if (typeof extra.turnCount === "number") lastBreadcrumb.lastTurnCount = extra.turnCount;
    if (typeof extra.payloadKB === "number") lastBreadcrumb.lastPayloadKB = extra.payloadKB;
    if (typeof extra.renderMs === "number") lastBreadcrumb.lastRenderMs = extra.renderMs;
    persistSessionState(false);
  } catch {}
}

export function recordStreamRender({ renderMs, turnCount, rebuiltTurns, skippedTurns, payloadKB } = {}) {
  try {
    const roundedMs = Math.round((Number(renderMs) || 0) * 10) / 10;
    const roundedKB = Math.round((Number(payloadKB) || 0) * 10) / 10;
    setBreadcrumb("stream_render", {
      turnCount: Number(turnCount) || 0,
      payloadKB: roundedKB,
      renderMs: roundedMs,
    });
    track("stream_render", {
      renderMs: roundedMs,
      turnCount: Number(turnCount) || 0,
      rebuiltTurns: Number(rebuiltTurns) || 0,
      skippedTurns: Number(skippedTurns) || 0,
      ...(roundedKB > 0 ? { payloadKB: roundedKB } : {}),
    });
  } catch {}
}

export function startPromptTrace({ agentKind = "", mode = "", turnCount = 0 } = {}) {
  try {
    const id = `pt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    activePromptTrace = {
      id,
      sentAt: Date.now(),
      perfStart: typeof performance !== "undefined" ? performance.now() : Date.now(),
      firstUpdateSeen: false,
      doneSeen: false,
      agentKind,
      mode,
    };
    setBreadcrumb("prompt_send", { turnCount });
    startFrameStallProbe(10_000);
    return id;
  } catch {
    return "";
  }
}

export function markPromptAck(traceId, ok, errMsg = "") {
  try {
    if (!activePromptTrace || (traceId && activePromptTrace.id !== traceId)) return;
    const nowPerf = typeof performance !== "undefined" ? performance.now() : Date.now();
    const ackMs = Math.max(0, Math.round(nowPerf - activePromptTrace.perfStart));
    track("prompt_send", {
      ok: Boolean(ok),
      ackMs,
      agent: activePromptTrace.agentKind || "unknown",
      mode: activePromptTrace.mode || "ask",
      ...(ok ? {} : { error: String(errMsg || "failed").slice(0, 140) }),
    });
    if (!ok) {
      activePromptTrace = null;
    } else {
      setBreadcrumb("prompt_ack_wait_stream");
    }
  } catch {}
}

export function markPromptFirstUpdate() {
  try {
    if (!activePromptTrace || activePromptTrace.firstUpdateSeen) return;
    activePromptTrace.firstUpdateSeen = true;
    const nowPerf = typeof performance !== "undefined" ? performance.now() : Date.now();
    const elapsedMs = Math.max(0, Math.round(nowPerf - activePromptTrace.perfStart));
    track("prompt_lifecycle", {
      stage: "first_update",
      elapsedMs,
      agent: activePromptTrace.agentKind || "unknown",
    });
    setBreadcrumb("streaming_first_update");
  } catch {}
}

export function markPromptDone() {
  try {
    if (!activePromptTrace || activePromptTrace.doneSeen) return;
    activePromptTrace.doneSeen = true;
    const nowPerf = typeof performance !== "undefined" ? performance.now() : Date.now();
    const elapsedMs = Math.max(0, Math.round(nowPerf - activePromptTrace.perfStart));
    track("prompt_lifecycle", {
      stage: "done",
      elapsedMs,
      agent: activePromptTrace.agentKind || "unknown",
    });
    setBreadcrumb("prompt_done");
    activePromptTrace = null;
  } catch {}
}

export function startFrameStallProbe(durationMs = 8000) {
  try {
    if (typeof requestAnimationFrame !== "function") return;
    const token = ++frameProbeToken;
    const started = performance.now();
    let prev = started;
    let stallsEmitted = 0;

    const step = (now) => {
      if (token !== frameProbeToken) return;
      if (document.visibilityState !== "hidden") {
        const dt = now - prev;
        if (dt >= 120 && stallsEmitted < 6) {
          stallsEmitted++;
          track("frame_stall", {
            stallMs: Math.round(dt),
            action: lastBreadcrumb.lastAction,
            turnCount: lastBreadcrumb.lastTurnCount,
          });
        }
      }
      prev = now;
      if (now - started < durationMs) {
        requestAnimationFrame(step);
      }
    };
    requestAnimationFrame(step);
  } catch {}
}

function recordClientError(kind, msg, extra = {}) {
  try {
    const now = Date.now();
    if (now - errorWindowStart > 60_000) {
      errorWindowStart = now;
      errorWindowCount = 0;
    }
    if (errorWindowCount >= 20) return;
    errorWindowCount++;
    track(kind, {
      message: String(msg || kind).slice(0, 200),
      action: lastBreadcrumb.lastAction,
      ...extra,
    });
  } catch {}
}

export function initTelemetry() {
  try {
    if (initialized) return;
    initialized = true;
    sessionId = makeSessionId();
    deviceKind = detectDeviceKind();
    viewportStr = currentViewport();
    lastBreadcrumb.startedAt = Date.now();

    // Check previous session record for ungraceful exit / Safari iOS tab termination
    try {
      const rawPrev = localStorage.getItem(STORAGE_KEY);
      if (rawPrev) {
        const prev = JSON.parse(rawPrev);
        if (
          prev &&
          prev.cleanExit === false &&
          typeof prev.lastAliveAt === "number" &&
          Date.now() - prev.lastAliveAt < CRASH_LOOKBACK_MS
        ) {
          track("possible_crash", {
            prevSessionId: String(prev.sessionId || "").slice(0, 32),
            lastAction: String(prev.lastAction || "unknown").slice(0, 64),
            lastTurnCount: Number(prev.lastTurnCount) || 0,
            lastPayloadKB: Number(prev.lastPayloadKB) || 0,
            lastRenderMs: Number(prev.lastRenderMs) || 0,
            msSinceAlive: Math.max(0, Date.now() - prev.lastAliveAt),
            prevViewport: String(prev.viewport || ""),
          });
          flushTelemetry(false);
        }
      }
    } catch {}

    persistSessionState(false);

    if (aliveTimer) clearInterval(aliveTimer);
    aliveTimer = setInterval(() => {
      if (document.visibilityState === "visible") {
        persistSessionState(false);
      }
    }, ALIVE_HEARTBEAT_MS);

    window.addEventListener("error", (ev) => {
      recordClientError("js_error", ev?.message || "Script error", {
        source: String(ev?.filename || "").split("/").pop() || "",
        line: Number(ev?.lineno) || 0,
      });
    });

    window.addEventListener("unhandledrejection", (ev) => {
      const reason = ev?.reason;
      const msg = reason?.message || String(reason || "Unhandled promise rejection");
      recordClientError("unhandled_rejection", msg);
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        persistSessionState(true);
        flushTelemetry(true);
      } else {
        persistSessionState(false);
      }
    });

    window.addEventListener("pagehide", () => {
      persistSessionState(true);
      flushTelemetry(true);
    });
    window.addEventListener("beforeunload", () => {
      persistSessionState(true);
      flushTelemetry(true);
    });
    window.addEventListener("pageshow", () => {
      persistSessionState(false);
    });

    if (typeof PerformanceObserver !== "undefined") {
      try {
        const obs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.duration >= 100) {
              track("long_task", {
                durationMs: Math.round(entry.duration),
                action: lastBreadcrumb.lastAction,
              });
            }
          }
        });
        obs.observe({ entryTypes: ["longtask"] });
      } catch {}
    }
  } catch {}
}

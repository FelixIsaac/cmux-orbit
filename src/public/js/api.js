// REST + WebSocket client for cmux-orbit backend
import { decryptEnvelope, initE2eeFromHash } from "./crypto.js";

let authToken = "";

export function initAuthFromUrl() {
  initE2eeFromHash();
  try {
    const url = new URL(window.location.href);
    const tok = url.searchParams.get("token");
    if (tok) {
      authToken = tok;
      try {
        localStorage.setItem("orbit_auth_token", tok);
      } catch {}
      url.searchParams.delete("token");
      window.history.replaceState({}, "", url.pathname + url.search + url.hash);
    } else {
      try {
        authToken = localStorage.getItem("orbit_auth_token") || "";
      } catch {}
    }
  } catch {}
}

export async function getAuthStatus() {
  return apiGet("/api/auth/status");
}

export async function ensureCookieSession() {
  if (!authToken) return false;
  try {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: buildHeaders({ "Content-Type": "application/json" }),
      credentials: "same-origin",
      body: JSON.stringify({ token: authToken }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function logoutOrbit() {
  try {
    localStorage.removeItem("orbit_auth_token");
  } catch {}
  authToken = "";
  const res = await fetch("/api/auth/logout", {
    method: "POST",
    headers: buildHeaders(),
    credentials: "same-origin",
  });
  return res.ok;
}

export async function fetchOfflineEncryptedSnapshot(edgeUrl) {
  const base = String(edgeUrl || "").replace(/\/+$/, "");
  if (!base) return null;
  const res = await fetch(`${base}/api/client/snapshot?slot=dashboard`, {
    credentials: "include",
  });
  if (!res.ok) return null;
  const json = await res.json();
  if (!json?.envelope) return null;
  const data = await decryptEnvelope(json.envelope, "snapshot");
  return { macOnline: !!json.macOnline, lastSeenAt: json.lastSeenAt, data };
}

function buildHeaders(extra = {}) {
  const headers = { "X-Orbit-Request": "1", ...extra };
  if (authToken) headers["X-Orbit-Token"] = authToken;
  return headers;
}

export async function apiGet(path) {
  const res = await fetch(path, {
    method: "GET",
    headers: buildHeaders(),
    credentials: "same-origin",
  });
  const json = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || json.ok === false) {
    throw new Error(json.error || `Request failed (${res.status})`);
  }
  return json.data !== undefined ? json.data : json;
}

export async function apiAction(action, payload = {}) {
  const res = await fetch("/api/action", {
    method: "POST",
    headers: buildHeaders({ "Content-Type": "application/json" }),
    credentials: "same-origin",
    body: JSON.stringify({ action, ...payload }),
  });
  const json = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || json.ok === false) {
    throw new Error(json.error || `Action failed (${res.status})`);
  }
  return json;
}

export async function uploadFile(file) {
  const form = new FormData();
  form.append("file", file, file.name || "attachment.png");
  const res = await fetch("/api/upload", {
    method: "POST",
    headers: buildHeaders(),
    credentials: "same-origin",
    body: form,
  });
  const json = await res.json().catch(() => ({ ok: false, error: `Upload HTTP ${res.status}` }));
  if (!res.ok || json.ok === false) {
    throw new Error(json.error || "Upload failed");
  }
  return json;
}

export class OrbitSocket {
  constructor(onMessage, onConnectionChange, onLifecycle) {
    this.onMessage = onMessage;
    this.onConnectionChange = onConnectionChange;
    this.onLifecycle = onLifecycle;
    this.ws = null;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.pongTimeout = null;
    this.reconnectDelay = 1000;
    this.currentWatch = null;
    this.closed = false;
    this.lastMessageAt = 0;
  }

  isOpen() {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  connect() {
    if (this.closed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    // Same-origin HttpOnly cookies (orbit_auth / CF_Authorization) authenticate WebSocket upgrades without URL tokens.
    const url = `${proto}//${window.location.host}/ws`;
    try {
      this.ws = new WebSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.ws.addEventListener("open", () => {
      this.reconnectDelay = 1000;
      this.startHeartbeat();
      this.onLifecycle?.("open");
      this.onConnectionChange?.(true);
      if (this.currentWatch) {
        this.send({ type: "watch", ...this.currentWatch });
      }
    });

    this.ws.addEventListener("message", (evt) => {
      this.lastMessageAt = Date.now();
      try {
        const rawLen = typeof evt.data === "string" ? evt.data.length : 0;
        const msg = JSON.parse(evt.data);
        if (msg.type === "pong") {
          if (this.pongTimeout) {
            clearTimeout(this.pongTimeout);
            this.pongTimeout = null;
          }
          return;
        }
        if (msg.type === "surface_detail" && rawLen > 0) {
          msg._payloadKB = Math.round((rawLen / 1024) * 10) / 10;
        }
        this.onMessage?.(msg);
      } catch {}
    });

    this.ws.addEventListener("close", (ev) => {
      this.stopHeartbeat();
      this.onLifecycle?.("close", { code: ev?.code || 0 });
      this.onConnectionChange?.(false);
      this.scheduleReconnect();
    });

    this.ws.addEventListener("error", () => {
      try {
        this.ws?.close();
      } catch {}
    });
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      try {
        this.ws.send(JSON.stringify({ type: "ping" }));
        if (this.pongTimeout) clearTimeout(this.pongTimeout);
        this.pongTimeout = setTimeout(() => {
          this.pongTimeout = null;
          try {
            this.ws?.close();
          } catch {}
        }, 6000);
      } catch {
        try {
          this.ws?.close();
        } catch {}
      }
    }, 15000);
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pongTimeout) {
      clearTimeout(this.pongTimeout);
      this.pongTimeout = null;
    }
  }

  ensureConnected() {
    if (this.closed) return;
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.reconnectDelay = 1000;
      this.connect();
      return;
    }
    if (this.ws.readyState === WebSocket.OPEN) {
      // Probe liveness immediately and request fresh watch/dashboard state
      if (this.currentWatch) {
        this.send({ type: "watch", ...this.currentWatch });
      }
      this.send({ type: "refresh" });
      try {
        this.ws.send(JSON.stringify({ type: "ping" }));
        if (this.pongTimeout) clearTimeout(this.pongTimeout);
        this.pongTimeout = setTimeout(() => {
          this.pongTimeout = null;
          try {
            this.ws?.close();
          } catch {}
        }, 4000);
      } catch {}
    }
  }

  scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnectDelay = Math.min(6000, Math.round(this.reconnectDelay * 1.4));
      this.onLifecycle?.("reconnect", { delayMs: this.reconnectDelay });
      this.connect();
    }, this.reconnectDelay);
  }

  send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(obj));
      } catch {}
    }
  }

  watch(workspaceId, surfaceId, limit = 40) {
    this.currentWatch = { workspaceId, surfaceId, limit };
    this.send({ type: "watch", workspaceId, surfaceId, limit });
  }

  unwatch() {
    this.currentWatch = null;
    this.send({ type: "unwatch" });
  }

  refresh() {
    this.send({ type: "refresh" });
  }
}

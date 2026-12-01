import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { hostname, homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import type { ServerWebSocket } from "bun";
import { computeKeyId, getOrCreateLocalE2eeKey } from "../shared/e2ee";
import {
  extractCloudflareAccessJwt,
  loadCloudflareAccessConfig,
  verifyCloudflareAccessJwt,
} from "./cloudflareAccess";
import {
  getConfiguredAllowedHosts,
  loadCloudflareConfig,
} from "./cloudflareTunnel";
import { startEdgeSyncBridge } from "./edgeSync";
import { cmuxRpc, CmuxEventStream, isCmuxConnected, onCmuxConnectionChange, resolveCmuxSocketPath } from "./cmuxSocket";
import {
  buildDashboardSnapshot,
  buildProviderLaunchCommand,
  computeSurfaceDetailHash,
  getProviderCatalog,
  getSurfaceDetail,
  getVaultSessions,
  invalidateDashboardCache,
  parseFeedItem,
} from "./stateAggregator";
import { clearTelemetry, getTelemetrySummary, ingestTelemetryBatch, recordServerWsPush } from "./telemetryStore";
import { parseTranscriptFile } from "./transcriptEngine";
import {
  escapeShellArg,
  formatDirectoryEntry,
  getSlashCommandCatalog,
  inspectGitWorkspace,
  isMediaSafeAndAllowed,
  isPathSafeAndAllowed,
  listWorkspaceMarkdownFiles,
  MEDIA_DIR,
  readFilePreview,
  redactSecrets,
  resolveSafeFilePath,
} from "./workspaceInspector";

const PUBLIC_DIR = join(import.meta.dir, "../public");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

interface WsClientData {
  watchedWorkspaceId?: string;
  watchedSurfaceId?: string;
  watchedLimit?: number;
  lastSurfaceHash?: string;
  tailscaleUser?: string;
}

const STATE_DIR = join(homedir(), ".local/state/cmux-orbit");
const TOKEN_FILE = join(STATE_DIR, "auth_token");

let _cachedAuthToken = "";

export function getOrCreateOrbitAuthToken(): string {
  if (_cachedAuthToken) return _cachedAuthToken;
  try {
    if (!existsSync(STATE_DIR)) {
      mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    }
    if (existsSync(TOKEN_FILE)) {
      _cachedAuthToken = readFileSync(TOKEN_FILE, "utf8").trim();
      if (_cachedAuthToken.length >= 24) return _cachedAuthToken;
    }
    _cachedAuthToken = randomBytes(24).toString("hex");
    writeFileSync(TOKEN_FILE, _cachedAuthToken + "\n", { mode: 0o600 });
    try {
      chmodSync(TOKEN_FILE, 0o600);
    } catch {}
    return _cachedAuthToken;
  } catch {
    if (!_cachedAuthToken) {
      _cachedAuthToken = randomBytes(24).toString("hex");
    }
    return _cachedAuthToken;
  }
}

const LOCAL_HOST = hostname().toLowerCase();
const ALLOWED_HOSTNAMES = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  LOCAL_HOST,
  LOCAL_HOST.includes(".") ? LOCAL_HOST.split(".")[0] : `${LOCAL_HOST}.local`,
]);

const pairingCodes = new Map<string, number>();

export function mintPairingCode(ttlMs = 5 * 60 * 1000): string {
  const now = Date.now();
  for (const [k, exp] of pairingCodes.entries()) {
    if (exp < now) pairingCodes.delete(k);
  }
  const code = randomBytes(16).toString("hex");
  pairingCodes.set(code, now + ttlMs);
  return code;
}

export function consumePairingCode(code?: string | null): boolean {
  if (!code) return false;
  const clean = code.trim();
  const exp = pairingCodes.get(clean);
  if (!exp) return false;
  pairingCodes.delete(clean);
  return exp >= Date.now();
}

export function isValidHostHeader(hostHeader?: string | null): boolean {
  if (!hostHeader) return false;
  let host = hostHeader.toLowerCase().trim();
  if (host.startsWith("[")) {
    const bracketEnd = host.indexOf("]");
    if (bracketEnd !== -1) {
      host = host.slice(0, bracketEnd + 1);
    }
  } else {
    host = host.split(":")[0];
  }

  if (ALLOWED_HOSTNAMES.has(host)) return true;

  const configuredHosts = getConfiguredAllowedHosts();
  if (configuredHosts.has(host)) return true;

  const cfCfg = loadCloudflareConfig();
  if (
    (process.env.ORBIT_ALLOW_QUICK_TUNNEL === "1" || cfCfg.mode === "quick") &&
    host.endsWith(".trycloudflare.com")
  ) {
    return true;
  }

  const tailscaleEnabled =
    Boolean(process.env.ORBIT_ALLOWED_TAILSCALE_LOGINS) ||
    process.env.ORBIT_ENABLE_TAILSCALE === "1";
  if (tailscaleEnabled) {
    if (host.endsWith(".ts.net")) return true;
    const parts = host.split(".").map((n) => parseInt(n, 10));
    if (parts.length === 4 && !parts.some(isNaN)) {
      if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    }
  }

  return false;
}

export function isTrustedClientIp(ip?: string | null): boolean {
  if (!ip) return false;
  const clean = ip.replace(/^::ffff:/, "");
  return clean === "127.0.0.1" || clean === "::1" || clean === "localhost";
}

export function hasReverseProxyHeaders(req: Request): boolean {
  return Boolean(
    req.headers.get("cf-ray") ||
      req.headers.get("cf-connecting-ip") ||
      req.headers.get("x-forwarded-for") ||
      req.headers.get("x-forwarded-host") ||
      req.headers.get("forwarded") ||
      req.headers.get("cf-access-jwt-assertion") ||
      req.headers.get("tailscale-user-login") !== null
  );
}

export function isHttpsRequest(req: Request): boolean {
  try {
    if (new URL(req.url).protocol === "https:") return true;
  } catch {}
  if (req.headers.get("x-forwarded-proto")?.toLowerCase() === "https") return true;
  const cfVisitor = req.headers.get("cf-visitor") || "";
  if (cfVisitor.includes('"https"')) return true;
  return false;
}

function buildAuthCookie(token: string, isHttps: boolean, maxAgeSeconds = 2592000): string {
  return `orbit_auth=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${
    isHttps ? "; Secure" : ""
  }`;
}

let _cachedSelfTailscaleLogin: string | null = null;
let _checkedSelfTailscaleLogin = false;
export function getSelfTailscaleLogin(): string | null {
  if (_checkedSelfTailscaleLogin) return _cachedSelfTailscaleLogin;
  _checkedSelfTailscaleLogin = true;
  try {
    const proc = Bun.spawnSync([
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      "status",
      "--json",
    ]);
    if (proc.exitCode === 0) {
      const json = JSON.parse(proc.stdout.toString());
      const selfUserId = json?.Self?.UserID;
      if (selfUserId && json?.User?.[selfUserId]?.LoginName) {
        _cachedSelfTailscaleLogin = json.User[selfUserId].LoginName.toLowerCase().trim();
        return _cachedSelfTailscaleLogin;
      }
    }
  } catch {}
  return null;
}

export function getAllowedTailscaleLogins(): Set<string> {
  const envVal = process.env.ORBIT_ALLOWED_TAILSCALE_LOGINS;
  if (envVal) {
    return new Set(
      envVal
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    );
  }
  const defaultLogin = getSelfTailscaleLogin();
  return defaultLogin ? new Set([defaultLogin]) : new Set();
}

export interface AuthResult {
  ok: boolean;
  forbidden?: boolean;
  authMethod?: "cloudflare_access" | "tailscale" | "token" | "cookie" | "loopback";
  email?: string;
  tailscaleUser?: string;
  error?: string;
  setCookie?: string;
}

function safeTokenEquals(candidate: string, expected: string): boolean {
  if (!candidate || !expected) return false;
  const bufA = Buffer.from(candidate, "utf8");
  const bufB = Buffer.from(expected, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function verifyRequestAuth(req: Request, clientIp?: string | null): AuthResult {
  const requireAuthEnv = process.env.ORBIT_REQUIRE_AUTH === "1";
  const trustTsHeaders = process.env.ORBIT_TRUST_TAILSCALE_HEADERS !== "0";
  let verifiedTailscaleUser: string | undefined;

  // 1. If Tailscale-User-Login header is present, enforce explicit allowlist.
  const tsHeader = req.headers.get("tailscale-user-login");
  if (tsHeader !== null) {
    const login = tsHeader.trim().toLowerCase();
    if (!login) {
      return { ok: false, forbidden: true, error: "Forbidden: Empty Tailscale user header" };
    }
    const allowed = getAllowedTailscaleLogins();
    if (!allowed.has(login)) {
      console.warn(`[auth] Blocked unauthorized Tailscale user: "${login}"`);
      return {
        ok: false,
        forbidden: true,
        error: `Forbidden: Tailscale user '${login}' is not permitted`,
      };
    }
    verifiedTailscaleUser = login;
    if (!requireAuthEnv && trustTsHeaders) {
      return { ok: true, authMethod: "tailscale", tailscaleUser: login };
    }
  }

  // 2. Check token / cookie authentication (constant-time comparison).
  // Query-string `?token=` is intentionally rejected on API/WS routes so secrets never enter URL logs.
  const expectedToken = getOrCreateOrbitAuthToken();

  const authHeader = req.headers.get("authorization") || "";
  if (authHeader.startsWith("Bearer ") && safeTokenEquals(authHeader.slice(7).trim(), expectedToken)) {
    return { ok: true, authMethod: "token", tailscaleUser: verifiedTailscaleUser };
  }

  const tokenHeader = req.headers.get("x-orbit-token") || "";
  if (safeTokenEquals(tokenHeader, expectedToken)) {
    return { ok: true, authMethod: "token", tailscaleUser: verifiedTailscaleUser };
  }

  const cookieHeader = req.headers.get("cookie") || "";
  const match = cookieHeader.match(/(?:^|;\s*)orbit_auth=([a-zA-Z0-9_\-]+)/);
  if (match && safeTokenEquals(match[1], expectedToken)) {
    return { ok: true, authMethod: "cookie", tailscaleUser: verifiedTailscaleUser };
  }

  // 3. Loopback trust check:
  // Only allow unauthenticated access for true local requests WITHOUT reverse-proxy headers.
  const hostVal = req.headers.get("host") || new URL(req.url).host;
  const host = hostVal.split(":")[0].toLowerCase();
  const isLocalHost = host === "localhost" || host === "127.0.0.1" || host === "::1";

  if (
    isTrustedClientIp(clientIp) &&
    isLocalHost &&
    !hasReverseProxyHeaders(req) &&
    !requireAuthEnv
  ) {
    return { ok: true, authMethod: "loopback", tailscaleUser: verifiedTailscaleUser };
  }

  return { ok: false, forbidden: false, error: "Unauthorized: Orbit authentication required" };
}

export async function verifyRequestAuthAsync(
  req: Request,
  clientIp?: string | null
): Promise<AuthResult> {
  const cfConfig = loadCloudflareAccessConfig();
  const cfJwt = extractCloudflareAccessJwt(req);

  if (cfConfig && cfJwt) {
    const cfRes = await verifyCloudflareAccessJwt(cfJwt, cfConfig);
    if (!cfRes.ok) {
      return {
        ok: false,
        forbidden: true,
        error: cfRes.error || "Forbidden: Invalid Cloudflare Access token",
      };
    }
    return {
      ok: true,
      authMethod: "cloudflare_access",
      email: cfRes.email,
      tailscaleUser: cfRes.email,
    };
  }

  if (process.env.ORBIT_CF_ACCESS_REQUIRED === "1" && hasReverseProxyHeaders(req)) {
    return {
      ok: false,
      forbidden: true,
      error: "Forbidden: Cloudflare Access authentication required",
    };
  }

  return verifyRequestAuth(req, clientIp);
}

export function isCsrfSafe(req: Request): boolean {
  const secFetchSite = req.headers.get("sec-fetch-site");
  if (secFetchSite === "cross-site") {
    return false;
  }

  const origin = req.headers.get("origin");
  if (origin) {
    if (origin === "null" && secFetchSite === "same-origin") {
      return true;
    }
    try {
      const origUrl = new URL(origin);
      if (!isValidHostHeader(origUrl.host)) {
        return false;
      }
      const host = req.headers.get("host") || "";
      if (host && origUrl.host.toLowerCase() === host.toLowerCase()) {
        return true;
      }
    } catch {
      return false;
    }
  }

  const customHeader = req.headers.get("x-orbit-request") || req.headers.get("x-orbit-token");
  if (customHeader) return true;
  if (secFetchSite === "same-origin" || !origin) {
    return true;
  }
  return false;
}

function withSecurityHeaders(
  res: Response,
  extraHeaders?: Record<string, string>,
  isHttps = false
): Response {
  res.headers.set("X-Content-Type-Options", "nosniff");
  res.headers.set("X-Frame-Options", "DENY");
  res.headers.set("Referrer-Policy", "same-origin");
  res.headers.set("X-Robots-Tag", "noindex, nofollow");
  res.headers.set("Cross-Origin-Opener-Policy", "same-origin");
  res.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.headers.set(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self';"
  );
  if (isHttps) {
    res.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.headers.set(k, v);
    }
  }
  return res;
}

function jsonResponse(
  data: any,
  status = 200,
  extraHeaders?: Record<string, string>,
  isHttps = false
): Response {
  const res = new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
  return withSecurityHeaders(res, extraHeaders, isHttps);
}

function renderAuthHtml(errorMessage?: string): string {
  const safeErr = errorMessage
    ? `<p class="err">${errorMessage.replace(/[<>&"]/g, "")}</p>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>cmux Orbit — Sign In</title>
  <style>
    :root { color-scheme: light dark; }
    body { font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif; background: #111113; color: #ececef; display: flex; align-items: center; justify-content: center; min-height: 100dvh; margin: 0; padding: 20px; box-sizing: border-box; }
    @media (prefers-color-scheme: light) {
      body { background: #f7f6f3; color: #18181b; }
      .card { background: #ffffff; border-color: rgba(24,24,27,0.1); }
      p { color: #52525b; }
      input { background: #f7f6f3; border-color: rgba(24,24,27,0.14); color: #18181b; }
      button { background: #18181b; color: #ffffff; }
      code { background: rgba(24,24,27,0.06); }
    }
    .card { background: #1b1b1f; border: 1px solid rgba(255,255,255,0.09); border-radius: 12px; padding: 28px; max-width: 380px; width: 100%; }
    h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; letter-spacing: -0.02em; }
    p { color: #a1a1aa; font-size: 13.5px; margin: 0 0 20px; line-height: 1.55; }
    .err { color: #f87171; font-size: 13px; margin: 0 0 14px; }
    input { width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid rgba(255,255,255,0.14); background: #111113; color: #ececef; font-size: 14px; box-sizing: border-box; margin-bottom: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; outline: none; }
    input:focus { border-color: #de6e46; }
    button { width: 100%; padding: 10px 14px; border-radius: 8px; border: none; background: #ececef; color: #111113; font-size: 14px; font-weight: 600; cursor: pointer; }
    code { background: rgba(255,255,255,0.08); padding: 2px 5px; border-radius: 4px; font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  </style>
</head>
<body>
  <div class="card">
    <h1>cmux Orbit</h1>
    <p>Sign in with your Orbit token from <code>~/.local/state/cmux-orbit/auth_token</code>, or authenticate through Cloudflare Access.</p>
    ${safeErr}
    <form method="POST" action="/api/auth/login">
      <input type="password" name="token" placeholder="Orbit auth token" required autofocus />
      <button type="submit">Continue</button>
    </form>
  </div>
</body>
</html>`;
}

function getWsBufferedAmount(ws: ServerWebSocket<WsClientData>): number {
  return typeof ws.getBufferedAmount === "function" ? ws.getBufferedAmount() : 0;
}

export function startOrbitServer(port = Number(process.env.PORT || 4400)) {
  const wsClients = new Set<ServerWebSocket<WsClientData>>();
  const eventStream = new CmuxEventStream();
  eventStream.start();

  getOrCreateOrbitAuthToken();
  getOrCreateLocalE2eeKey();

  const surfaceActionQueues = new Map<string, Promise<any>>();
  function enqueueSurfaceAction<T>(surfaceId: string, task: () => Promise<T>): Promise<T> {
    const current = surfaceActionQueues.get(surfaceId) || Promise.resolve();
    const next = current.then(task, task);
    surfaceActionQueues.set(surfaceId, next);
    next.finally(() => {
      if (surfaceActionQueues.get(surfaceId) === next) {
        surfaceActionQueues.delete(surfaceId);
      }
    });
    return next;
  }

  let broadcastDebounce: any = null;
  let broadcastPending = false;
  const triggerDashboardBroadcast = () => {
    if (broadcastDebounce) {
      broadcastPending = true;
      return;
    }
    broadcastDebounce = setTimeout(async () => {
      broadcastDebounce = null;
      if (wsClients.size > 0 || edgeSync.getStatus().enabled) {
        try {
          const snapshot = await buildDashboardSnapshot(true);
          edgeSync.notifyDashboard(snapshot);
          if (wsClients.size > 0) {
            const payload = JSON.stringify({ type: "dashboard", data: snapshot });
            for (const ws of wsClients) {
              try {
                if (getWsBufferedAmount(ws) < 256 * 1024) ws.send(payload);
              } catch {
                // ignore
              }
            }
          }
        } catch {
          // ignore
        }
      }
      if (broadcastPending) {
        broadcastPending = false;
        triggerDashboardBroadcast();
      }
    }, 350);
  };

  const edgeSync = startEdgeSyncBridge({
    onQueuedCommand: async (cmd) => {
      if (!isCmuxConnected()) return;
      const payload = cmd.payload || {};
      if (cmd.action === "send_prompt" && payload.workspaceId && payload.surfaceId && typeof payload.text === "string") {
        await enqueueSurfaceAction(String(payload.surfaceId), async () => {
          await cmuxRpc("surface.focus", { surface_id: String(payload.surfaceId) }).catch(() => null);
          await cmuxRpc("surface.send_text", {
            workspace_id: String(payload.workspaceId),
            surface_id: String(payload.surfaceId),
            text: String(payload.text).slice(0, 200_000),
          });
          await new Promise((r) => setTimeout(r, 75));
          await cmuxRpc("surface.send_key", {
            workspace_id: String(payload.workspaceId),
            surface_id: String(payload.surfaceId),
            key: "enter",
          });
        });
        triggerDashboardBroadcast();
      } else if (cmd.action === "feed_permission_reply" && payload.requestId) {
        const allowed = new Set(["once", "always", "all", "bypass", "deny"]);
        const mode = allowed.has(String(payload.mode)) ? String(payload.mode) : "once";
        await cmuxRpc("feed.permission.reply", { request_id: String(payload.requestId), mode });
        triggerDashboardBroadcast();
      }
    },
  });

  eventStream.onEvent((evt) => {
    if (evt.type === "ack" || evt.type === "heartbeat") return;
    invalidateDashboardCache();
    triggerDashboardBroadcast();
    if (evt.surface_id || evt.category === "agent" || evt.category === "hook" || evt.category === "feed") {
      kickSurfacePollSoon(evt.surface_id, 80);
    }
  });

  const unhookCmuxListener = onCmuxConnectionChange((connected) => {
    const payload = JSON.stringify({
      type: "cmux_status",
      connected,
      socketPath: resolveCmuxSocketPath(),
    });
    for (const ws of wsClients) {
      try {
        if (getWsBufferedAmount(ws) < 256 * 1024) ws.send(payload);
      } catch {}
    }
    triggerDashboardBroadcast();
  });

  // Self-scheduling, adaptive-rate streaming surface poll loop + live transcript fs.watch
  let isPolling = false;
  let isRunning = true;
  let pollTimeout: any = null;
  let quickKickTimer: any = null;
  let pendingKickAll = false;
  let pendingKickSurfaceId: string | undefined = undefined;
  let lastAnyWatchedActive = false;
  const surfaceBoostUntil = new Map<string, number>();
  const transcriptWatchers = new Map<string, FSWatcher>();

  const syncTranscriptWatchers = (activePaths: Set<string>) => {
    for (const [path, watcher] of transcriptWatchers.entries()) {
      if (!activePaths.has(path)) {
        try {
          watcher.close();
        } catch {}
        transcriptWatchers.delete(path);
      }
    }
    for (const path of activePaths) {
      if (transcriptWatchers.has(path) || !existsSync(path)) continue;
      try {
        const w = watch(path, { persistent: false }, () => {
          kickSurfacePollSoon(undefined, 60);
        });
        w.on("error", () => {
          try {
            w.close();
          } catch {}
          transcriptWatchers.delete(path);
        });
        transcriptWatchers.set(path, w);
      } catch {
        // ignore fs.watch errors (e.g. deleted file or descriptor limits)
      }
    }
  };

  const pollWatchedSurfacesOnce = async (onlySurfaceId?: string): Promise<boolean> => {
    if (wsClients.size === 0 || isPolling) return lastAnyWatchedActive;
    isPolling = true;
    let anyActive = false;
    const now = Date.now();
    const activeTranscriptPaths = new Set<string>();

    try {
      const watchedMap = new Map<string, { workspaceId: string; surfaceId: string; limit: number; clients: ServerWebSocket<WsClientData>[] }>();
      for (const ws of wsClients) {
        const data = ws.data as WsClientData;
        if (data?.watchedWorkspaceId && data?.watchedSurfaceId) {
          if (onlySurfaceId && data.watchedSurfaceId !== onlySurfaceId) continue;
          const limit = data.watchedLimit || 40;
          const key = `${data.watchedWorkspaceId}:${data.watchedSurfaceId}:${limit}`;
          if (!watchedMap.has(key)) {
            watchedMap.set(key, {
              workspaceId: data.watchedWorkspaceId,
              surfaceId: data.watchedSurfaceId,
              limit,
              clients: [],
            });
          }
          watchedMap.get(key)!.clients.push(ws);
        }
      }

      for (const group of watchedMap.values()) {
        try {
          const detail = await getSurfaceDetail(group.workspaceId, group.surfaceId, group.limit);
          const hash = detail.streamHash || computeSurfaceDetailHash(detail);
          const boosted = (surfaceBoostUntil.get(group.surfaceId) || 0) > now;
          if (detail.surface.state === "running" || detail.liveStream?.isStreaming || boosted) {
            anyActive = true;
          }
          if (detail.surface.transcriptPath) {
            activeTranscriptPaths.add(detail.surface.transcriptPath);
            if (detail.surface.transcriptPath.endsWith("chat_history.jsonl")) {
              const updatesPath = detail.surface.transcriptPath.replace(/chat_history\.jsonl$/, "updates.jsonl");
              if (existsSync(updatesPath)) activeTranscriptPaths.add(updatesPath);
            }
          }

          edgeSync.notifySurfaceDetail(detail);
          const targets = group.clients.filter(
            (ws) => ws.data.lastSurfaceHash !== hash && getWsBufferedAmount(ws) < 256 * 1024
          );
          if (targets.length > 0) {
            const payload = JSON.stringify({ type: "surface_detail", data: detail });
            recordServerWsPush(payload.length, detail.messages?.length || 0);
            for (const ws of targets) {
              ws.data.lastSurfaceHash = hash;
              ws.send(payload);
            }
          }
        } catch {
          // ignore
        }
      }

      if (!onlySurfaceId) {
        syncTranscriptWatchers(activeTranscriptPaths);
        lastAnyWatchedActive = anyActive;
      } else if (anyActive) {
        lastAnyWatchedActive = true;
      }
    } finally {
      isPolling = false;
    }
    return anyActive;
  };

  const scheduleNextPoll = () => {
    if (!isRunning) return;
    if (pollTimeout) clearTimeout(pollTimeout);
    const delayMs = lastAnyWatchedActive ? 380 : 950;
    pollTimeout = setTimeout(async () => {
      pollTimeout = null;
      try {
        await pollWatchedSurfacesOnce();
      } catch {
        // ignore transient poll failure
      }
      scheduleNextPoll();
    }, delayMs);
  };

  const kickSurfacePollSoon = (surfaceId?: string, delayMs = 150) => {
    if (!isRunning || wsClients.size === 0) return;
    if (quickKickTimer) {
      if (!surfaceId || (pendingKickSurfaceId && pendingKickSurfaceId !== surfaceId)) {
        pendingKickAll = true;
        pendingKickSurfaceId = undefined;
      }
      return;
    }
    pendingKickAll = !surfaceId;
    pendingKickSurfaceId = surfaceId;
    quickKickTimer = setTimeout(async () => {
      quickKickTimer = null;
      const targetId = pendingKickAll ? undefined : pendingKickSurfaceId;
      pendingKickAll = false;
      pendingKickSurfaceId = undefined;
      try {
        await pollWatchedSurfacesOnce(targetId);
      } catch {
        // ignore transient kick poll failure
      }
      scheduleNextPoll();
    }, delayMs);
  };

  const boostSurface = (surfaceId?: string, durationMs = 20_000) => {
    if (!surfaceId) return;
    surfaceBoostUntil.set(surfaceId, Date.now() + durationMs);
    lastAnyWatchedActive = true;
    kickSurfacePollSoon(surfaceId, 180);
  };

  scheduleNextPoll();

  const dashboardSyncInterval = setInterval(() => {
    if (wsClients.size > 0 || edgeSync.getStatus().enabled) {
      triggerDashboardBroadcast();
    }
  }, 4500);

  const server = Bun.serve<WsClientData>({
    hostname: process.env.ORBIT_HOST || "127.0.0.1",
    port,
    async fetch(req, srv) {
      const isHttps = isHttpsRequest(req);

      // 1. DNS Rebinding Protection: validate Host header
      const host = req.headers.get("host");
      if (!isValidHostHeader(host)) {
        return withSecurityHeaders(
          new Response("Invalid Host header (DNS rebinding rejected)", { status: 400 }),
          undefined,
          isHttps
        );
      }

      const url = new URL(req.url);
      const pathname = url.pathname;

      // Pre-auth login & one-time pairing exchange routes
      if (pathname === "/api/auth/login" && req.method === "POST") {
        if (!isCsrfSafe(req)) {
          return jsonResponse({ ok: false, error: "Forbidden cross-origin login" }, 403, undefined, isHttps);
        }
        let candidate = "";
        const ctype = (req.headers.get("content-type") || "").toLowerCase();
        if (ctype.includes("application/json")) {
          const body = await req.json().catch(() => ({}));
          candidate = typeof body?.token === "string" ? body.token.trim() : "";
        } else {
          const form = await req.formData().catch(() => null);
          const raw = form?.get("token");
          candidate = typeof raw === "string" ? raw.trim() : "";
        }
        const expected = getOrCreateOrbitAuthToken();
        if (!safeTokenEquals(candidate, expected)) {
          if (ctype.includes("application/json")) {
            return jsonResponse({ ok: false, error: "Invalid Orbit auth token" }, 401, undefined, isHttps);
          }
          return withSecurityHeaders(
            new Response(renderAuthHtml("Invalid Orbit auth token."), {
              status: 401,
              headers: { "Content-Type": "text/html; charset=utf-8" },
            }),
            undefined,
            isHttps
          );
        }
        const cookie = buildAuthCookie(expected, isHttps);
        if (ctype.includes("application/json")) {
          return jsonResponse({ ok: true }, 200, { "Set-Cookie": cookie }, isHttps);
        }
        return withSecurityHeaders(
          new Response(null, {
            status: 302,
            headers: {
              Location: "/",
              "Set-Cookie": cookie,
            },
          }),
          undefined,
          isHttps
        );
      }

      if (pathname === "/pair" && req.method === "GET") {
        const code = url.searchParams.get("code");
        const codeValid = consumePairingCode(code);
        if (!codeValid) {
          const existingAuth = await verifyRequestAuthAsync(req, srv.requestIP(req)?.address);
          if (!existingAuth.ok) {
            if (existingAuth.forbidden) {
              return withSecurityHeaders(
                new Response(existingAuth.error || "Forbidden: Not permitted on this Orbit instance.", {
                  status: 403,
                  headers: { "Content-Type": "text/plain; charset=utf-8" },
                }),
                undefined,
                isHttps
              );
            }
            return withSecurityHeaders(
              new Response(renderAuthHtml("Pairing code is invalid or expired."), {
                status: 401,
                headers: { "Content-Type": "text/html; charset=utf-8" },
              }),
              undefined,
              isHttps
            );
          }
        }
        const cookie = buildAuthCookie(getOrCreateOrbitAuthToken(), isHttps);
        return withSecurityHeaders(
          new Response(null, {
            status: 302,
            headers: {
              Location: "/",
              "Set-Cookie": cookie,
            },
          }),
          undefined,
          isHttps
        );
      }

      // 2. Authentication & Authorization (Cloudflare Access JWKS, Tailscale identity, Token/Cookie, or local-only loopback)
      const clientIp = srv.requestIP(req)?.address;
      const auth = await verifyRequestAuthAsync(req, clientIp);

      if (!auth.ok) {
        if (auth.forbidden) {
          if (pathname.startsWith("/api/")) {
            return jsonResponse({ ok: false, error: auth.error || "Forbidden" }, 403, undefined, isHttps);
          }
          return withSecurityHeaders(
            new Response(auth.error || "Forbidden: Not permitted on this Orbit instance.", {
              status: 403,
              headers: { "Content-Type": "text/plain; charset=utf-8" },
            }),
            undefined,
            isHttps
          );
        }

        if (pathname.startsWith("/api/")) {
          return jsonResponse({ ok: false, error: auth.error || "Unauthorized" }, 401, undefined, isHttps);
        }
        return withSecurityHeaders(
          new Response(renderAuthHtml(), {
            status: 401,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          }),
          undefined,
          isHttps
        );
      }

      if (pathname === "/api/auth/logout" && req.method === "POST") {
        if (!isCsrfSafe(req)) {
          return jsonResponse({ ok: false, error: "Forbidden cross-origin logout" }, 403, undefined, isHttps);
        }
        return jsonResponse(
          { ok: true },
          200,
          { "Set-Cookie": buildAuthCookie("", isHttps, 0) },
          isHttps
        );
      }

      if (pathname === "/api/auth/pair-code" && req.method === "POST") {
        if (!isCsrfSafe(req)) {
          return jsonResponse({ ok: false, error: "Forbidden cross-origin pair-code request" }, 403, undefined, isHttps);
        }
        const code = mintPairingCode();
        return jsonResponse({ ok: true, code, expiresInSeconds: 300 }, 200, undefined, isHttps);
      }

      if (pathname === "/api/auth/status" && req.method === "GET") {
        const cfCfg = loadCloudflareConfig();
        const e2eeKeyId = await computeKeyId(getOrCreateLocalE2eeKey()).catch(() => undefined);
        return jsonResponse(
          {
            ok: true,
            data: {
              authMethod: auth.authMethod || "unknown",
              email: auth.email || null,
              e2eeKeyId: e2eeKeyId || null,
              cloudflareMode: cfCfg.mode,
              publicHostname: cfCfg.publicHostname || null,
              edgeSync: edgeSync.getStatus(),
            },
          },
          200,
          undefined,
          isHttps
        );
      }

      // 3. WebSocket upgrade (CSWSH Protection)
      if (pathname === "/ws") {
        const origin = req.headers.get("origin");
        if (origin) {
          try {
            const originHost = new URL(origin).host;
            if (!isValidHostHeader(originHost)) {
              return withSecurityHeaders(new Response("Forbidden WebSocket origin", { status: 403 }), undefined, isHttps);
            }
          } catch {
            return withSecurityHeaders(new Response("Invalid WebSocket origin", { status: 403 }), undefined, isHttps);
          }
        }
        const upgraded = srv.upgrade(req, {
          data: {
            tailscaleUser: auth.tailscaleUser,
          },
        });
        if (upgraded) return undefined;
        return withSecurityHeaders(new Response("WebSocket upgrade failed", { status: 400 }), undefined, isHttps);
      }

      // REST API Routes
      if (pathname === "/api/health") {
        return jsonResponse({
          ok: true,
          service: "cmux-orbit",
          version: "1.0.0",
          cmuxConnected: isCmuxConnected(),
          socketPath: resolveCmuxSocketPath(),
          timestamp: new Date().toISOString(),
        });
      }

      if (pathname === "/api/telemetry" && req.method === "POST") {
        if (!isCsrfSafe(req)) {
          return jsonResponse({ ok: false, error: "Forbidden cross-origin telemetry request" }, 403, undefined, isHttps);
        }
        try {
          const raw = await req.text();
          if (raw.length > 64 * 1024) {
            return jsonResponse({ ok: false, error: "Telemetry batch exceeds 64 KB limit" }, 413, undefined, isHttps);
          }
          const parsed = raw ? JSON.parse(raw) : {};
          const result = ingestTelemetryBatch(parsed, {
            userAgent: req.headers.get("user-agent") || undefined,
          });
          return jsonResponse({ ok: true, data: result }, 200, undefined, isHttps);
        } catch {
          return jsonResponse({ ok: false, error: "Invalid telemetry JSON" }, 400, undefined, isHttps);
        }
      }

      if (pathname === "/api/telemetry/summary" && req.method === "GET") {
        const hours = Number(url.searchParams.get("hours") || 24);
        return jsonResponse({ ok: true, data: getTelemetrySummary(hours) }, 200, undefined, isHttps);
      }

      if (pathname === "/api/telemetry/clear" && req.method === "POST") {
        if (!isCsrfSafe(req)) {
          return jsonResponse({ ok: false, error: "Forbidden cross-origin telemetry request" }, 403, undefined, isHttps);
        }
        clearTelemetry();
        return jsonResponse({ ok: true }, 200, undefined, isHttps);
      }

      if (pathname === "/api/dashboard" && req.method === "GET") {
        try {
          const snapshot = await buildDashboardSnapshot();
          return jsonResponse({ ok: true, data: snapshot });
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message || "Failed to load dashboard" }, 500);
        }
      }

      if (pathname === "/api/surface" && req.method === "GET") {
        const workspaceId = url.searchParams.get("workspaceId") || "";
        const surfaceId = url.searchParams.get("surfaceId") || "";
        const limit = Number(url.searchParams.get("limit") || "40");
        if (!surfaceId) {
          return jsonResponse({ ok: false, error: "surfaceId is required" }, 400);
        }
        try {
          const detail = await getSurfaceDetail(workspaceId, surfaceId, Number.isFinite(limit) ? limit : 40);
          return jsonResponse({ ok: true, data: detail });
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message || "Failed to load surface" }, 404);
        }
      }

      if (pathname === "/api/git" && req.method === "GET") {
        const cwd = url.searchParams.get("cwd") || "";
        const sourceRaw = (url.searchParams.get("source") || "all").toLowerCase();
        const source = sourceRaw === "staged" || sourceRaw === "unstaged" ? sourceRaw : "all";
        if (cwd) {
          const safe = isPathSafeAndAllowed(cwd);
          if (!safe.ok) {
            return jsonResponse({ ok: false, error: safe.error || "Git inspection denied" }, 403);
          }
        }
        try {
          const gitInfo = await inspectGitWorkspace(cwd, source);
          return jsonResponse({ ok: true, data: gitInfo });
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message || "Git inspection failed" }, 500);
        }
      }

      if (pathname === "/api/models" && req.method === "GET") {
        const force = url.searchParams.get("refresh") === "1";
        try {
          const catalog = await getProviderCatalog(force);
          return jsonResponse({ ok: true, data: catalog });
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message || "Failed to load provider models" }, 500);
        }
      }

      if (pathname === "/api/workspace-files" && req.method === "GET") {
        const cwd = url.searchParams.get("cwd") || "";
        if (!cwd) {
          return jsonResponse({ ok: false, error: "cwd is required" }, 400);
        }
        const safe = isPathSafeAndAllowed(cwd);
        if (!safe.ok) {
          return jsonResponse({ ok: false, error: safe.error || "Directory access denied" }, 403);
        }
        const files = listWorkspaceMarkdownFiles(cwd, 40);
        return jsonResponse({ ok: true, data: files });
      }

      if (pathname === "/api/todos" && req.method === "GET") {
        const workspaceId = url.searchParams.get("workspaceId") || "";
        try {
          const params: Record<string, any> = {};
          if (workspaceId) params.workspace_id = workspaceId;
          const res = await cmuxRpc<any>("workspace.todo.list", params, 2500);
          return jsonResponse({ ok: true, data: res });
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message || "Failed to load todos" }, 500);
        }
      }

      if (pathname === "/api/workspace-status" && req.method === "GET") {
        const workspaceId = url.searchParams.get("workspaceId") || "";
        try {
          const params: Record<string, any> = {};
          if (workspaceId) params.workspace_id = workspaceId;
          const res = await cmuxRpc<any>("workspace.status.get", params, 2500);
          return jsonResponse({ ok: true, data: res });
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message || "Failed to load workspace status" }, 500);
        }
      }

      if (pathname === "/api/notifications" && req.method === "GET") {
        try {
          const res = await cmuxRpc<any>("notification.list", {}, 2500);
          return jsonResponse({ ok: true, data: res?.notifications || res?.items || [] });
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message || "Failed to load notifications" }, 500);
        }
      }

      if (pathname === "/api/agent-messages" && req.method === "GET") {
        const limit = Number(url.searchParams.get("limit") || "40");
        try {
          const res = await cmuxRpc<any>("agent.message.list", { limit: Math.min(100, Math.max(1, limit)) }, 2500);
          return jsonResponse({ ok: true, data: res?.messages || [] });
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message || "Failed to load agent messages" }, 500);
        }
      }

      if (pathname === "/api/vault/search" && req.method === "GET") {
        const q = (url.searchParams.get("q") || "").trim();
        const limit = Number(url.searchParams.get("limit") || "30");
        if (!q) {
          return jsonResponse({ ok: false, error: "q is required" }, 400);
        }
        try {
          const res = await cmuxRpc<any>("vault.search", { query: q, limit: Math.min(60, Math.max(1, limit)) }, 8000);
          return jsonResponse({ ok: true, data: res?.sessions || [] });
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message || "Vault search failed" }, 500);
        }
      }

      if (pathname === "/api/vault/checkpoints" && req.method === "GET") {
        const agent = (url.searchParams.get("agent") || "").trim();
        const session = (url.searchParams.get("session") || "").trim();
        if (!agent || !session) {
          return jsonResponse({ ok: false, error: "agent and session are required" }, 400);
        }
        try {
          const res = await cmuxRpc<any>("vault.checkpoints", { agent, session }, 4000);
          return jsonResponse({ ok: true, data: res?.checkpoints || [] });
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message || "Failed to load checkpoints" }, 500);
        }
      }

      if (pathname === "/api/file" && req.method === "GET") {
        const path = url.searchParams.get("path") || "";
        const cwd = url.searchParams.get("cwd") || undefined;
        if (!path) {
          return jsonResponse({ ok: false, error: "path is required" }, 400);
        }
        const preview = readFilePreview(path, cwd);
        return jsonResponse({ ok: preview.ok, data: preview });
      }

      if (pathname === "/api/dirs" && req.method === "GET") {
        const queryPath = url.searchParams.get("path") || join(process.env.HOME || "", "Projects");
        const fullPath = resolveSafeFilePath(queryPath);
        const safe = isPathSafeAndAllowed(fullPath);
        if (!safe.ok) {
          return jsonResponse({ ok: false, error: safe.error || "Directory access denied" }, 403);
        }
        try {
          if (existsSync(fullPath) && statSync(fullPath).isDirectory()) {
            const entries = readdirSync(fullPath, { withFileTypes: true })
              .filter((ent) => ent.isDirectory() && !ent.name.startsWith("."))
              .slice(0, 40)
              .map((ent) => formatDirectoryEntry(join(fullPath, ent.name)));
            return jsonResponse({
              ok: true,
              data: {
                currentPath: fullPath,
                parentPath: fullPath === (process.env.HOME || "") ? null : resolve(fullPath, ".."),
                items: entries,
              },
            });
          }
          return jsonResponse({ ok: false, error: "Not a directory" }, 400);
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message || "Failed to list directory" }, 500);
        }
      }

      if (pathname === "/api/vault" && req.method === "GET") {
        const q = (url.searchParams.get("q") || "").toLowerCase().trim();
        const agentFilter = (url.searchParams.get("agent") || "").toLowerCase().trim();
        const sessions = await getVaultSessions(true);
        const filtered = sessions
          .filter((s) => {
            if (agentFilter && s.agent.toLowerCase() !== agentFilter) return false;
            if (!q) return true;
            return (
              (s.title || "").toLowerCase().includes(q) ||
              (s.cwd || "").toLowerCase().includes(q) ||
              (s.agent || "").toLowerCase().includes(q) ||
              (s.session_id || "").toLowerCase().includes(q)
            );
          })
          .slice(0, 60);
        return jsonResponse({ ok: true, data: filtered });
      }

      if (pathname === "/api/vault/transcript" && req.method === "GET") {
        const file = url.searchParams.get("file") || "";
        const agent = url.searchParams.get("agent") || undefined;
        if (!file) {
          return jsonResponse({ ok: false, error: "file is required" }, 400, undefined, isHttps);
        }
        const fullFile = resolveSafeFilePath(file);
        const safe = isPathSafeAndAllowed(fullFile);
        if (!safe.ok) {
          return jsonResponse({ ok: false, error: safe.error || "Transcript access denied" }, 403, undefined, isHttps);
        }
        const messages = parseTranscriptFile(fullFile, agent, 80).map((m) => ({
          ...m,
          text: redactSecrets(m.text),
          thinking: m.thinking ? redactSecrets(m.thinking) : undefined,
          toolCalls: m.toolCalls.map((tc) => ({
            ...tc,
            input: tc.input ? redactSecrets(tc.input) : undefined,
            output: tc.output ? redactSecrets(tc.output) : undefined,
          })),
        }));
        return jsonResponse({ ok: true, data: messages }, 200, undefined, isHttps);
      }

      if (pathname === "/api/slash-commands" && req.method === "GET") {
        const agent = (url.searchParams.get("agent") || "claude").toLowerCase().trim();
        const rawCwd = (url.searchParams.get("cwd") || "").trim();
        let safeCwd: string | undefined;
        if (rawCwd) {
          const fullCwd = resolveSafeFilePath(rawCwd);
          if (isPathSafeAndAllowed(fullCwd).ok) {
            safeCwd = fullCwd;
          }
        }
        const providers = await getProviderCatalog().catch(() => []);
        const normAgent =
          agent === "ag" || agent === "agy" || agent === "gemini" ? "antigravity" : agent;
        const matchedProvider = providers.find((p) => p.provider === normAgent);
        const catalog = getSlashCommandCatalog(agent, safeCwd, matchedProvider?.models);
        return jsonResponse({ ok: true, data: catalog });
      }

      if (pathname === "/api/feed" && req.method === "GET") {
        const pendingOnly = url.searchParams.get("all") !== "1";
        try {
          const feed = await cmuxRpc<any>("feed.list", pendingOnly ? { pending_only: true } : {}, 3000);
          const parsed = (Array.isArray(feed?.items) ? feed.items : [])
            .map(parseFeedItem)
            .filter(Boolean);
          return jsonResponse({ ok: true, data: parsed });
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message || "Failed to fetch feed" }, 500);
        }
      }

      if (pathname === "/api/media" && (req.method === "GET" || req.method === "HEAD")) {
        const rawPath = url.searchParams.get("path") || "";
        if (!rawPath) {
          return jsonResponse({ ok: false, error: "path is required" }, 400, undefined, isHttps);
        }
        const fullPath = resolveSafeFilePath(rawPath);
        const safe = isMediaSafeAndAllowed(fullPath);
        if (!safe.ok) {
          return jsonResponse({ ok: false, error: safe.error || "Media access denied" }, 403, undefined, isHttps);
        }
        if (!existsSync(fullPath)) {
          return jsonResponse({ ok: false, error: "Media file not found" }, 404, undefined, isHttps);
        }

        const lower = fullPath.toLowerCase();
        let contentType = "application/octet-stream";
        let forceAttachment = false;
        if (lower.endsWith(".png")) contentType = "image/png";
        else if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) contentType = "image/jpeg";
        else if (lower.endsWith(".gif")) contentType = "image/gif";
        else if (lower.endsWith(".webp")) contentType = "image/webp";
        else if (lower.endsWith(".bmp")) contentType = "image/bmp";
        else if (lower.endsWith(".ico")) contentType = "image/x-icon";
        else if (lower.endsWith(".svg")) {
          contentType = "image/svg+xml";
          forceAttachment = true;
        } else if (lower.endsWith(".pdf")) {
          contentType = "application/pdf";
          forceAttachment = true;
        } else if (lower.endsWith(".txt") || lower.endsWith(".log")) {
          contentType = "text/plain; charset=utf-8";
          forceAttachment = true;
        } else if (lower.endsWith(".md")) {
          contentType = "text/markdown; charset=utf-8";
          forceAttachment = true;
        } else if (lower.endsWith(".json")) {
          contentType = "application/json; charset=utf-8";
          forceAttachment = true;
        } else {
          forceAttachment = true;
        }

        const bunFile = Bun.file(fullPath);
        const headers: Record<string, string> = {
          "Content-Type": contentType,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
        };
        if (forceAttachment) {
          headers["Content-Disposition"] = "attachment";
        }
        const res = new Response(bunFile, { headers });
        return withSecurityHeaders(res, { "Content-Security-Policy": "default-src 'none'; sandbox" }, isHttps);
      }

      if (pathname === "/api/upload" && req.method === "POST") {
        if (!isCsrfSafe(req)) {
          return jsonResponse({ ok: false, error: "Forbidden cross-origin upload request" }, 403, undefined, isHttps);
        }
        try {
          const MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB cap
          const contentLength = Number(req.headers.get("content-length") || "0");
          if (contentLength > MAX_UPLOAD_BYTES + 65536) {
            return jsonResponse({ ok: false, error: "Upload exceeds maximum allowed size (15 MB)" }, 413, undefined, isHttps);
          }

          const formData = await req.formData();
          const file = formData.get("file");
          if (!file || typeof file === "string") {
            return jsonResponse({ ok: false, error: "No file uploaded in 'file' field" }, 400, undefined, isHttps);
          }
          const blob = file as File;
          if (blob.size > MAX_UPLOAD_BYTES) {
            return jsonResponse({ ok: false, error: "Upload exceeds maximum allowed size (15 MB)" }, 413, undefined, isHttps);
          }

          const originalName = blob.name || "upload.png";
          const rawExt = extname(originalName).toLowerCase() || ".png";
          const cleanExt = rawExt.replace(/[^a-z0-9.]/g, "") || ".png";

          // Note: .svg is intentionally excluded to prevent stored SVG script/XSS execution
          const ALLOWED_EXTS = new Set([
            ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".pdf",
            ".txt", ".md", ".json", ".csv", ".log"
          ]);
          if (!ALLOWED_EXTS.has(cleanExt)) {
            return jsonResponse({ ok: false, error: `Disallowed upload file extension: ${cleanExt}` }, 400, undefined, isHttps);
          }

          if (!existsSync(MEDIA_DIR)) {
            mkdirSync(MEDIA_DIR, { recursive: true, mode: 0o700 });
          }

          const filename = `media-${Date.now()}-${randomBytes(4).toString("hex")}${cleanExt}`;
          const targetPath = join(MEDIA_DIR, filename);

          const arrayBuffer = await blob.arrayBuffer();
          await Bun.write(targetPath, arrayBuffer);
          try {
            chmodSync(targetPath, 0o600);
          } catch {}

          const previewUrl = `/api/media?path=${encodeURIComponent(targetPath)}`;

          return jsonResponse({
            ok: true,
            filePath: targetPath,
            filename: originalName,
            size: blob.size,
            mimeType: blob.type || "application/octet-stream",
            previewUrl,
          }, 200, undefined, isHttps);
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message || "Upload failed" }, 500, undefined, isHttps);
        }
      }

      // Mutating Actions (Strict CSRF Check & cmux Connected Check)
      if (pathname === "/api/action" && req.method === "POST") {
        if (!isCsrfSafe(req)) {
          return jsonResponse({ ok: false, error: "Forbidden cross-origin action request" }, 403);
        }

        const body = await req.json().catch(() => ({}));
        const action = body?.action;

        // Remote launch cmux app even when socket is disconnected
        if (action === "launch_cmux") {
          try {
            Bun.spawn(["open", "-a", "/Applications/cmux.app"]);
            return jsonResponse({ ok: true, message: "Launching cmux on Mac..." });
          } catch (e: any) {
            return jsonResponse({ ok: false, error: e?.message || "Failed to launch cmux" }, 500);
          }
        }

        if (!isCmuxConnected()) {
          return jsonResponse(
            {
              ok: false,
              error: "cmux is currently unreachable (cmux app may be closed or restarting). Actions are temporarily paused.",
            },
            503
          );
        }

        try {
          if (action === "send_prompt") {
            const { workspaceId, surfaceId, text, submit = true, clearLineFirst = false } = body;
            if (!workspaceId || !surfaceId || typeof text !== "string") {
              return jsonResponse({ ok: false, error: "workspaceId, surfaceId, and text required" }, 400);
            }
            if (text.length > 200_000) {
              return jsonResponse({ ok: false, error: "Prompt text exceeds maximum allowed length (200KB)" }, 413);
            }

            const trimmedText = text.trim();
            const isSlashCmd = trimmedText.startsWith("/");

            await enqueueSurfaceAction(surfaceId, async () => {
              await cmuxRpc("surface.focus", { surface_id: surfaceId }).catch(() => null);

              // If executing a slash command or explicit clearLineFirst, check if the TUI has an open overlay
              // or leftover draft text sitting on the prompt line so the command starts cleanly at column 0.
              if (isSlashCmd || clearLineFirst) {
                try {
                  const preSnap = await cmuxRpc<{ text: string }>(
                    "surface.read_text",
                    { workspace_id: workspaceId, surface_id: surfaceId, lines: 16, scrollback: false },
                    600
                  );
                  const preLines = (preSnap?.text || "")
                    .split("\n")
                    .map((l) => l.trim())
                    .filter(Boolean);
                  const tailBlock = preLines.slice(-8).join("\n");

                  // Dismiss any open TUI overlay first
                  if (/\b(?:esc to cancel|esc to close|esc to exit)\b/i.test(tailBlock) && !/esc to cancel\s+Gemini/i.test(tailBlock)) {
                    await cmuxRpc("surface.send_key", {
                      workspace_id: workspaceId,
                      surface_id: surfaceId,
                      key: "escape",
                    }).catch(() => null);
                    await new Promise((r) => setTimeout(r, 70));
                  }

                  // Check if the prompt line already has unsubmitted draft text (e.g. `❯ /old` or `│ ❯ draft`)
                  const hasDraftOnPrompt = preLines.some(
                    (ln) =>
                      (/^(?:❯|>)\s+\S+/.test(ln) && !/bypass permissions/i.test(ln)) ||
                      (/^│\s*❯\s+\S+/.test(ln) && !/^│\s*❯\s+│$/.test(ln))
                  );
                  if (hasDraftOnPrompt || clearLineFirst) {
                    await cmuxRpc("surface.send_key", {
                      workspace_id: workspaceId,
                      surface_id: surfaceId,
                      key: "ctrl+a",
                    }).catch(() => null);
                    await new Promise((r) => setTimeout(r, 25));
                    await cmuxRpc("surface.send_key", {
                      workspace_id: workspaceId,
                      surface_id: surfaceId,
                      key: "ctrl+k",
                    }).catch(() => null);
                    await new Promise((r) => setTimeout(r, 40));
                  }
                } catch {
                  // Ignore pre-check error and proceed with send
                }
              }

              // For multiline prompts (non-slash), prefer bracketed paste so embedded newlines don't submit early
              if (text.includes("\n") && !isSlashCmd) {
                const pasted = await cmuxRpc("terminal.paste", {
                  workspace_id: workspaceId,
                  surface_id: surfaceId,
                  text,
                }).catch(() => null);
                if (!pasted) {
                  await cmuxRpc("surface.send_text", {
                    workspace_id: workspaceId,
                    surface_id: surfaceId,
                    text,
                  });
                }
              } else {
                await cmuxRpc("surface.send_text", {
                  workspace_id: workspaceId,
                  surface_id: surfaceId,
                  text: isSlashCmd ? trimmedText : text,
                });
              }

              if (submit) {
                await new Promise((r) => setTimeout(r, 75));
                await cmuxRpc("surface.send_key", {
                  workspace_id: workspaceId,
                  surface_id: surfaceId,
                  key: "enter",
                });

                // In Ink/Ratatui TUIs (Claude, Antigravity, Grok), typing a slash command like `/status` or `/model`
                // opens an inline slash-autocomplete popup that may consume the first Enter just to complete `/cmd `
                // on the prompt line instead of executing it. Verify and send a second Enter if needed.
                if (isSlashCmd) {
                  await new Promise((r) => setTimeout(r, 180));
                  try {
                    const postSnap = await cmuxRpc<{ text: string }>(
                      "surface.read_text",
                      { workspace_id: workspaceId, surface_id: surfaceId, lines: 16, scrollback: false },
                      600
                    );
                    const postLines = (postSnap?.text || "")
                      .split("\n")
                      .map((l) => l.replace(/\u00a0/g, " ").trim())
                      .filter(Boolean);
                    const cmdToken = trimmedText.split(/\s+/)[0]; // e.g. "/status"
                    const stillSittingInPrompt = postLines.slice(-10).some((ln) => {
                      const m = ln.match(/^(?:│\s*)?(?:❯|>)\s+(\/[a-zA-Z0-9_:\-]+.*?)(?:\s*│)?$/);
                      if (!m) return false;
                      const inBox = m[1].trim();
                      return inBox === trimmedText || inBox === cmdToken;
                    });
                    if (stillSittingInPrompt) {
                      await cmuxRpc("surface.send_key", {
                        workspace_id: workspaceId,
                        surface_id: surfaceId,
                        key: "enter",
                      });
                    }
                  } catch {
                    // ignore post-check error
                  }
                }
              }
            });
            boostSurface(surfaceId, 25_000);
            triggerDashboardBroadcast();
            return jsonResponse({ ok: true });
          }

          if (action === "send_key") {
            const { workspaceId, surfaceId, key } = body;
            if (!workspaceId || !surfaceId || !key) {
              return jsonResponse({ ok: false, error: "workspaceId, surfaceId, and key required" }, 400);
            }
            await enqueueSurfaceAction(surfaceId, async () => {
              await cmuxRpc("surface.focus", { surface_id: surfaceId }).catch(() => null);
              await cmuxRpc("surface.send_key", {
                workspace_id: workspaceId,
                surface_id: surfaceId,
                key,
              });
            });
            boostSurface(surfaceId, 25_000);
            triggerDashboardBroadcast();
            return jsonResponse({ ok: true });
          }

          if (action === "resize_terminal" || action === "resize") {
            const { surfaceId, cols, rows } = body;
            if (!surfaceId || !cols || !rows) {
              return jsonResponse({ ok: false, error: "surfaceId, cols, and rows required" }, 400);
            }
            await enqueueSurfaceAction(surfaceId, async () => {
              try {
                await cmuxRpc("terminal.size_policy.set", {
                  surface_id: surfaceId,
                  mode: "fixed",
                  fixed_cols: Number(cols),
                  fixed_rows: Number(rows),
                });
              } catch {
                await cmuxRpc("mobile.terminal.viewport", {
                  surface_id: surfaceId,
                  columns: Number(cols),
                  rows: Number(rows),
                }).catch(() => null);
              }
            });
            return jsonResponse({ ok: true });
          }

          if (action === "answer_prompt") {
            const { workspaceId, surfaceId, key, submit = true } = body;
            if (!workspaceId || !surfaceId || !key) {
              return jsonResponse({ ok: false, error: "workspaceId, surfaceId, and key required" }, 400);
            }
            await enqueueSurfaceAction(surfaceId, async () => {
              await cmuxRpc("surface.focus", { surface_id: surfaceId }).catch(() => null);
              if (key === "escape" || key === "ctrl+c" || key === "enter") {
                await cmuxRpc("surface.send_key", {
                  workspace_id: workspaceId,
                  surface_id: surfaceId,
                  key,
                });
              } else {
                await cmuxRpc("surface.send_text", {
                  workspace_id: workspaceId,
                  surface_id: surfaceId,
                  text: String(key),
                });
                if (submit) {
                  await new Promise((r) => setTimeout(r, 50));
                  await cmuxRpc("surface.send_key", {
                    workspace_id: workspaceId,
                    surface_id: surfaceId,
                    key: "enter",
                  });
                }
              }
            });
            boostSurface(surfaceId, 25_000);
            triggerDashboardBroadcast();
            return jsonResponse({ ok: true });
          }

          if (action === "select_workspace") {
            const { workspaceId } = body;
            await cmuxRpc("workspace.select", { workspace_id: workspaceId });
            triggerDashboardBroadcast();
            return jsonResponse({ ok: true });
          }

          if (action === "focus_surface") {
            const { surfaceId } = body;
            await cmuxRpc("surface.focus", { surface_id: surfaceId });
            triggerDashboardBroadcast();
            return jsonResponse({ ok: true });
          }

          if (action === "spawn_workspace") {
            const { cwd, title, command, provider, model, effort, initialPrompt } = body;
            if (cwd) {
              const safe = isPathSafeAndAllowed(cwd);
              if (!safe.ok) {
                return jsonResponse({ ok: false, error: `Invalid cwd: ${safe.error}` }, 400);
              }
            }
            const safeCmd = provider
              ? buildProviderLaunchCommand(provider, model, effort, command)
              : typeof command === "string"
              ? command.replace(/[\r\n\0]+/g, " ").trim()
              : "";
            const params: Record<string, any> = {};
            if (title) params.title = String(title).slice(0, 120);
            if (cwd) params.cwd = cwd;
            if (safeCmd) params.initial_command = safeCmd;

            const created = await cmuxRpc<any>("workspace.create", params, 4000);
            const newWsId = created?.workspace_id || created?.workspace?.id || created?.id;
            let newSurfaceId: string | undefined =
              created?.surface_id || created?.surface?.id || created?.surfaces?.[0]?.id;
            if (!newSurfaceId && newWsId) {
              const sList = await cmuxRpc<any>("surface.list", { workspace_id: newWsId }, 1500).catch(() => null);
              newSurfaceId = sList?.surfaces?.[0]?.id;
            }

            if (initialPrompt && newWsId) {
              setTimeout(async () => {
                try {
                  let firstSurf = newSurfaceId;
                  if (!firstSurf) {
                    const sList = await cmuxRpc<any>("surface.list", { workspace_id: newWsId });
                    firstSurf = sList?.surfaces?.[0]?.id;
                  }
                  if (firstSurf) {
                    const pasted = await cmuxRpc("terminal.paste", {
                      workspace_id: newWsId,
                      surface_id: firstSurf,
                      text: String(initialPrompt),
                    }).catch(() => null);
                    if (!pasted) {
                      await cmuxRpc("surface.send_text", {
                        workspace_id: newWsId,
                        surface_id: firstSurf,
                        text: String(initialPrompt),
                      });
                    }
                    await new Promise((r) => setTimeout(r, 90));
                    await cmuxRpc("surface.send_key", {
                      workspace_id: newWsId,
                      surface_id: firstSurf,
                      key: "enter",
                    });
                  }
                } catch {
                  // ignore
                }
              }, 2200);
            }

            invalidateDashboardCache();
            if (newSurfaceId) boostSurface(newSurfaceId, 20_000);
            triggerDashboardBroadcast();
            return jsonResponse({
              ok: true,
              workspaceId: newWsId,
              surfaceId: newSurfaceId,
              data: created,
            });
          }

          if (action === "spawn_surface") {
            const { workspaceId, cwd, title, command, provider, model, effort, initialPrompt } = body;
            if (!workspaceId) {
              return jsonResponse({ ok: false, error: "workspaceId required" }, 400);
            }
            if (cwd) {
              const safe = isPathSafeAndAllowed(cwd);
              if (!safe.ok) {
                return jsonResponse({ ok: false, error: `Invalid cwd: ${safe.error}` }, 400);
              }
            }
            const created = await cmuxRpc<any>(
              "surface.create",
              {
                workspace_id: workspaceId,
                type: "terminal",
                ...(title ? { title } : {}),
              },
              4000
            );
            const safeCmd = provider
              ? buildProviderLaunchCommand(provider, model, effort, command)
              : typeof command === "string"
              ? command.replace(/[\r\n\0]+/g, " ").trim()
              : "";
            const newSurfaceId = created?.surface_id || created?.surface?.id || created?.id;
            if (newSurfaceId && (cwd || safeCmd)) {
              await new Promise((r) => setTimeout(r, 350));
              const parts: string[] = [];
              if (cwd) parts.push(`cd ${escapeShellArg(cwd)}`);
              if (safeCmd) parts.push(safeCmd);
              const cmdLine = parts.join(" && ");
              await cmuxRpc("surface.send_text", {
                workspace_id: workspaceId,
                surface_id: newSurfaceId,
                text: cmdLine,
              });
              await new Promise((r) => setTimeout(r, 60));
              await cmuxRpc("surface.send_key", {
                workspace_id: workspaceId,
                surface_id: newSurfaceId,
                key: "enter",
              });

              if (initialPrompt) {
                setTimeout(async () => {
                  try {
                    const pasted = await cmuxRpc("terminal.paste", {
                      workspace_id: workspaceId,
                      surface_id: newSurfaceId,
                      text: String(initialPrompt),
                    }).catch(() => null);
                    if (!pasted) {
                      await cmuxRpc("surface.send_text", {
                        workspace_id: workspaceId,
                        surface_id: newSurfaceId,
                        text: String(initialPrompt),
                      });
                    }
                    await new Promise((r) => setTimeout(r, 90));
                    await cmuxRpc("surface.send_key", {
                      workspace_id: workspaceId,
                      surface_id: newSurfaceId,
                      key: "enter",
                    });
                  } catch {
                    // ignore
                  }
                }, 2200);
              }
            }
            invalidateDashboardCache();
            if (newSurfaceId) boostSurface(newSurfaceId, 20_000);
            triggerDashboardBroadcast();
            return jsonResponse({
              ok: true,
              workspaceId,
              surfaceId: newSurfaceId,
              data: created,
            });
          }

          // Native cmux Feed Replies (permissionRequest, question, exitPlan)
          if (action === "feed_permission_reply") {
            const { requestId, mode = "once" } = body;
            if (!requestId) return jsonResponse({ ok: false, error: "requestId required" }, 400);
            const allowedModes = new Set(["once", "always", "all", "bypass", "deny"]);
            const safeMode = allowedModes.has(String(mode)) ? String(mode) : "once";
            const res = await cmuxRpc("feed.permission.reply", {
              request_id: String(requestId),
              mode: safeMode,
            });
            invalidateDashboardCache();
            kickSurfacePollSoon(undefined, 100);
            triggerDashboardBroadcast();
            return jsonResponse({ ok: true, data: res });
          }

          if (action === "feed_question_reply") {
            const { requestId, selections } = body;
            if (!requestId || !Array.isArray(selections)) {
              return jsonResponse({ ok: false, error: "requestId and selections[] required" }, 400);
            }
            const res = await cmuxRpc("feed.question.reply", {
              request_id: String(requestId),
              selections: selections.map((s: any) => String(s)),
            });
            invalidateDashboardCache();
            kickSurfacePollSoon(undefined, 100);
            triggerDashboardBroadcast();
            return jsonResponse({ ok: true, data: res });
          }

          if (action === "feed_exit_plan_reply") {
            const { requestId, mode = "auto", feedback } = body;
            if (!requestId) return jsonResponse({ ok: false, error: "requestId required" }, 400);
            const params: Record<string, any> = {
              request_id: String(requestId),
              mode: String(mode),
            };
            if (typeof feedback === "string" && feedback.trim()) {
              params.feedback = feedback.trim().slice(0, 4000);
            }
            const res = await cmuxRpc("feed.exit_plan.reply", params);
            invalidateDashboardCache();
            kickSurfacePollSoon(undefined, 100);
            triggerDashboardBroadcast();
            return jsonResponse({ ok: true, data: res });
          }

          // Cross-Agent / Inter-Provider Messaging (`cmux agent message` via hooks OR direct prompt fallback)
          if (action === "send_agent_message") {
            const {
              targetSurfaceId,
              targetWorkspaceId,
              replyToMessageId,
              from = "cmux Orbit (iPhone)",
              text,
              deliveryMode = "hook",
            } = body;
            const cleanBody = typeof text === "string" ? text.trim() : "";
            if (!cleanBody) {
              return jsonResponse({ ok: false, error: "text is required" }, 400);
            }
            if (cleanBody.length > 100_000) {
              return jsonResponse({ ok: false, error: "Message exceeds 100KB limit" }, 413);
            }
            if (!replyToMessageId && !targetSurfaceId && !targetWorkspaceId) {
              return jsonResponse({ ok: false, error: "targetSurfaceId, targetWorkspaceId, or replyToMessageId required" }, 400);
            }

            if (deliveryMode === "terminal" && targetSurfaceId && targetWorkspaceId) {
              const framed = `[From ${String(from).slice(0, 60)}]\n${cleanBody}`;
              await enqueueSurfaceAction(targetSurfaceId, async () => {
                await cmuxRpc("surface.focus", { surface_id: targetSurfaceId }).catch(() => null);
                const pasted = await cmuxRpc("terminal.paste", {
                  workspace_id: targetWorkspaceId,
                  surface_id: targetSurfaceId,
                  text: framed,
                }).catch(() => null);
                if (!pasted) {
                  await cmuxRpc("surface.send_text", {
                    workspace_id: targetWorkspaceId,
                    surface_id: targetSurfaceId,
                    text: framed,
                  });
                }
                await new Promise((r) => setTimeout(r, 85));
                await cmuxRpc("surface.send_key", {
                  workspace_id: targetWorkspaceId,
                  surface_id: targetSurfaceId,
                  key: "enter",
                });
              });
              triggerDashboardBroadcast();
              return jsonResponse({ ok: true, delivery: "terminal" });
            }

            // Documented cmux CLI delivery through agent hooks (`cmux agent message`)
            const cmuxBin = existsSync("/Applications/cmux.app/Contents/Resources/bin/cmux")
              ? "/Applications/cmux.app/Contents/Resources/bin/cmux"
              : "cmux";
            const args = [cmuxBin, "--socket", resolveCmuxSocketPath(), "agent", "message"];
            if (replyToMessageId) {
              args.push("--reply-to", String(replyToMessageId));
            } else {
              args.push(String(targetSurfaceId || targetWorkspaceId));
            }
            args.push("--from", String(from).slice(0, 80), "--json", "--", "-");

            const proc = Bun.spawn(args, {
              stdin: new TextEncoder().encode(cleanBody),
              stdout: "pipe",
              stderr: "pipe",
            });
            const [stdout, stderr, exitCode] = await Promise.all([
              new Response(proc.stdout).text(),
              new Response(proc.stderr).text(),
              proc.exited,
            ]);
            if (exitCode !== 0) {
              return jsonResponse(
                { ok: false, error: (stderr || stdout || "Agent message failed").trim() },
                400
              );
            }
            let parsed: any = null;
            try {
              parsed = JSON.parse(stdout);
            } catch {}
            triggerDashboardBroadcast();
            return jsonResponse({ ok: true, delivery: "hook", data: parsed });
          }

          if (action === "mark_agent_messages_read") {
            const { ids } = body;
            const params: Record<string, any> = {};
            if (Array.isArray(ids) && ids.length > 0) params.ids = ids.map(String);
            const res = await cmuxRpc("agent.message.mark_read", params);
            triggerDashboardBroadcast();
            return jsonResponse({ ok: true, data: res });
          }

          // Cross-Provider Handoff / Relay (send markdown between Claude, Codex, Antigravity, Grok, Pi)
          if (action === "relay_to_provider") {
            const {
              mode = "existing", // "existing" | "spawn"
              targetWorkspaceId,
              targetSurfaceId,
              provider,
              model,
              effort,
              cwd,
              title,
              fromLabel = "cmux Orbit",
              deliveryMode = "terminal", // "terminal" | "hook"
              content,
              instruction,
            } = body;

            const bodyText = typeof content === "string" ? content.trim() : "";
            const noteText = typeof instruction === "string" ? instruction.trim() : "";
            const combined = [
              noteText ? `${noteText}\n` : "",
              bodyText ? `> Relayed from ${String(fromLabel).slice(0, 80)}\n\n${bodyText}` : "",
            ]
              .filter(Boolean)
              .join("\n")
              .trim();

            if (!combined) {
              return jsonResponse({ ok: false, error: "content or instruction is required" }, 400);
            }
            if (combined.length > 150_000) {
              return jsonResponse({ ok: false, error: "Relay payload exceeds 150KB limit" }, 413);
            }

            if (mode === "spawn") {
              if (!targetWorkspaceId) {
                return jsonResponse({ ok: false, error: "targetWorkspaceId required for spawn relay" }, 400);
              }
              if (cwd) {
                const safe = isPathSafeAndAllowed(cwd);
                if (!safe.ok) return jsonResponse({ ok: false, error: `Invalid cwd: ${safe.error}` }, 400);
              }
              const launchCmd = buildProviderLaunchCommand(provider || "claude", model, effort);
              const created = await cmuxRpc<any>(
                "surface.create",
                {
                  workspace_id: targetWorkspaceId,
                  type: "terminal",
                  title: title || `${provider || "agent"} · relay`,
                },
                4000
              );
              const newSurfaceId = created?.surface_id || created?.surface?.id || created?.id;
              if (newSurfaceId) {
                await new Promise((r) => setTimeout(r, 350));
                const parts: string[] = [];
                if (cwd) parts.push(`cd ${escapeShellArg(cwd)}`);
                if (launchCmd) parts.push(launchCmd);
                if (parts.length > 0) {
                  await cmuxRpc("surface.send_text", {
                    workspace_id: targetWorkspaceId,
                    surface_id: newSurfaceId,
                    text: parts.join(" && "),
                  });
                  await new Promise((r) => setTimeout(r, 60));
                  await cmuxRpc("surface.send_key", {
                    workspace_id: targetWorkspaceId,
                    surface_id: newSurfaceId,
                    key: "enter",
                  });
                }
                setTimeout(async () => {
                  try {
                    const pasted = await cmuxRpc("terminal.paste", {
                      workspace_id: targetWorkspaceId,
                      surface_id: newSurfaceId,
                      text: combined,
                    }).catch(() => null);
                    if (!pasted) {
                      await cmuxRpc("surface.send_text", {
                        workspace_id: targetWorkspaceId,
                        surface_id: newSurfaceId,
                        text: combined,
                      });
                    }
                    await new Promise((r) => setTimeout(r, 100));
                    await cmuxRpc("surface.send_key", {
                      workspace_id: targetWorkspaceId,
                      surface_id: newSurfaceId,
                      key: "enter",
                    });
                  } catch {}
                }, 2600);
              }
              triggerDashboardBroadcast();
              return jsonResponse({ ok: true, mode: "spawn", workspaceId: targetWorkspaceId, surfaceId: newSurfaceId });
            }

            if (!targetWorkspaceId || !targetSurfaceId) {
              return jsonResponse({ ok: false, error: "targetWorkspaceId and targetSurfaceId required" }, 400);
            }

            if (deliveryMode === "hook") {
              const cmuxBin = existsSync("/Applications/cmux.app/Contents/Resources/bin/cmux")
                ? "/Applications/cmux.app/Contents/Resources/bin/cmux"
                : "cmux";
              const proc = Bun.spawn(
                [cmuxBin, "--socket", resolveCmuxSocketPath(), "agent", "message", String(targetSurfaceId), "--from", String(fromLabel).slice(0, 80), "--json", "--", "-"],
                { stdin: new TextEncoder().encode(combined), stdout: "pipe", stderr: "pipe" }
              );
              const [stdout, stderr, exitCode] = await Promise.all([
                new Response(proc.stdout).text(),
                new Response(proc.stderr).text(),
                proc.exited,
              ]);
              if (exitCode === 0) {
                triggerDashboardBroadcast();
                return jsonResponse({ ok: true, mode: "existing", delivery: "hook", workspaceId: targetWorkspaceId, surfaceId: targetSurfaceId });
              }
              // Fall through to direct terminal injection if target agent doesn't support hook inbox
              console.warn("[relay] hook delivery fell back to terminal:", (stderr || stdout).trim());
            }

            await enqueueSurfaceAction(targetSurfaceId, async () => {
              await cmuxRpc("surface.focus", { surface_id: targetSurfaceId }).catch(() => null);
              const pasted = await cmuxRpc("terminal.paste", {
                workspace_id: targetWorkspaceId,
                surface_id: targetSurfaceId,
                text: combined,
              }).catch(() => null);
              if (!pasted) {
                await cmuxRpc("surface.send_text", {
                  workspace_id: targetWorkspaceId,
                  surface_id: targetSurfaceId,
                  text: combined,
                });
              }
              await new Promise((r) => setTimeout(r, 90));
              await cmuxRpc("surface.send_key", {
                workspace_id: targetWorkspaceId,
                surface_id: targetSurfaceId,
                key: "enter",
              });
            });
            triggerDashboardBroadcast();
            return jsonResponse({ ok: true, mode: "existing", delivery: "terminal", workspaceId: targetWorkspaceId, surfaceId: targetSurfaceId });
          }

          if (action === "interrupt_surface") {
            const { workspaceId, surfaceId, sessionId, hard = false } = body;
            if (!workspaceId || !surfaceId) {
              return jsonResponse({ ok: false, error: "workspaceId and surfaceId required" }, 400);
            }
            if (sessionId && !hard) {
              await cmuxRpc("mobile.chat.interrupt", { session_id: String(sessionId) }, 1500).catch(() => null);
            }
            await enqueueSurfaceAction(surfaceId, async () => {
              await cmuxRpc("surface.focus", { surface_id: surfaceId }).catch(() => null);
              await cmuxRpc("surface.send_key", {
                workspace_id: workspaceId,
                surface_id: surfaceId,
                key: hard ? "ctrl+c" : "escape",
              });
            });
            boostSurface(surfaceId, 25_000);
            triggerDashboardBroadcast();
            return jsonResponse({ ok: true });
          }

          if (action === "workspace_action") {
            const { workspaceId, op, title, color, status, description } = body;
            if (!workspaceId || !op) {
              return jsonResponse({ ok: false, error: "workspaceId and op required" }, 400);
            }
            if (op === "set_status") {
              const allowedLanes = new Set(["todo", "working", "needs-attention", "review", "done", "auto"]);
              if (!allowedLanes.has(String(status))) {
                return jsonResponse({ ok: false, error: "Invalid status lane" }, 400);
              }
              const res = await cmuxRpc("workspace.status.set", {
                workspace_id: workspaceId,
                status: String(status),
              });
              triggerDashboardBroadcast();
              return jsonResponse({ ok: true, data: res });
            }
            if (op === "close") {
              const res = await cmuxRpc("workspace.close", { workspace_id: workspaceId });
              triggerDashboardBroadcast();
              return jsonResponse({ ok: true, data: res });
            }
            const allowedOps = new Set([
              "pin", "unpin", "rename", "clear-name", "mark-read", "mark-unread",
              "set-color", "clear-color", "set-description", "clear-description",
            ]);
            if (!allowedOps.has(String(op))) {
              return jsonResponse({ ok: false, error: `Unsupported workspace op: ${op}` }, 400);
            }
            const params: Record<string, any> = { workspace_id: workspaceId, action: String(op) };
            if (title) params.title = String(title).slice(0, 120);
            if (color) params.color = String(color).slice(0, 32);
            if (description) params.description = String(description).slice(0, 300);
            const res = await cmuxRpc("workspace.action", params);
            triggerDashboardBroadcast();
            return jsonResponse({ ok: true, data: res });
          }

          if (action === "surface_action") {
            const { workspaceId, surfaceId, op, title, filePath, direction } = body;
            if (!op) return jsonResponse({ ok: false, error: "op required" }, 400);
            if (op === "close" && surfaceId) {
              const res = await cmuxRpc("surface.close", {
                ...(workspaceId ? { workspace_id: workspaceId } : {}),
                surface_id: surfaceId,
              });
              triggerDashboardBroadcast();
              return jsonResponse({ ok: true, data: res });
            }
            if (op === "rename" && surfaceId && title) {
              const res = await cmuxRpc("tab.action", {
                ...(workspaceId ? { workspace_id: workspaceId } : {}),
                surface_id: surfaceId,
                action: "rename",
                title: String(title).slice(0, 120),
              });
              triggerDashboardBroadcast();
              return jsonResponse({ ok: true, data: res });
            }
            if (op === "hibernate" && surfaceId) {
              const res = await cmuxRpc("agent.hibernate", { surface_id: surfaceId });
              triggerDashboardBroadcast();
              return jsonResponse({ ok: true, data: res });
            }
            if (op === "wake" && surfaceId) {
              const res = await cmuxRpc("agent.wake", { surface_id: surfaceId });
              triggerDashboardBroadcast();
              return jsonResponse({ ok: true, data: res });
            }
            if (op === "open_markdown" && filePath) {
              const resolvedPath = resolveSafeFilePath(String(filePath));
              const safe = isPathSafeAndAllowed(resolvedPath);
              if (!safe.ok) return jsonResponse({ ok: false, error: safe.error || "Forbidden path" }, 403);
              const res = await cmuxRpc("markdown.open", {
                path: resolvedPath,
                ...(workspaceId ? { workspace_id: workspaceId } : {}),
                ...(surfaceId ? { surface_id: surfaceId } : {}),
                direction: direction || "right",
                focus: false,
              });
              triggerDashboardBroadcast();
              return jsonResponse({ ok: true, data: res });
            }
            if (op === "browser_reload" && surfaceId) {
              const res = await cmuxRpc("browser.reload", {
                ...(workspaceId ? { workspace_id: workspaceId } : {}),
                surface_id: surfaceId,
              });
              return jsonResponse({ ok: true, data: res });
            }
            return jsonResponse({ ok: false, error: `Unsupported surface op: ${op}` }, 400);
          }

          if (action === "todo_add") {
            const { workspaceId, text } = body;
            if (!text || typeof text !== "string" || !text.trim()) {
              return jsonResponse({ ok: false, error: "text required" }, 400);
            }
            const res = await cmuxRpc("workspace.todo.add", {
              ...(workspaceId ? { workspace_id: workspaceId } : {}),
              text: text.trim().slice(0, 300),
              origin: "user",
            });
            return jsonResponse({ ok: true, data: res });
          }

          if (action === "todo_set_state") {
            const { workspaceId, id, state: todoState } = body;
            if (!id || !todoState) return jsonResponse({ ok: false, error: "id and state required" }, 400);
            const res = await cmuxRpc("workspace.todo.set_state", {
              ...(workspaceId ? { workspace_id: workspaceId } : {}),
              id: String(id),
              state: String(todoState),
            });
            return jsonResponse({ ok: true, data: res });
          }

          if (action === "todo_remove") {
            const { workspaceId, id } = body;
            if (!id) return jsonResponse({ ok: false, error: "id required" }, 400);
            const res = await cmuxRpc("workspace.todo.remove", {
              ...(workspaceId ? { workspace_id: workspaceId } : {}),
              id: String(id),
            });
            return jsonResponse({ ok: true, data: res });
          }

          if (action === "notification_mark_read") {
            const { id, workspaceId, all } = body;
            const params: Record<string, any> = {};
            if (all) params.all = true;
            else if (id) params.id = String(id);
            else if (workspaceId) params.tab_id = String(workspaceId);
            else return jsonResponse({ ok: false, error: "id, workspaceId, or all required" }, 400);
            const res = await cmuxRpc("notification.mark_read", params);
            triggerDashboardBroadcast();
            return jsonResponse({ ok: true, data: res });
          }

          if (action === "notification_dismiss") {
            const { id } = body;
            if (!id) return jsonResponse({ ok: false, error: "id required" }, 400);
            const res = await cmuxRpc("notification.dismiss", { id: String(id) });
            triggerDashboardBroadcast();
            return jsonResponse({ ok: true, data: res });
          }

          if (action === "toggle_caffeine") {
            const enabled = Boolean(body.enabled);
            const res = await cmuxRpc("caffeine.set", { enabled });
            triggerDashboardBroadcast();
            return jsonResponse({ ok: true, data: res });
          }

          if (action === "vault_resume") {
            const { workspaceId, cwd, resumeCommand, agent, title } = body;
            if (!resumeCommand || typeof resumeCommand !== "string") {
              return jsonResponse({ ok: false, error: "resumeCommand required" }, 400);
            }
            const cleanCmd = resumeCommand.replace(/[\r\n\0]+/g, " ").trim();
            if (workspaceId) {
              const created = await cmuxRpc<any>("surface.create", {
                workspace_id: workspaceId,
                type: "terminal",
                title: title ? String(title).slice(0, 80) : `Resume ${agent || "session"}`,
              }, 4000);
              const newSurfId = created?.surface_id || created?.surface?.id || created?.id;
              if (newSurfId) {
                await new Promise((r) => setTimeout(r, 350));
                await cmuxRpc("surface.send_text", {
                  workspace_id: workspaceId,
                  surface_id: newSurfId,
                  text: cleanCmd,
                });
                await new Promise((r) => setTimeout(r, 60));
                await cmuxRpc("surface.send_key", {
                  workspace_id: workspaceId,
                  surface_id: newSurfId,
                  key: "enter",
                });
              }
              triggerDashboardBroadcast();
              return jsonResponse({ ok: true, workspaceId, surfaceId: newSurfId });
            }
            const created = await cmuxRpc<any>("workspace.create", {
              title: title ? String(title).slice(0, 80) : `Resume ${agent || "session"}`,
              ...(cwd && isPathSafeAndAllowed(cwd).ok ? { cwd } : {}),
              initial_command: cleanCmd,
            }, 4000);
            triggerDashboardBroadcast();
            return jsonResponse({ ok: true, data: created });
          }

          return jsonResponse({ ok: false, error: `Unknown action: ${action}` }, 400);
        } catch (err: any) {
          return jsonResponse({ ok: false, error: err?.message || "Action failed" }, 500);
        }
      }

      // Static PWA Asset Serving (strict path containment)
      const relPath = pathname === "/" ? "/index.html" : pathname;
      let decodedRel = relPath;
      try {
        decodedRel = decodeURIComponent(relPath);
      } catch {
        return withSecurityHeaders(new Response("Forbidden", { status: 403 }), undefined, isHttps);
      }
      if (decodedRel.includes("\0") || decodedRel.includes("..")) {
        return withSecurityHeaders(new Response("Forbidden", { status: 403 }), undefined, isHttps);
      }
      const normalizedRel = decodedRel.replace(/^\/+/, "");
      const filePath = resolve(PUBLIC_DIR, normalizedRel);
      if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + "/")) {
        return withSecurityHeaders(new Response("Forbidden", { status: 403 }), undefined, isHttps);
      }
      if (existsSync(filePath) && statSync(filePath).isFile()) {
        const ext = extname(filePath);
        const contentType = MIME_TYPES[ext] || "application/octet-stream";
        const isVendor = decodedRel.startsWith("/vendor/");
        const res = new Response(readFileSync(filePath), {
          headers: {
            "Content-Type": contentType,
            "Cache-Control": isVendor ? "public, max-age=86400" : "no-cache",
          },
        });
        if (auth.setCookie) {
          res.headers.set("Set-Cookie", auth.setCookie);
        }
        return withSecurityHeaders(res, undefined, isHttps);
      }

      // SPA Fallback
      const indexHtml = join(PUBLIC_DIR, "index.html");
      if (existsSync(indexHtml)) {
        const res = new Response(readFileSync(indexHtml), {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-cache",
          },
        });
        if (auth.setCookie) {
          res.headers.set("Set-Cookie", auth.setCookie);
        }
        return withSecurityHeaders(res, undefined, isHttps);
      }

      return withSecurityHeaders(new Response("Not Found", { status: 404 }), undefined, isHttps);
    },
    websocket: {
      async open(ws) {
        wsClients.add(ws);
        try {
          ws.send(
            JSON.stringify({
              type: "cmux_status",
              connected: isCmuxConnected(),
              socketPath: resolveCmuxSocketPath(),
            })
          );
          const snapshot = await buildDashboardSnapshot();
          ws.send(JSON.stringify({ type: "dashboard", data: snapshot }));
        } catch {
          // ignore
        }
      },
      async message(ws, message) {
        try {
          const msg = JSON.parse(String(message));
          if (msg.type === "ping") {
            ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
            return;
          }
          if (msg.type === "watch" && msg.surfaceId) {
            ws.data.watchedWorkspaceId = msg.workspaceId || "";
            ws.data.watchedSurfaceId = msg.surfaceId;
            ws.data.watchedLimit = Number(msg.limit) || 40;
            ws.data.lastSurfaceHash = "";
            const detail = await getSurfaceDetail(
              ws.data.watchedWorkspaceId || "",
              ws.data.watchedSurfaceId!,
              ws.data.watchedLimit
            );
            ws.data.lastSurfaceHash = detail.streamHash || computeSurfaceDetailHash(detail);
            if (detail.surface.state === "running" || detail.liveStream?.isStreaming) {
              lastAnyWatchedActive = true;
              scheduleNextPoll();
            }
            ws.send(JSON.stringify({ type: "surface_detail", data: detail }));
            kickSurfacePollSoon(undefined, 150);
          } else if (msg.type === "unwatch") {
            ws.data.watchedWorkspaceId = undefined;
            ws.data.watchedSurfaceId = undefined;
            ws.data.watchedLimit = undefined;
            ws.data.lastSurfaceHash = undefined;
          } else if (msg.type === "refresh") {
            const snapshot = await buildDashboardSnapshot(true);
            ws.send(JSON.stringify({ type: "dashboard", data: snapshot }));
            if (ws.data.watchedSurfaceId) {
              const detail = await getSurfaceDetail(
                ws.data.watchedWorkspaceId || "",
                ws.data.watchedSurfaceId,
                ws.data.watchedLimit || 40
              );
              ws.data.lastSurfaceHash = detail.streamHash || computeSurfaceDetailHash(detail);
              ws.send(JSON.stringify({ type: "surface_detail", data: detail }));
            }
          }
        } catch {
          // ignore
        }
      },
      close(ws) {
        wsClients.delete(ws);
      },
    },
  });

  return {
    server,
    stop() {
      isRunning = false;
      if (pollTimeout) clearTimeout(pollTimeout);
      if (quickKickTimer) clearTimeout(quickKickTimer);
      for (const watcher of transcriptWatchers.values()) {
        try {
          watcher.close();
        } catch {}
      }
      transcriptWatchers.clear();
      clearInterval(dashboardSyncInterval);
      edgeSync.stop();
      unhookCmuxListener();
      eventStream.stop();
      server.stop(true);
    },
  };
}

if (import.meta.main) {
  const port = Number(process.env.PORT || 4400);
  const { server } = startOrbitServer(port);
  console.log(`✦ cmux-orbit listening on http://${server.hostname}:${server.port}`);
}

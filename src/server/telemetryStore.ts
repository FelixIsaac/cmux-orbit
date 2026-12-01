import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { redactSecrets } from "./workspaceInspector";

export const ALLOWED_TELEMETRY_TYPES = new Set([
  "app_boot",
  "possible_crash",
  "js_error",
  "unhandled_rejection",
  "prompt_send",
  "prompt_lifecycle",
  "stream_render",
  "frame_stall",
  "long_task",
  "ws_lifecycle",
  "scroll_ux",
  "feature_use",
  "server_ws_push",
]);

const FORBIDDEN_KEYS = new Set([
  "text",
  "prompt",
  "content",
  "body",
  "token",
  "cookie",
  "secret",
  "password",
  "authorization",
  "message",
  "html",
]);

// Exception: js_error / unhandled_rejection use `message` for anonymized error message (never prompt content).
const ALLOWED_MESSAGE_EVENT_TYPES = new Set(["js_error", "unhandled_rejection", "possible_crash"]);

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_BATCH_SIZE = 60;
const MAX_DATA_KEYS = 16;
const MAX_STRING_LEN = 280;

export interface TelemetryRecord {
  ts: number;
  type: string;
  sessionId?: string;
  device?: string;
  viewport?: string;
  data: Record<string, string | number | boolean | null>;
}

export interface LatencyStats {
  count: number;
  p50: number;
  p95: number;
  max: number;
}

export interface TelemetrySummary {
  windowHours: number;
  generatedAt: number;
  totalEvents: number;
  uniqueSessions: number;
  devices: Record<string, number>;
  crashes: {
    count: number;
    recent: TelemetryRecord[];
  };
  errors: {
    count: number;
    top: Array<{ message: string; count: number; lastSeen: number }>;
    recent: TelemetryRecord[];
  };
  latencies: {
    sendToAckMs: LatencyStats;
    sendToFirstUpdateMs: LatencyStats;
    sendToDoneMs: LatencyStats;
    streamRenderMs: LatencyStats;
    frameStallMs: LatencyStats;
    payloadKB: LatencyStats;
  };
  ws: {
    connects: number;
    disconnects: number;
    reconnects: number;
    fallbackSyncs: number;
  };
  workflows: {
    promptsSent: number;
    promptsFailed: number;
    surfaceSwitches: number;
    modeSwitches: number;
    feedActions: number;
    loadEarlier: number;
    jumpToLatest: number;
    manualRefreshes: number;
  };
  slowRenders: TelemetryRecord[];
}

export function getTelemetryFilePath(): string {
  const override = (process.env.ORBIT_TELEMETRY_FILE || "").trim();
  if (override) return override;
  return join(homedir(), ".local/state/cmux-orbit/telemetry.jsonl");
}

function ensureTelemetryFileDir(filePath: string): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

function rotateIfNeeded(filePath: string): void {
  try {
    if (!existsSync(filePath)) return;
    const st = statSync(filePath);
    if (st.size <= MAX_FILE_BYTES) return;
    const raw = readFileSync(filePath, "utf8");
    const lines = raw.split("\n").filter(Boolean);
    const keep = lines.slice(Math.floor(lines.length / 2));
    writeFileSync(filePath, keep.length ? keep.join("\n") + "\n" : "", { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(filePath, 0o600);
    } catch {}
  } catch {
    // non-fatal
  }
}

function appendRecords(records: TelemetryRecord[]): void {
  if (records.length === 0) return;
  const filePath = getTelemetryFilePath();
  ensureTelemetryFileDir(filePath);
  rotateIfNeeded(filePath);
  const payload = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
  appendFileSync(filePath, payload, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {}
}

function sanitizeValue(val: unknown): string | number | boolean | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return Number.isFinite(val) ? Math.round(val * 100) / 100 : null;
  if (typeof val === "string") {
    return redactSecrets(val).slice(0, MAX_STRING_LEN);
  }
  return null;
}

function sanitizeDataObject(eventType: string, rawData: unknown): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  if (!rawData || typeof rawData !== "object" || Array.isArray(rawData)) return out;
  let count = 0;
  for (const [key, val] of Object.entries(rawData as Record<string, unknown>)) {
    if (count >= MAX_DATA_KEYS) break;
    const cleanKey = String(key).replace(/[^a-zA-Z0-9_.-]/g, "").slice(0, 48);
    if (!cleanKey) continue;
    const lowerKey = cleanKey.toLowerCase();
    if (FORBIDDEN_KEYS.has(lowerKey)) {
      if (!(lowerKey === "message" && ALLOWED_MESSAGE_EVENT_TYPES.has(eventType))) {
        continue;
      }
    }
    const cleanVal = sanitizeValue(val);
    if (cleanVal !== undefined) {
      out[cleanKey] = cleanVal;
      count++;
    }
  }
  return out;
}

function inferDeviceFromUa(ua?: string): string {
  const s = (ua || "").toLowerCase();
  if (!s) return "unknown";
  if (/iphone|ipad|ipod/.test(s)) return "ios-safari";
  if (/android|mobile/.test(s)) return "mobile-other";
  if (/safari/.test(s) && !/chrome|crios|edg/.test(s)) return "desktop-safari";
  if (/chrome|chromium/.test(s)) return "desktop-chrome";
  return "desktop-other";
}

export function ingestTelemetryBatch(
  body: unknown,
  meta?: { userAgent?: string }
): { accepted: number; dropped: number } {
  const obj = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const rawEvents = Array.isArray(obj.events) ? obj.events : obj.type ? [obj] : [];
  const defaultSessionId =
    typeof obj.sessionId === "string" ? obj.sessionId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) : undefined;
  const defaultDevice =
    typeof obj.device === "string" ? obj.device.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) : inferDeviceFromUa(meta?.userAgent);
  const defaultViewport =
    typeof obj.viewport === "string" ? obj.viewport.replace(/[^0-9x]/g, "").slice(0, 16) : undefined;

  const acceptedRecords: TelemetryRecord[] = [];
  let dropped = 0;
  const now = Date.now();

  for (const item of rawEvents.slice(0, MAX_BATCH_SIZE)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      dropped++;
      continue;
    }
    const ev = item as Record<string, unknown>;
    const type = typeof ev.type === "string" ? ev.type.trim() : "";
    if (!ALLOWED_TELEMETRY_TYPES.has(type)) {
      dropped++;
      continue;
    }
    const ts =
      typeof ev.ts === "number" && Number.isFinite(ev.ts) && ev.ts > 1_600_000_000_000 && ev.ts < now + 86_400_000
        ? Math.floor(ev.ts)
        : now;
    const sessionId =
      typeof ev.sessionId === "string"
        ? ev.sessionId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48)
        : defaultSessionId;
    const device =
      typeof ev.device === "string" ? ev.device.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) : defaultDevice;
    const viewport =
      typeof ev.viewport === "string" ? ev.viewport.replace(/[^0-9x]/g, "").slice(0, 16) : defaultViewport;

    acceptedRecords.push({
      ts,
      type,
      ...(sessionId ? { sessionId } : {}),
      ...(device ? { device } : {}),
      ...(viewport ? { viewport } : {}),
      data: sanitizeDataObject(type, ev.data),
    });
  }

  if (rawEvents.length > MAX_BATCH_SIZE) {
    dropped += rawEvents.length - MAX_BATCH_SIZE;
  }

  if (acceptedRecords.length > 0) {
    appendRecords(acceptedRecords);
  }
  return { accepted: acceptedRecords.length, dropped };
}

let lastServerPushRecordAt = 0;
export function recordServerWsPush(bytes: number, messageCount: number): void {
  const now = Date.now();
  if (bytes < 100_000 && now - lastServerPushRecordAt < 10_000) {
    return;
  }
  lastServerPushRecordAt = now;
  try {
    appendRecords([
      {
        ts: now,
        type: "server_ws_push",
        device: "server",
        data: {
          payloadKB: Math.round((bytes / 1024) * 10) / 10,
          messageCount: Math.max(0, Math.floor(messageCount)),
        },
      },
    ]);
  } catch {
    // non-fatal
  }
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 10) / 10;
}

function summarizeLatencies(values: number[]): LatencyStats {
  if (values.length === 0) return { count: 0, p50: 0, p95: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    max: Math.round(sorted[sorted.length - 1] * 10) / 10,
  };
}

export function getTelemetrySummary(hours = 24): TelemetrySummary {
  const windowHours = Math.min(720, Math.max(1, Math.floor(Number(hours) || 24)));
  const now = Date.now();
  const cutoff = now - windowHours * 3600 * 1000;
  const filePath = getTelemetryFilePath();

  const records: TelemetryRecord[] = [];
  if (existsSync(filePath)) {
    try {
      const raw = readFileSync(filePath, "utf8");
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as TelemetryRecord;
          if (parsed && typeof parsed.ts === "number" && parsed.ts >= cutoff && parsed.type) {
            records.push(parsed);
          }
        } catch {
          // ignore malformed line
        }
      }
    } catch {
      // ignore read failure
    }
  }

  const sessions = new Set<string>();
  const devices: Record<string, number> = {};
  const sessionDevices = new Map<string, string>();
  const crashes: TelemetryRecord[] = [];
  const errors: TelemetryRecord[] = [];
  const errorCounts = new Map<string, { message: string; count: number; lastSeen: number }>();

  const sendToAckMs: number[] = [];
  const sendToFirstUpdateMs: number[] = [];
  const sendToDoneMs: number[] = [];
  const streamRenderMs: number[] = [];
  const frameStallMs: number[] = [];
  const payloadKB: number[] = [];

  const ws = { connects: 0, disconnects: 0, reconnects: 0, fallbackSyncs: 0 };
  const workflows = {
    promptsSent: 0,
    promptsFailed: 0,
    surfaceSwitches: 0,
    modeSwitches: 0,
    feedActions: 0,
    loadEarlier: 0,
    jumpToLatest: 0,
    manualRefreshes: 0,
  };
  const slowRenders: TelemetryRecord[] = [];

  for (const r of records) {
    if (r.sessionId) {
      sessions.add(r.sessionId);
      if (r.device && !sessionDevices.has(r.sessionId)) {
        sessionDevices.set(r.sessionId, r.device);
      }
    }

    const d = r.data || {};
    switch (r.type) {
      case "possible_crash":
        crashes.push(r);
        break;
      case "js_error":
      case "unhandled_rejection": {
        errors.push(r);
        const msg = String(d.message || r.type).slice(0, 140);
        const prev = errorCounts.get(msg);
        if (prev) {
          prev.count += 1;
          if (r.ts > prev.lastSeen) prev.lastSeen = r.ts;
        } else {
          errorCounts.set(msg, { message: msg, count: 1, lastSeen: r.ts });
        }
        break;
      }
      case "prompt_send":
        workflows.promptsSent += 1;
        if (d.ok === false) workflows.promptsFailed += 1;
        if (typeof d.ackMs === "number" && d.ackMs >= 0) sendToAckMs.push(d.ackMs);
        break;
      case "prompt_lifecycle":
        if (d.stage === "first_update" && typeof d.elapsedMs === "number" && d.elapsedMs >= 0) {
          sendToFirstUpdateMs.push(d.elapsedMs);
        } else if (d.stage === "done" && typeof d.elapsedMs === "number" && d.elapsedMs >= 0) {
          sendToDoneMs.push(d.elapsedMs);
        }
        break;
      case "stream_render":
        if (typeof d.renderMs === "number" && d.renderMs >= 0) {
          streamRenderMs.push(d.renderMs);
          if (d.renderMs >= 40) slowRenders.push(r);
        }
        if (typeof d.payloadKB === "number" && d.payloadKB > 0) payloadKB.push(d.payloadKB);
        break;
      case "server_ws_push":
        if (typeof d.payloadKB === "number" && d.payloadKB > 0) payloadKB.push(d.payloadKB);
        break;
      case "frame_stall":
        if (typeof d.stallMs === "number" && d.stallMs > 0) frameStallMs.push(d.stallMs);
        break;
      case "ws_lifecycle":
        if (d.state === "open") ws.connects += 1;
        else if (d.state === "close") ws.disconnects += 1;
        else if (d.state === "reconnect") ws.reconnects += 1;
        else if (d.state === "fallback_sync") ws.fallbackSyncs += 1;
        break;
      case "scroll_ux":
        if (d.action === "jump_to_latest") workflows.jumpToLatest += 1;
        else if (d.action === "load_earlier") workflows.loadEarlier += 1;
        break;
      case "feature_use":
        if (d.feature === "select_surface") workflows.surfaceSwitches += 1;
        else if (d.feature === "switch_mode") workflows.modeSwitches += 1;
        else if (d.feature === "feed_action") workflows.feedActions += 1;
        else if (d.feature === "load_earlier") workflows.loadEarlier += 1;
        else if (d.feature === "manual_refresh") workflows.manualRefreshes += 1;
        break;
    }
  }

  for (const dev of sessionDevices.values()) {
    devices[dev] = (devices[dev] || 0) + 1;
  }

  const topErrors = Array.from(errorCounts.values())
    .sort((a, b) => b.count - a.count || b.lastSeen - a.lastSeen)
    .slice(0, 10);

  return {
    windowHours,
    generatedAt: now,
    totalEvents: records.length,
    uniqueSessions: sessions.size,
    devices,
    crashes: {
      count: crashes.length,
      recent: crashes.slice(-15).reverse(),
    },
    errors: {
      count: errors.length,
      top: topErrors,
      recent: errors.slice(-15).reverse(),
    },
    latencies: {
      sendToAckMs: summarizeLatencies(sendToAckMs),
      sendToFirstUpdateMs: summarizeLatencies(sendToFirstUpdateMs),
      sendToDoneMs: summarizeLatencies(sendToDoneMs),
      streamRenderMs: summarizeLatencies(streamRenderMs),
      frameStallMs: summarizeLatencies(frameStallMs),
      payloadKB: summarizeLatencies(payloadKB),
    },
    ws,
    workflows,
    slowRenders: slowRenders.slice(-10).reverse(),
  };
}

export function clearTelemetry(): void {
  const filePath = getTelemetryFilePath();
  if (existsSync(filePath)) {
    writeFileSync(filePath, "", { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(filePath, 0o600);
    } catch {}
  }
}

import {
  computeKeyId,
  decryptJson,
  encryptJson,
  getOrCreateLocalE2eeKey,
  type EncryptedEnvelope,
} from "../shared/e2ee";
import { loadCloudflareConfig } from "./cloudflareTunnel";
import type { OrbitDashboardSnapshot, OrbitSurfaceDetail } from "./stateAggregator";

export interface QueuedCommandPayload {
  id: string;
  action: string;
  payload: Record<string, any>;
  createdAt: number;
}

export interface EdgeSyncDeps {
  onQueuedCommand: (cmd: QueuedCommandPayload) => Promise<void>;
}

export interface EdgeSyncStatus {
  enabled: boolean;
  edgeUrl?: string;
  wsConnected: boolean;
  lastSnapshotSyncAt?: string;
  e2eeKeyId?: string;
  lastError?: string;
}

export interface EdgeSyncBridge {
  notifyDashboard: (snapshot: OrbitDashboardSnapshot) => void;
  notifySurfaceDetail: (detail: OrbitSurfaceDetail) => void;
  notifyNeedsInput: (info: { workspaceTitle: string; surfaceTitle: string }) => void;
  getStatus: () => EdgeSyncStatus;
  stop: () => void;
}

export function startEdgeSyncBridge(deps: EdgeSyncDeps): EdgeSyncBridge {
  const cfg = loadCloudflareConfig();
  const edgeUrl = cfg.edgeUrl?.replace(/\/+$/, "");
  const macSecret = cfg.edgeMacSecret;

  if (!edgeUrl || !macSecret) {
    return {
      notifyDashboard: () => {},
      notifySurfaceDetail: () => {},
      notifyNeedsInput: () => {},
      getStatus: () => ({ enabled: false, wsConnected: false }),
      stop: () => {},
    };
  }

  const masterKey = getOrCreateLocalE2eeKey();
  let keyId = "";
  computeKeyId(masterKey)
    .then((kid) => {
      keyId = kid;
    })
    .catch(() => {});

  let stopped = false;
  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectDelay = 1500;
  let wsConnected = false;
  let lastSnapshotSyncAt: string | undefined;
  let lastError: string | undefined;
  let lastSyncedHash = "";
  let syncInFlight = false;
  let queuedSnapshot: OrbitDashboardSnapshot | null = null;
  const alertedSurfaces = new Set<string>();

  const drainCommandQueue = async () => {
    if (stopped) return;
    try {
      const res = await fetch(`${edgeUrl}/api/mac/queue`, {
        headers: {
          Authorization: `Bearer ${macSecret}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return;
      const body = (await res.json()) as { ok?: boolean; items?: { id: string; envelope: EncryptedEnvelope }[] };
      const items = Array.isArray(body?.items) ? body.items : [];
      for (const item of items) {
        try {
          const decrypted = await decryptJson<QueuedCommandPayload>(
            item.envelope,
            masterKey,
            "command-queue"
          );
          await deps.onQueuedCommand({ ...decrypted, id: item.id });
        } catch (err: any) {
          lastError = `Failed to process queued command: ${err?.message || "decrypt error"}`;
        } finally {
          await fetch(`${edgeUrl}/api/mac/queue/${encodeURIComponent(item.id)}`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${macSecret}` },
            signal: AbortSignal.timeout(4000),
          }).catch(() => null);
        }
      }
    } catch {
      // ignore transient network errors
    }
  };

  const pushEncryptedSnapshot = async (snapshot: OrbitDashboardSnapshot) => {
    if (stopped) return;
    if (syncInFlight) {
      queuedSnapshot = snapshot;
      return;
    }
    syncInFlight = true;
    try {
      const envelope = await encryptJson(
        snapshot,
        masterKey,
        "snapshot",
        `dashboard:${Date.now()}`
      );
      const res = await fetch(`${edgeUrl}/api/mac/snapshot`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${macSecret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ slot: "dashboard", envelope }),
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) {
        lastError = `Edge snapshot sync HTTP ${res.status}`;
      } else {
        lastError = undefined;
        lastSnapshotSyncAt = new Date().toISOString();
      }

      if (ws && ws.readyState === WebSocket.OPEN) {
        const rtEnvelope = await encryptJson(
          { type: "dashboard", data: snapshot },
          masterKey,
          "realtime",
          `dashboard:${Date.now()}`
        );
        ws.send(JSON.stringify({ type: "e2ee_frame", envelope: rtEnvelope }));
      }
    } catch (err: any) {
      lastError = err?.message || "Edge snapshot sync error";
    } finally {
      syncInFlight = false;
      if (queuedSnapshot && !stopped) {
        const next = queuedSnapshot;
        queuedSnapshot = null;
        void pushEncryptedSnapshot(next);
      }
    }
  };

  const connectWs = () => {
    if (stopped) return;
    const wsUrl = `${edgeUrl.replace(/^http/i, "ws")}/ws/mac`;
    try {
      ws = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${macSecret}` },
      } as any);
    } catch (err: any) {
      lastError = err?.message || "Edge WebSocket init failed";
      scheduleReconnect();
      return;
    }

    ws.addEventListener("open", () => {
      wsConnected = true;
      reconnectDelay = 1500;
      lastError = undefined;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
          } catch {}
        }
      }, 25_000);
      void drainCommandQueue();
    });

    ws.addEventListener("message", async (evt) => {
      try {
        const msg = JSON.parse(String(evt.data));
        if (msg.type === "e2ee_command" && msg.envelope) {
          const decrypted = await decryptJson<QueuedCommandPayload>(
            msg.envelope,
            masterKey,
            "command-queue"
          );
          await deps.onQueuedCommand(decrypted);
        } else if (msg.type === "drain_queue") {
          await drainCommandQueue();
        }
      } catch (err: any) {
        lastError = err?.message || "Edge WS message error";
      }
    });

    ws.addEventListener("close", () => {
      wsConnected = false;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      try {
        ws?.close();
      } catch {}
    });
  };

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      reconnectDelay = Math.min(30_000, Math.round(reconnectDelay * 1.5));
      connectWs();
    }, reconnectDelay);
  };

  connectWs();

  return {
    notifyDashboard(snapshot) {
      if (stopped) return;
      const hash = snapshot.stateHash || "";
      if (hash && hash === lastSyncedHash) return;
      lastSyncedHash = hash;

      // Trigger minimal redacted alert when a surface newly enters needs_input
      const currentPending = new Set<string>();
      for (const item of snapshot.attentionItems || []) {
        if (item.state === "needs_input") {
          currentPending.add(item.surfaceId);
          if (!alertedSurfaces.has(item.surfaceId)) {
            alertedSurfaces.add(item.surfaceId);
            void this.notifyNeedsInput({
              workspaceTitle: item.workspaceTitle,
              surfaceTitle: item.surfaceTitle,
            });
          }
        }
      }
      for (const prevId of Array.from(alertedSurfaces)) {
        if (!currentPending.has(prevId)) alertedSurfaces.delete(prevId);
      }

      void pushEncryptedSnapshot(snapshot);
    },
    notifySurfaceDetail(detail) {
      if (stopped || !ws || ws.readyState !== WebSocket.OPEN) return;
      void (async () => {
        try {
          const rtEnvelope = await encryptJson(
            { type: "surface_detail", data: detail },
            masterKey,
            "realtime",
            `surface:${detail.surface.id}:${Date.now()}`
          );
          ws?.send(JSON.stringify({ type: "e2ee_frame", envelope: rtEnvelope }));
        } catch {}
      })();
    },
    notifyNeedsInput(info) {
      if (stopped) return;
      // Only send generic title + workspace name — never transcript or terminal secrets
      void fetch(`${edgeUrl}/api/mac/push`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${macSecret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          title: "cmux Orbit — Input Needed",
          body: `${info.workspaceTitle} · ${info.surfaceTitle}`,
        }),
        signal: AbortSignal.timeout(4000),
      }).catch(() => null);
    },
    getStatus() {
      return {
        enabled: true,
        edgeUrl,
        wsConnected,
        lastSnapshotSyncAt,
        e2eeKeyId: keyId || undefined,
        lastError,
      };
    },
    stop() {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      try {
        ws?.close();
      } catch {}
    },
  };
}

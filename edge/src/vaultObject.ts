import { DurableObject } from "cloudflare:workers";
import {
  generateOtpCode,
  generateSaltHex,
  hashOtpCode,
  timingSafeStringEqual,
} from "./auth";

export interface EdgeEnv {
  ORBIT_VAULT: DurableObjectNamespace<OrbitEdgeVault>;
  EMAIL?: {
    send: (msg: {
      to: string;
      from: { email: string; name?: string };
      subject: string;
      text: string;
      html?: string;
    }) => Promise<unknown>;
  };
  ALLOWED_EMAILS?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  EMAIL_FROM?: string;
  MAC_SYNC_SECRET?: string;
  SESSION_SIGNING_SECRET?: string;
  RESEND_API_KEY?: string;
}

type SnapshotRow = {
  slot: string;
  key_id: string;
  iv: string;
  aad: string;
  ct: string;
  updated_at: number;
};

type QueueRow = {
  id: string;
  key_id: string;
  iv: string;
  aad: string;
  ct: string;
  created_at: number;
};

type OtpRow = {
  email: string;
  code_hash: string;
  salt: string;
  attempts: number;
  expires_at: number;
};

type PushSubRow = {
  endpoint: string;
  p256dh: string;
  auth: string;
  created_at: number;
};

export class OrbitEdgeVault extends DurableObject<EdgeEnv> {
  constructor(ctx: DurableObjectState, env: EdgeEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS encrypted_snapshots (
          slot TEXT PRIMARY KEY,
          key_id TEXT NOT NULL,
          iv TEXT NOT NULL,
          aad TEXT NOT NULL,
          ct TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS encrypted_queue (
          id TEXT PRIMARY KEY,
          key_id TEXT NOT NULL,
          iv TEXT NOT NULL,
          aad TEXT NOT NULL,
          ct TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS otp_challenges (
          email TEXT PRIMARY KEY,
          code_hash TEXT NOT NULL,
          salt TEXT NOT NULL,
          attempts INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS push_subscriptions (
          endpoint TEXT PRIMARY KEY,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
      `);
    });
  }

  private getMacSockets(): WebSocket[] {
    return this.ctx.getWebSockets("mac");
  }

  private getClientSockets(): WebSocket[] {
    return this.ctx.getWebSockets("client");
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const upgradeHeader = request.headers.get("upgrade")?.toLowerCase();

    // Hibernatable WebSocket endpoint: /ws/mac or /ws/client
    if (upgradeHeader === "websocket") {
      const role = url.pathname === "/ws/mac" ? "mac" : "client";
      const pair = new WebSocketPair();
      const [clientWs, serverWs] = Object.values(pair);

      // If a new Mac socket connects, replace stale Mac sockets
      if (role === "mac") {
        for (const existing of this.getMacSockets()) {
          try {
            existing.close(1000, "Superseded by new Mac uplink");
          } catch {}
        }
      }

      this.ctx.acceptWebSocket(serverWs, [role]);

      if (role === "mac") {
        await this.ctx.storage.put("macLastSeenAt", Date.now());
        this.broadcastToClients(JSON.stringify({ type: "mac_presence", online: true }));
      } else {
        const macOnline = this.getMacSockets().length > 0;
        const lastSeenAt = (await this.ctx.storage.get<number>("macLastSeenAt")) || null;
        try {
          serverWs.send(JSON.stringify({ type: "mac_presence", online: macOnline, lastSeenAt }));
        } catch {}
      }

      return new Response(null, { status: 101, webSocket: clientWs });
    }

    // Internal DO REST endpoints (already authenticated by Worker entrypoint)
    if (url.pathname === "/mac/snapshot" && request.method === "PUT") {
      const body = (await request.json()) as {
        slot?: string;
        envelope?: { v: number; alg: string; kid: string; iv: string; aad: string; ct: string };
      };
      const slot = body.slot || "dashboard";
      const env = body.envelope;
      if (!env || env.v !== 1 || env.alg !== "A256GCM" || !env.kid || !env.iv || !env.aad || !env.ct) {
        return Response.json({ ok: false, error: "Invalid E2EE envelope" }, { status: 400 });
      }
      const now = Date.now();
      this.ctx.storage.sql.exec(
        `INSERT INTO encrypted_snapshots (slot, key_id, iv, aad, ct, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(slot) DO UPDATE SET
           key_id = excluded.key_id,
           iv = excluded.iv,
           aad = excluded.aad,
           ct = excluded.ct,
           updated_at = excluded.updated_at`,
        slot,
        env.kid,
        env.iv,
        env.aad,
        env.ct,
        now
      );
      await this.ctx.storage.put("macLastSeenAt", now);
      this.broadcastToClients(JSON.stringify({ type: "snapshot_updated", slot, updatedAt: now }));
      return Response.json({ ok: true, updatedAt: now });
    }

    if (url.pathname === "/client/snapshot" && request.method === "GET") {
      const slot = url.searchParams.get("slot") || "dashboard";
      const rows = this.ctx.storage.sql
        .exec<SnapshotRow>(
          "SELECT slot, key_id, iv, aad, ct, updated_at FROM encrypted_snapshots WHERE slot = ?",
          slot
        )
        .toArray();
      const macOnline = this.getMacSockets().length > 0;
      const lastSeenAt = (await this.ctx.storage.get<number>("macLastSeenAt")) || null;

      if (rows.length === 0) {
        return Response.json({ ok: true, macOnline, lastSeenAt, envelope: null });
      }
      const r = rows[0];
      return Response.json({
        ok: true,
        macOnline,
        lastSeenAt,
        updatedAt: r.updated_at,
        envelope: {
          v: 1,
          alg: "A256GCM",
          kid: r.key_id,
          iv: r.iv,
          aad: r.aad,
          ct: r.ct,
        },
      });
    }

    if (url.pathname === "/client/queue" && request.method === "POST") {
      const body = (await request.json()) as {
        envelope?: { v: number; alg: string; kid: string; iv: string; aad: string; ct: string };
      };
      const env = body.envelope;
      if (!env || env.v !== 1 || env.alg !== "A256GCM" || !env.kid || !env.iv || !env.aad || !env.ct) {
        return Response.json({ ok: false, error: "Invalid E2EE command envelope" }, { status: 400 });
      }
      const id = crypto.randomUUID();
      const now = Date.now();
      this.ctx.storage.sql.exec(
        "INSERT INTO encrypted_queue (id, key_id, iv, aad, ct, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        id,
        env.kid,
        env.iv,
        env.aad,
        env.ct,
        now
      );

      // Wake connected Mac uplink immediately if online
      const macSockets = this.getMacSockets();
      if (macSockets.length > 0) {
        for (const ms of macSockets) {
          try {
            ms.send(JSON.stringify({ type: "drain_queue" }));
          } catch {}
        }
      }
      return Response.json({ ok: true, id, queuedAt: now });
    }

    if (url.pathname === "/mac/queue" && request.method === "GET") {
      const rows = this.ctx.storage.sql
        .exec<QueueRow>(
          "SELECT id, key_id, iv, aad, ct, created_at FROM encrypted_queue ORDER BY created_at ASC LIMIT 50"
        )
        .toArray();
      return Response.json({
        ok: true,
        items: rows.map((r) => ({
          id: r.id,
          createdAt: r.created_at,
          envelope: {
            v: 1,
            alg: "A256GCM",
            kid: r.key_id,
            iv: r.iv,
            aad: r.aad,
            ct: r.ct,
          },
        })),
      });
    }

    if (url.pathname.startsWith("/mac/queue/") && request.method === "DELETE") {
      const id = decodeURIComponent(url.pathname.slice("/mac/queue/".length));
      this.ctx.storage.sql.exec("DELETE FROM encrypted_queue WHERE id = ?", id);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/auth/otp/issue" && request.method === "POST") {
      const { email } = (await request.json()) as { email?: string };
      const cleanEmail = (email || "").trim().toLowerCase();
      if (!cleanEmail) return Response.json({ ok: false, error: "Email required" }, { status: 400 });

      const existing = this.ctx.storage.sql
        .exec<OtpRow>("SELECT * FROM otp_challenges WHERE email = ?", cleanEmail)
        .toArray();
      const now = Date.now();
      if (existing.length > 0 && existing[0].expires_at - now > 4 * 60 * 1000) {
        return Response.json(
          { ok: false, error: "Please wait 60 seconds before requesting another code" },
          { status: 429 }
        );
      }

      const code = generateOtpCode();
      const salt = generateSaltHex();
      const codeHash = await hashOtpCode(code, salt);
      const expiresAt = now + 5 * 60 * 1000;

      this.ctx.storage.sql.exec(
        `INSERT INTO otp_challenges (email, code_hash, salt, attempts, expires_at)
         VALUES (?, ?, ?, 0, ?)
         ON CONFLICT(email) DO UPDATE SET
           code_hash = excluded.code_hash,
           salt = excluded.salt,
           attempts = 0,
           expires_at = excluded.expires_at`,
        cleanEmail,
        codeHash,
        salt,
        expiresAt
      );

      return Response.json({ ok: true, code, expiresAt });
    }

    if (url.pathname === "/auth/otp/verify" && request.method === "POST") {
      const { email, code } = (await request.json()) as { email?: string; code?: string };
      const cleanEmail = (email || "").trim().toLowerCase();
      const cleanCode = (code || "").trim();
      const rows = this.ctx.storage.sql
        .exec<OtpRow>("SELECT * FROM otp_challenges WHERE email = ?", cleanEmail)
        .toArray();
      if (rows.length === 0) {
        return Response.json({ ok: false, error: "No active code for this email" }, { status: 400 });
      }
      const row = rows[0];
      if (Date.now() > row.expires_at) {
        this.ctx.storage.sql.exec("DELETE FROM otp_challenges WHERE email = ?", cleanEmail);
        return Response.json({ ok: false, error: "Verification code expired" }, { status: 401 });
      }
      if (row.attempts >= 5) {
        this.ctx.storage.sql.exec("DELETE FROM otp_challenges WHERE email = ?", cleanEmail);
        return Response.json({ ok: false, error: "Too many failed attempts" }, { status: 429 });
      }

      const candidateHash = await hashOtpCode(cleanCode, row.salt);
      if (!timingSafeStringEqual(candidateHash, row.code_hash)) {
        this.ctx.storage.sql.exec(
          "UPDATE otp_challenges SET attempts = attempts + 1 WHERE email = ?",
          cleanEmail
        );
        return Response.json({ ok: false, error: "Invalid verification code" }, { status: 401 });
      }

      this.ctx.storage.sql.exec("DELETE FROM otp_challenges WHERE email = ?", cleanEmail);
      return Response.json({ ok: true, email: cleanEmail });
    }

    if (url.pathname === "/client/push/subscribe" && request.method === "POST") {
      const body = (await request.json()) as {
        endpoint?: string;
        keys?: { p256dh?: string; auth?: string };
      };
      if (!body.endpoint || !body.keys?.p256dh || !body.keys?.auth) {
        return Response.json({ ok: false, error: "Invalid Web Push subscription" }, { status: 400 });
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`,
        body.endpoint,
        body.keys.p256dh,
        body.keys.auth,
        Date.now()
      );
      return Response.json({ ok: true });
    }

    if (url.pathname === "/client/push/subscribe" && request.method === "DELETE") {
      const body = (await request.json()) as { endpoint?: string };
      if (body.endpoint) {
        this.ctx.storage.sql.exec("DELETE FROM push_subscriptions WHERE endpoint = ?", body.endpoint);
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === "/mac/push" && request.method === "POST") {
      const payload = (await request.json()) as { title?: string; body?: string };
      const subs = this.ctx.storage.sql
        .exec<PushSubRow>("SELECT endpoint, p256dh, auth, created_at FROM push_subscriptions")
        .toArray();
      this.broadcastToClients(
        JSON.stringify({
          type: "attention_alert",
          title: payload.title || "cmux Orbit — Input Needed",
          body: payload.body || "An agent surface requires confirmation.",
        })
      );
      return Response.json({ ok: true, subscriberCount: subs.length });
    }

    return Response.json({ ok: false, error: "Not found" }, { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    if (parsed.type === "ping") {
      try {
        ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      } catch {}
      return;
    }

    const tags = this.ctx.getTags(ws);
    const isMac = tags.includes("mac");

    if (isMac) {
      await this.ctx.storage.put("macLastSeenAt", Date.now());
      if (parsed.type === "e2ee_frame") {
        this.broadcastToClients(raw);
      }
    } else if (parsed.type === "e2ee_command") {
      for (const macWs of this.getMacSockets()) {
        try {
          macWs.send(raw);
        } catch {}
      }
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const tags = this.ctx.getTags(ws);
    if (tags.includes("mac") && this.getMacSockets().length <= 1) {
      this.broadcastToClients(JSON.stringify({ type: "mac_presence", online: false }));
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "WebSocket error");
    } catch {}
  }

  private broadcastToClients(payload: string): void {
    for (const clientWs of this.getClientSockets()) {
      try {
        clientWs.send(payload);
      } catch {}
    }
  }
}

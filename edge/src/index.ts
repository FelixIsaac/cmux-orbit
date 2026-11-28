import {
  extractEdgeAccessJwt,
  extractOrbitSessionCookie,
  parseAllowedEmails,
  signSessionToken,
  verifyCloudflareAccessAssertion,
  verifyMacBearer,
  verifySessionToken,
} from "./auth";
import { OrbitEdgeVault, type EdgeEnv } from "./vaultObject";

export { OrbitEdgeVault };

const EDGE_APP_JS = `
const KEY_STORAGE = "orbit_e2ee_key";
const dec = new TextDecoder();
const enc = new TextEncoder();

function fromB64Url(s) {
  const clean = String(s || "").trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4 === 0 ? "" : "=".repeat(4 - (clean.length % 4));
  const bin = atob(clean + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toB64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
}

function initKeyFromHash() {
  if (location.hash.includes("e2ee=")) {
    const p = new URLSearchParams(location.hash.slice(1));
    const k = p.get("e2ee");
    if (k && k.length >= 32) {
      localStorage.setItem(KEY_STORAGE, k);
      p.delete("e2ee");
      const rest = p.toString();
      history.replaceState({}, "", location.pathname + location.search + (rest ? "#" + rest : ""));
    }
  }
}

async function deriveKey(masterB64, purpose) {
  const base = await crypto.subtle.importKey("raw", fromB64Url(masterB64), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("cmux-orbit-e2ee-salt-v1"), info: enc.encode("cmux-orbit-v1-" + purpose) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

async function decryptEnvelope(env, purpose) {
  const master = localStorage.getItem(KEY_STORAGE) || "";
  if (!master) throw new Error("No E2EE key stored on this device. Open your pairing URL with #e2ee=... or paste your key below.");
  const aes = await deriveKey(master, purpose);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromB64Url(env.iv), additionalData: enc.encode(env.aad), tagLength: 128 },
    aes,
    fromB64Url(env.ct)
  );
  return JSON.parse(dec.decode(plain));
}

async function encryptEnvelope(data, purpose) {
  const master = localStorage.getItem(KEY_STORAGE) || "";
  if (!master) throw new Error("Missing E2EE key");
  const digest = await crypto.subtle.digest("SHA-256", fromB64Url(master));
  const kid = Array.from(new Uint8Array(digest).slice(0, 8)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const aad = purpose + ":" + Date.now();
  const aes = await deriveKey(master, purpose);
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(aad), tagLength: 128 },
    aes,
    enc.encode(JSON.stringify(data))
  );
  return { v: 1, alg: "A256GCM", kid, iv: toB64Url(iv), aad, ct: toB64Url(new Uint8Array(ct)) };
}

function esc(s) {
  return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function boot() {
  initKeyFromHash();
  const root = document.getElementById("root");
  const statusRes = await fetch("/api/auth/me", { credentials: "same-origin" });
  const auth = await statusRes.json();

  if (!auth.authenticated) {
    root.innerHTML = \`
      <div class="card">
        <h1>cmux Orbit Edge</h1>
        <p class="sub">Zero-Trust Email Verification + Zero-Knowledge AES-256-GCM Snapshot Vault</p>
        <form id="otp-req-form">
          <input id="otp-email" type="email" placeholder="you@example.com" required autocomplete="email" />
          <button type="submit">Send Login Code</button>
        </form>
        <form id="otp-ver-form" class="hidden" style="margin-top:12px;">
          <input id="otp-code" type="text" inputmode="numeric" pattern="[0-9]{6}" placeholder="6-digit code" required />
          <button type="submit">Verify & Sign In</button>
        </form>
        <p id="auth-msg" class="msg"></p>
      </div>
    \`;
    let pendingEmail = "";
    document.getElementById("otp-req-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      pendingEmail = document.getElementById("otp-email").value.trim();
      const r = await fetch("/api/auth/otp/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: pendingEmail }),
      });
      const j = await r.json();
      document.getElementById("auth-msg").textContent = j.ok ? "Check your inbox for the 6-digit code." : (j.error || "Request failed");
      if (j.ok) document.getElementById("otp-ver-form").classList.remove("hidden");
    });
    document.getElementById("otp-ver-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const code = document.getElementById("otp-code").value.trim();
      const r = await fetch("/api/auth/otp/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ email: pendingEmail, code }),
      });
      const j = await r.json();
      if (j.ok) location.reload();
      else document.getElementById("auth-msg").textContent = j.error || "Invalid code";
    });
    return;
  }

  const snapRes = await fetch("/api/client/snapshot?slot=dashboard", { credentials: "same-origin" });
  const snapJson = await snapRes.json();

  let html = \`<div class="card wide">
    <div class="row">
      <div>
        <h1>cmux Orbit Edge Vault</h1>
        <p class="sub">Signed in as <strong>\${esc(auth.email || "Zero-Trust User")}</strong> · Mac is <strong>\${snapJson.macOnline ? "Online" : "Offline / Sleeping"}</strong></p>
      </div>
      <button id="logout-btn" class="ghost">Sign Out</button>
    </div>\`;

  if (!localStorage.getItem(KEY_STORAGE)) {
    html += \`<div class="box"><p>Paste your E2EE master key (from <code>cmux-orbit pair</code>) to decrypt snapshots locally:</p>
      <div class="row"><input id="key-input" type="password" placeholder="Base64url E2EE key" /><button id="save-key">Unlock</button></div></div>\`;
  } else if (snapJson.envelope) {
    try {
      const dash = await decryptEnvelope(snapJson.envelope, "snapshot");
      const workspaces = dash.workspaces || [];
      html += \`<p class="sub">Decrypted locally (AES-256-GCM) · Snapshot: \${esc(dash.timestamp || "")} · \${workspaces.length} workspaces</p>
        <div class="list">\${workspaces.map((w) => \`
          <div class="ws">
            <div class="row"><strong>\${esc(w.title)}</strong><span class="badge">\${esc(w.state)}</span></div>
            <div class="meta">\${esc(w.cwd)} · \${(w.surfaces || []).length} surfaces</div>
            \${w.preview ? \`<div class="preview">\${esc(w.preview.slice(0, 180))}</div>\` : ""}
          </div>\`).join("")}
        </div>
        <form id="queue-form" class="box" style="margin-top:14px;">
          <label>Queue Encrypted Action for Next Mac Wake</label>
          <div class="row" style="margin-top:6px;">
            <select id="q-surface">\${workspaces.flatMap((w) => (w.surfaces || []).map((s) => \`<option value="\${esc(w.id)}::\${esc(s.id)}">\${esc(w.title)} — \${esc(s.title)}</option>\`)).join("")}</select>
          </div>
          <div class="row" style="margin-top:8px;">
            <input id="q-text" type="text" placeholder="Prompt to run when Mac wakes..." required />
            <button type="submit">Queue E2EE</button>
          </div>
          <p id="q-msg" class="msg"></p>
        </form>\`;
    } catch (err) {
      html += \`<div class="box"><p class="msg">Decryption failed: \${esc(err.message)}</p>
        <button id="clear-key" class="ghost">Reset Stored Key</button></div>\`;
    }
  } else {
    html += \`<div class="box"><p>No encrypted snapshot uploaded yet. Start <code>cmux-orbit</code> on your Mac with Edge Sync enabled.</p></div>\`;
  }

  html += \`</div>\`;
  root.innerHTML = html;

  document.getElementById("logout-btn")?.addEventListener("click", async () => {
    await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
    location.reload();
  });
  document.getElementById("save-key")?.addEventListener("click", () => {
    const val = document.getElementById("key-input").value.trim();
    if (val) { localStorage.setItem(KEY_STORAGE, val); location.reload(); }
  });
  document.getElementById("clear-key")?.addEventListener("click", () => {
    localStorage.removeItem(KEY_STORAGE);
    location.reload();
  });
  document.getElementById("queue-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const [workspaceId, surfaceId] = document.getElementById("q-surface").value.split("::");
    const text = document.getElementById("q-text").value;
    const envelope = await encryptEnvelope({ action: "send_prompt", payload: { workspaceId, surfaceId, text }, createdAt: Date.now() }, "command-queue");
    const res = await fetch("/api/client/queue", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ envelope }),
    });
    const j = await res.json();
    document.getElementById("q-msg").textContent = j.ok ? "Encrypted command queued for Mac wake." : (j.error || "Failed");
  });
}
boot();
`;

function withEdgeSecurityHeaders(res: Response): Response {
  res.headers.set("X-Content-Type-Options", "nosniff");
  res.headers.set("X-Frame-Options", "DENY");
  res.headers.set("Referrer-Policy", "no-referrer");
  res.headers.set("X-Robots-Tag", "noindex, nofollow");
  res.headers.set("Cache-Control", "no-store");
  res.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  res.headers.set(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' wss:; frame-ancestors 'none'; base-uri 'self'; form-action 'self';"
  );
  return res;
}

function renderEdgeIndexHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>cmux Orbit Edge</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, system-ui, sans-serif; background: #0f0f12; color: #ececef; min-height: 100dvh; display: flex; align-items: center; justify-content: center; padding: 20px; box-sizing: border-box; }
    .card { width: 100%; max-width: 400px; background: #18181d; border: 1px solid rgba(255,255,255,0.09); border-radius: 14px; padding: 24px; box-sizing: border-box; }
    .card.wide { max-width: 680px; }
    h1 { margin: 0 0 6px; font-size: 18px; }
    .sub { color: #a1a1aa; font-size: 13px; margin: 0 0 18px; line-height: 1.5; }
    input, select { width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid rgba(255,255,255,0.14); background: #0f0f12; color: #ececef; font-size: 14px; box-sizing: border-box; }
    button { padding: 10px 14px; border-radius: 8px; border: none; background: #ececef; color: #0f0f12; font-weight: 600; font-size: 13.5px; cursor: pointer; white-space: nowrap; }
    button.ghost { background: rgba(255,255,255,0.08); color: #ececef; }
    .row { display: flex; gap: 8px; align-items: center; justify-content: space-between; }
    .box { background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; padding: 14px; }
    .list { display: flex; flex-direction: column; gap: 8px; }
    .ws { background: #121216; border: 1px solid rgba(255,255,255,0.07); border-radius: 10px; padding: 12px; }
    .meta { color: #a1a1aa; font-size: 12px; margin-top: 4px; font-family: ui-monospace, monospace; }
    .preview { color: #d4d4d8; font-size: 12.5px; margin-top: 6px; }
    .badge { font-size: 11px; padding: 2px 7px; border-radius: 999px; background: rgba(255,255,255,0.09); text-transform: uppercase; }
    .msg { color: #f59e0b; font-size: 12.5px; margin: 10px 0 0; min-height: 18px; }
    .hidden { display: none; }
    form input { margin-bottom: 10px; }
    form button { width: 100%; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/app.js"></script>
</body>
</html>`;
}

async function authenticateClientRequest(
  req: Request,
  env: EdgeEnv
): Promise<{ ok: boolean; email?: string; error?: string }> {
  const allowed = parseAllowedEmails(env.ALLOWED_EMAILS);

  // 1. Check Cloudflare Access JWT if configured
  if (env.CF_ACCESS_TEAM_DOMAIN && env.CF_ACCESS_AUD) {
    const jwt = extractEdgeAccessJwt(req);
    if (jwt) {
      const res = await verifyCloudflareAccessAssertion(
        jwt,
        env.CF_ACCESS_TEAM_DOMAIN,
        env.CF_ACCESS_AUD,
        allowed
      );
      if (res.ok) return res;
    }
  }

  // 2. Check built-in HMAC-SHA256 Email OTP session cookie
  const cookieToken = extractOrbitSessionCookie(req);
  if (cookieToken && env.SESSION_SIGNING_SECRET) {
    return verifySessionToken(cookieToken, env.SESSION_SIGNING_SECRET, allowed);
  }

  return { ok: false, error: "Authentication required" };
}

async function dispatchOtpEmail(
  env: EdgeEnv,
  toEmail: string,
  code: string
): Promise<{ ok: boolean; error?: string }> {
  const subject = `Your cmux Orbit verification code: ${code}`;
  const text = `Your cmux Orbit login code is ${code}. It expires in 5 minutes.`;

  if (env.EMAIL) {
    const fromRaw = (env.EMAIL_FROM || "cmux Orbit <noreply@example.com>").trim();
    const match = fromRaw.match(/^(.*?)<([^>]+)>$/);
    const fromEmail = (match?.[2] || fromRaw).trim();
    const fromName = (match?.[1] || "cmux Orbit").trim();
    try {
      await env.EMAIL.send({
        to: toEmail,
        from: { email: fromEmail, name: fromName },
        subject,
        text,
        html: `<p>${text}</p>`,
      });
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err?.message || "Cloudflare Email Service send failed" };
    }
  }

  if (!env.RESEND_API_KEY) {
    return {
      ok: false,
      error: "No email provider configured (bind Cloudflare EMAIL or set RESEND_API_KEY / Cloudflare Access)",
    };
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: env.EMAIL_FROM || "cmux Orbit <noreply@example.com>",
      to: [toEmail],
      subject,
      text,
    }),
  });
  if (!res.ok) {
    return { ok: false, error: `Email delivery failed (${res.status})` };
  }
  return { ok: true };
}

export default {
  async fetch(request: Request, env: EdgeEnv): Promise<Response> {
    try {
      const url = new URL(request.url);
      const stub = env.ORBIT_VAULT.getByName("primary");

      if (url.pathname === "/" && request.method === "GET") {
        return withEdgeSecurityHeaders(
          new Response(renderEdgeIndexHtml(), {
            headers: { "Content-Type": "text/html; charset=utf-8" },
          })
        );
      }

      if (url.pathname === "/app.js" && request.method === "GET") {
        return withEdgeSecurityHeaders(
          new Response(EDGE_APP_JS, {
            headers: { "Content-Type": "application/javascript; charset=utf-8" },
          })
        );
      }

      if (url.pathname === "/api/health" && request.method === "GET") {
        return withEdgeSecurityHeaders(
          Response.json({ ok: true, service: "cmux-orbit-edge", e2ee: true })
        );
      }

      // Mac uplink endpoints (strictly authenticated by MAC_SYNC_SECRET)
      if (url.pathname.startsWith("/api/mac/") || url.pathname === "/ws/mac") {
        if (!verifyMacBearer(request, env.MAC_SYNC_SECRET)) {
          return withEdgeSecurityHeaders(
            Response.json({ ok: false, error: "Forbidden: invalid Mac sync secret" }, { status: 403 })
          );
        }
        const internalPath =
          url.pathname === "/ws/mac" ? "/ws/mac" : url.pathname.replace(/^\/api/, "");
        const fwdReq = new Request(`https://orbit.internal${internalPath}${url.search}`, request);
        const resp = await stub.fetch(fwdReq);
        return resp.status === 101 ? resp : withEdgeSecurityHeaders(resp);
      }

      // Email OTP login endpoints
      if (url.pathname === "/api/auth/me" && request.method === "GET") {
        const auth = await authenticateClientRequest(request, env);
        return withEdgeSecurityHeaders(
          Response.json({ authenticated: auth.ok, email: auth.email || null })
        );
      }

      if (url.pathname === "/api/auth/logout" && request.method === "POST") {
        return withEdgeSecurityHeaders(
          Response.json(
            { ok: true },
            {
              headers: {
                "Set-Cookie":
                  "orbit_edge_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
              },
            }
          )
        );
      }

      if (url.pathname === "/api/auth/otp/request" && request.method === "POST") {
        const allowed = parseAllowedEmails(env.ALLOWED_EMAILS);
        if (allowed.size === 0) {
          return withEdgeSecurityHeaders(
            Response.json(
              { ok: false, error: "ALLOWED_EMAILS must be configured on the Worker" },
              { status: 500 }
            )
          );
        }
        const body = (await request.json().catch(() => ({}))) as { email?: string };
        const email = (body.email || "").trim().toLowerCase();
        if (!email || !allowed.has(email)) {
          // Do not reveal allowlist membership
          return withEdgeSecurityHeaders(
            Response.json({ ok: true, message: "If permitted, a code has been sent." })
          );
        }

        const issueRes = await stub.fetch("https://orbit.internal/auth/otp/issue", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email }),
        });
        const issueData = (await issueRes.json()) as {
          ok: boolean;
          code?: string;
          error?: string;
        };
        if (!issueRes.ok || !issueData.ok || !issueData.code) {
          return withEdgeSecurityHeaders(
            Response.json({ ok: false, error: issueData.error || "Unable to issue code" }, { status: issueRes.status })
          );
        }

        const mail = await dispatchOtpEmail(env, email, issueData.code);
        if (!mail.ok) {
          return withEdgeSecurityHeaders(
            Response.json({ ok: false, error: mail.error }, { status: 502 })
          );
        }
        return withEdgeSecurityHeaders(Response.json({ ok: true }));
      }

      if (url.pathname === "/api/auth/otp/verify" && request.method === "POST") {
        if (!env.SESSION_SIGNING_SECRET) {
          return withEdgeSecurityHeaders(
            Response.json(
              { ok: false, error: "SESSION_SIGNING_SECRET is not configured" },
              { status: 500 }
            )
          );
        }
        const body = (await request.json().catch(() => ({}))) as {
          email?: string;
          code?: string;
        };
        const verifyRes = await stub.fetch("https://orbit.internal/auth/otp/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: body.email, code: body.code }),
        });
        const verifyData = (await verifyRes.json()) as {
          ok: boolean;
          email?: string;
          error?: string;
        };
        if (!verifyRes.ok || !verifyData.ok || !verifyData.email) {
          return withEdgeSecurityHeaders(
            Response.json(
              { ok: false, error: verifyData.error || "Invalid code" },
              { status: verifyRes.status }
            )
          );
        }

        const sessionToken = await signSessionToken(
          verifyData.email,
          env.SESSION_SIGNING_SECRET
        );
        return withEdgeSecurityHeaders(
          Response.json(
            { ok: true, email: verifyData.email },
            {
              headers: {
                "Set-Cookie": `orbit_edge_session=${sessionToken}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=1209600`,
              },
            }
          )
        );
      }

      // Client endpoints (Cloudflare Access JWT OR Email OTP session required)
      if (url.pathname.startsWith("/api/client/") || url.pathname === "/ws/client") {
        const auth = await authenticateClientRequest(request, env);
        if (!auth.ok) {
          return withEdgeSecurityHeaders(
            Response.json({ ok: false, error: auth.error || "Unauthorized" }, { status: 401 })
          );
        }
        const internalPath =
          url.pathname === "/ws/client" ? "/ws/client" : url.pathname.replace(/^\/api/, "");
        const fwdReq = new Request(`https://orbit.internal${internalPath}${url.search}`, request);
        const resp = await stub.fetch(fwdReq);
        return resp.status === 101 ? resp : withEdgeSecurityHeaders(resp);
      }

      return withEdgeSecurityHeaders(
        Response.json({ ok: false, error: "Not found" }, { status: 404 })
      );
    } catch (err: any) {
      return withEdgeSecurityHeaders(
        Response.json({ ok: false, error: err?.message || "Internal error" }, { status: 500 })
      );
    }
  },
};

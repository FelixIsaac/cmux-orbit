// Pure Web Crypto authentication helpers for the Cloudflare Edge Worker.
// Keeps zero `cloudflare:*` imports so it can be unit-tested directly under `bun test`.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface EdgeJwkKey extends JsonWebKey {
  kid?: string;
  alg?: string;
  kty: string;
}

export interface EdgeJwksResponse {
  keys: EdgeJwkKey[];
}

export interface EdgeAccessAuthResult {
  ok: boolean;
  email?: string;
  error?: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str: string): Uint8Array {
  const clean = str.trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4 === 0 ? "" : "=".repeat(4 - (clean.length % 4));
  const binary = atob(clean + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  if (bufA.byteLength !== bufB.byteLength || bufA.byteLength === 0) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < bufA.byteLength; i++) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
}

export function parseAllowedEmails(raw?: string | null): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

export function generateOtpCode(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  const code = buf[0] % 1_000_000;
  return String(code).padStart(6, "0");
}

export function generateSaltHex(bytesLen = 16): string {
  const buf = new Uint8Array(bytesLen);
  crypto.getRandomValues(buf);
  return Array.from(buf)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function hashOtpCode(code: string, salt: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    toArrayBuffer(encoder.encode(`${salt}:${code.trim()}`))
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function signSessionToken(
  email: string,
  secret: string,
  ttlSeconds = 60 * 60 * 24 * 14
): Promise<string> {
  if (!secret || secret.length < 16) {
    throw new Error("SESSION_SIGNING_SECRET must be at least 16 characters");
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    email: email.trim().toLowerCase(),
    iat: nowSec,
    exp: nowSec + ttlSeconds,
  };
  const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(encoder.encode(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    toArrayBuffer(encoder.encode(payloadB64))
  );
  return `${payloadB64}.${toBase64Url(new Uint8Array(sigBuf))}`;
}

export async function verifySessionToken(
  token: string,
  secret: string,
  allowedEmails?: Set<string>
): Promise<EdgeAccessAuthResult> {
  try {
    if (!token || !secret) return { ok: false, error: "Missing session token" };
    const dot = token.indexOf(".");
    if (dot === -1) return { ok: false, error: "Malformed session token" };
    const payloadB64 = token.slice(0, dot);
    const sigB64 = token.slice(dot + 1);

    const key = await crypto.subtle.importKey(
      "raw",
      toArrayBuffer(encoder.encode(secret)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    const sigBytes = fromBase64Url(sigB64);
    const validSig = await crypto.subtle.verify(
      "HMAC",
      key,
      toArrayBuffer(sigBytes),
      toArrayBuffer(encoder.encode(payloadB64))
    );
    if (!validSig) {
      return { ok: false, error: "Invalid session signature" };
    }

    const payload = JSON.parse(decoder.decode(fromBase64Url(payloadB64))) as {
      email?: string;
      exp?: number;
    };
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp < nowSec) {
      return { ok: false, error: "Session expired" };
    }
    const email = (payload.email || "").trim().toLowerCase();
    if (!email) return { ok: false, error: "Missing session email" };
    if (allowedEmails && allowedEmails.size > 0 && !allowedEmails.has(email)) {
      return { ok: false, error: "Email not permitted" };
    }
    return { ok: true, email };
  } catch {
    return { ok: false, error: "Invalid session token" };
  }
}

export function verifyMacBearer(req: Request, expectedSecret?: string): boolean {
  if (!expectedSecret || expectedSecret.length < 16) return false;
  const auth = req.headers.get("authorization") || "";
  if (!auth.startsWith("Bearer ")) return false;
  const candidate = auth.slice(7).trim();
  return timingSafeStringEqual(candidate, expectedSecret);
}

export function extractEdgeAccessJwt(req: Request): string | null {
  const hdr = req.headers.get("cf-access-jwt-assertion")?.trim();
  if (hdr) return hdr;
  const cookie = req.headers.get("cookie") || "";
  const m = cookie.match(/(?:^|;\s*)CF_Authorization=([^;\s]+)/);
  if (!m?.[1]) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

export function extractOrbitSessionCookie(req: Request): string | null {
  const cookie = req.headers.get("cookie") || "";
  const m = cookie.match(/(?:^|;\s*)orbit_edge_session=([^;\s]+)/);
  return m?.[1] || null;
}

export async function verifyCloudflareAccessAssertion(
  token: string,
  teamDomain: string,
  aud: string,
  allowedEmails: Set<string>,
  fetchJwks?: (url: string) => Promise<EdgeJwksResponse>
): Promise<EdgeAccessAuthResult> {
  try {
    const parts = token.trim().split(".");
    if (parts.length !== 3) return { ok: false, error: "Malformed Access JWT" };
    const [headerB64, payloadB64, sigB64] = parts;
    const header = JSON.parse(decoder.decode(fromBase64Url(headerB64))) as {
      alg?: string;
      kid?: string;
    };
    if (header.alg !== "RS256") {
      return { ok: false, error: "Unsupported JWT algorithm" };
    }
    const payload = JSON.parse(decoder.decode(fromBase64Url(payloadB64))) as {
      iss?: string;
      aud?: string | string[];
      exp?: number;
      nbf?: number;
      email?: string;
    };

    const normTeam = teamDomain
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/+$/, "");
    const fullDomain = normTeam.includes(".") ? normTeam : `${normTeam}.cloudflareaccess.com`;
    const expectedIss = `https://${fullDomain}`;
    if ((payload.iss || "").replace(/\/+$/, "").toLowerCase() !== expectedIss) {
      return { ok: false, error: "JWT issuer mismatch" };
    }

    const auds = Array.isArray(payload.aud)
      ? payload.aud
      : typeof payload.aud === "string"
      ? [payload.aud]
      : [];
    if (!auds.includes(aud)) {
      return { ok: false, error: "JWT audience mismatch" };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp + 60 < nowSec) {
      return { ok: false, error: "JWT expired" };
    }
    if (typeof payload.nbf === "number" && payload.nbf - 60 > nowSec) {
      return { ok: false, error: "JWT not yet valid" };
    }

    const certsUrl = `${expectedIss}/cdn-cgi/access/certs`;
    const jwks: EdgeJwksResponse = fetchJwks
      ? await fetchJwks(certsUrl)
      : await fetch(certsUrl, { headers: { Accept: "application/json" } }).then((r) => r.json());

    const keys = (jwks?.keys || []).filter(
      (k) => k.kty === "RSA" && (!header.kid || !k.kid || k.kid === header.kid)
    );
    if (keys.length === 0) return { ok: false, error: "No matching JWKS key" };

    const signingInput = encoder.encode(`${headerB64}.${payloadB64}`);
    const sig = fromBase64Url(sigB64);

    let verified = false;
    for (const jwk of keys) {
      try {
        const key = await crypto.subtle.importKey(
          "jwk",
          jwk,
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"]
        );
        if (
          await crypto.subtle.verify(
            "RSASSA-PKCS1-v1_5",
            key,
            toArrayBuffer(sig),
            toArrayBuffer(signingInput)
          )
        ) {
          verified = true;
          break;
        }
      } catch {}
    }
    if (!verified) return { ok: false, error: "Invalid JWT signature" };

    const email = (payload.email || "").trim().toLowerCase();
    if (allowedEmails.size > 0 && (!email || !allowedEmails.has(email))) {
      return { ok: false, error: "Email not permitted" };
    }
    return { ok: true, email: email || undefined };
  } catch (err: any) {
    return { ok: false, error: err?.message || "Access JWT verification failed" };
  }
}

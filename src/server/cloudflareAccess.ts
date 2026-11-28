import { loadCloudflareConfig, normalizeHostname } from "./cloudflareTunnel";

export interface CloudflareAccessConfig {
  teamDomain: string;
  aud: string;
  allowedEmails: Set<string>;
  allowServiceTokens?: boolean;
  clockSkewSeconds?: number;
}

export interface JwkKey extends JsonWebKey {
  kid?: string;
  alg?: string;
}

export interface JwksResponse {
  keys: JwkKey[];
}

export interface AccessJwtResult {
  ok: boolean;
  email?: string;
  sub?: string;
  isServiceToken?: boolean;
  error?: string;
}

const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const jwksCache = new Map<string, { fetchedAt: number; keys: JwkKey[] }>();

function decodeBase64UrlToBytes(input: string): Uint8Array {
  const clean = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4 === 0 ? "" : "=".repeat(4 - (clean.length % 4));
  const binary = atob(clean + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeBase64UrlJson<T = Record<string, any>>(input: string): T {
  const bytes = decodeBase64UrlToBytes(input);
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function normalizeAccessTeamDomain(raw: string): string {
  let d = normalizeHostname(raw);
  if (d && !d.includes(".")) {
    d = `${d}.cloudflareaccess.com`;
  }
  return d;
}

export function loadCloudflareAccessConfig(): CloudflareAccessConfig | null {
  const cfg = loadCloudflareConfig();
  const teamDomain = normalizeAccessTeamDomain(cfg.accessTeamDomain || "");
  const aud = (cfg.accessAud || "").trim();
  if (!teamDomain || !aud) return null;

  return {
    teamDomain,
    aud,
    allowedEmails: new Set((cfg.allowedEmails || []).map((e) => e.trim().toLowerCase()).filter(Boolean)),
    allowServiceTokens: process.env.ORBIT_CF_ALLOW_SERVICE_TOKENS === "1",
    clockSkewSeconds: 60,
  };
}

export function extractCloudflareAccessJwt(req: Request): string | null {
  const headerJwt = req.headers.get("cf-access-jwt-assertion")?.trim();
  if (headerJwt) return headerJwt;

  const cookieHeader = req.headers.get("cookie") || "";
  const match = cookieHeader.match(/(?:^|;\s*)CF_Authorization=([^;\s]+)/);
  if (match && match[1]) {
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return match[1];
    }
  }
  return null;
}

async function defaultFetchJwks(url: string): Promise<JwksResponse> {
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch Cloudflare Access JWKS (${res.status})`);
  }
  return (await res.json()) as JwksResponse;
}

async function getJwksKeys(
  teamDomain: string,
  kid: string | undefined,
  fetcher: (url: string) => Promise<JwksResponse>
): Promise<JwkKey[]> {
  const jwksUrl = `https://${teamDomain}/cdn-cgi/access/certs`;
  const cached = jwksCache.get(jwksUrl);
  const now = Date.now();
  const cacheFresh = cached && now - cached.fetchedAt < JWKS_CACHE_TTL_MS;

  if (cacheFresh) {
    if (!kid || cached.keys.some((k) => k.kid === kid)) {
      return cached.keys;
    }
  }

  // Fetch fresh JWKS (handles cold start and Cloudflare 7-day key rotation)
  const fresh = await fetcher(jwksUrl);
  const keys = Array.isArray(fresh?.keys) ? fresh.keys : [];
  jwksCache.set(jwksUrl, { fetchedAt: now, keys });
  return keys;
}

export function clearJwksCacheForTests(): void {
  jwksCache.clear();
}

export async function verifyCloudflareAccessJwt(
  token: string,
  config: CloudflareAccessConfig,
  fetchJwks: (url: string) => Promise<JwksResponse> = defaultFetchJwks
): Promise<AccessJwtResult> {
  try {
    const parts = token.trim().split(".");
    if (parts.length !== 3) {
      return { ok: false, error: "Malformed Cloudflare Access JWT" };
    }
    const [headerB64, payloadB64, sigB64] = parts;
    const header = decodeBase64UrlJson<{ alg?: string; kid?: string; typ?: string }>(headerB64);

    // Strictly pin RS256 to prevent alg:none or HS256 confusion attacks
    if (header.alg !== "RS256") {
      return { ok: false, error: `Rejected unsupported JWT alg: ${String(header.alg || "none")}` };
    }

    const payload = decodeBase64UrlJson<{
      iss?: string;
      aud?: string | string[];
      exp?: number;
      nbf?: number;
      iat?: number;
      sub?: string;
      email?: string;
      common_name?: string;
      type?: string;
    }>(payloadB64);

    const teamDomain = normalizeAccessTeamDomain(config.teamDomain);
    const expectedIssuer = `https://${teamDomain}`;
    const actualIssuer = (payload.iss || "").replace(/\/+$/, "").toLowerCase();
    if (actualIssuer !== expectedIssuer.toLowerCase()) {
      return { ok: false, error: "JWT issuer mismatch" };
    }

    const audiences = Array.isArray(payload.aud)
      ? payload.aud
      : typeof payload.aud === "string"
      ? [payload.aud]
      : [];
    if (!audiences.includes(config.aud)) {
      return { ok: false, error: "JWT audience mismatch" };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const skew = config.clockSkewSeconds ?? 60;
    if (typeof payload.exp !== "number" || payload.exp + skew < nowSec) {
      return { ok: false, error: "JWT expired" };
    }
    if (typeof payload.nbf === "number" && payload.nbf - skew > nowSec) {
      return { ok: false, error: "JWT not yet valid" };
    }

    const keys = await getJwksKeys(teamDomain, header.kid, fetchJwks);
    const matchingKeys = keys.filter((k) => {
      if (k.kty !== "RSA") return false;
      if (header.kid && k.kid && k.kid !== header.kid) return false;
      return true;
    });

    if (matchingKeys.length === 0) {
      return { ok: false, error: "No matching JWKS signing key found" };
    }

    const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const signature = decodeBase64UrlToBytes(sigB64);

    let verified = false;
    for (const jwk of matchingKeys) {
      try {
        const cryptoKey = await crypto.subtle.importKey(
          "jwk",
          jwk,
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"]
        );
        const ok = await crypto.subtle.verify(
          "RSASSA-PKCS1-v1_5",
          cryptoKey,
          toArrayBuffer(signature),
          toArrayBuffer(signingInput)
        );
        if (ok) {
          verified = true;
          break;
        }
      } catch {
        // try next key if rotation overlap
      }
    }

    if (!verified) {
      return { ok: false, error: "Invalid Cloudflare Access JWT signature" };
    }

    const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : undefined;
    const isServiceToken = Boolean(!email && (payload.common_name || payload.type === "app"));

    if (config.allowedEmails.size > 0) {
      if (email) {
        if (!config.allowedEmails.has(email)) {
          return {
            ok: false,
            error: `Cloudflare Access email '${email}' is not on the allowlist`,
          };
        }
      } else if (!(isServiceToken && config.allowServiceTokens)) {
        return {
          ok: false,
          error: "Cloudflare Access token missing verified email claim",
        };
      }
    }

    return {
      ok: true,
      email,
      sub: payload.sub,
      isServiceToken,
    };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message || "Failed to verify Cloudflare Access JWT",
    };
  }
}

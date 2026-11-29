import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isCmuxConnected, onCmuxConnectionChange } from "../src/server/cmuxSocket";
import {
  clearJwksCacheForTests,
  verifyCloudflareAccessJwt,
  type CloudflareAccessConfig,
  type JwkKey,
} from "../src/server/cloudflareAccess";
import {
  consumePairingCode,
  getOrCreateOrbitAuthToken,
  hasReverseProxyHeaders,
  isCsrfSafe,
  isTrustedClientIp,
  isValidHostHeader,
  mintPairingCode,
  startOrbitServer,
  verifyRequestAuth,
  verifyRequestAuthAsync,
} from "../src/server/index";
import {
  escapeShellArg,
  isPathSafeAndAllowed,
  redactSecrets,
} from "../src/server/workspaceInspector";

function toB64Url(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function signRs256Jwt(
  privateKey: CryptoKey,
  header: Record<string, any>,
  payload: Record<string, any>
): Promise<string> {
  const h = toB64Url(JSON.stringify(header));
  const p = toB64Url(JSON.stringify(payload));
  const data = new TextEncoder().encode(`${h}.${p}`);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, data);
  return `${h}.${p}.${toB64Url(new Uint8Array(sig))}`;
}

describe("Security & Privacy Hardening", () => {
  test("isValidHostHeader prevents DNS rebinding and gates optional modes", () => {
    expect(isValidHostHeader("localhost")).toBe(true);
    expect(isValidHostHeader("localhost:4400")).toBe(true);
    expect(isValidHostHeader("127.0.0.1")).toBe(true);
    expect(isValidHostHeader("127.0.0.1:4400")).toBe(true);
    expect(isValidHostHeader("[::1]:4400")).toBe(true);

    const prevPubHost = process.env.ORBIT_PUBLIC_HOSTNAME;
    const prevQuick = process.env.ORBIT_ALLOW_QUICK_TUNNEL;
    const prevTs = process.env.ORBIT_ENABLE_TAILSCALE;
    try {
      process.env.ORBIT_PUBLIC_HOSTNAME = "orbit.example.com";
      expect(isValidHostHeader("orbit.example.com")).toBe(true);

      delete process.env.ORBIT_ALLOW_QUICK_TUNNEL;
      expect(isValidHostHeader("abc.trycloudflare.com")).toBe(false);
      process.env.ORBIT_ALLOW_QUICK_TUNNEL = "1";
      expect(isValidHostHeader("abc.trycloudflare.com")).toBe(true);

      delete process.env.ORBIT_ENABLE_TAILSCALE;
      expect(isValidHostHeader("workstation.ts.net")).toBe(false);
      expect(isValidHostHeader("100.64.0.10")).toBe(false);
      process.env.ORBIT_ENABLE_TAILSCALE = "1";
      expect(isValidHostHeader("workstation.ts.net")).toBe(true);
      expect(isValidHostHeader("100.64.0.10")).toBe(true);
    } finally {
      if (prevPubHost === undefined) delete process.env.ORBIT_PUBLIC_HOSTNAME;
      else process.env.ORBIT_PUBLIC_HOSTNAME = prevPubHost;
      if (prevQuick === undefined) delete process.env.ORBIT_ALLOW_QUICK_TUNNEL;
      else process.env.ORBIT_ALLOW_QUICK_TUNNEL = prevQuick;
      if (prevTs === undefined) delete process.env.ORBIT_ENABLE_TAILSCALE;
      else process.env.ORBIT_ENABLE_TAILSCALE = prevTs;
    }

    expect(isValidHostHeader("evil.com")).toBe(false);
    expect(isValidHostHeader("rebind.attacker.com:4400")).toBe(false);
    expect(isValidHostHeader("192.168.1.100")).toBe(false);
    expect(isValidHostHeader("")).toBe(false);
  });

  test("isTrustedClientIp verifies true loopback only", () => {
    expect(isTrustedClientIp("127.0.0.1")).toBe(true);
    expect(isTrustedClientIp("::1")).toBe(true);
    expect(isTrustedClientIp("localhost")).toBe(true);

    expect(isTrustedClientIp("100.64.0.10")).toBe(false);
    expect(isTrustedClientIp("fd7a:115c:a1e0::1")).toBe(false);
    expect(isTrustedClientIp("fe80::1")).toBe(false);
    expect(isTrustedClientIp("192.168.1.55")).toBe(false);
    expect(isTrustedClientIp("10.0.0.42")).toBe(false);
    expect(isTrustedClientIp("8.8.8.8")).toBe(false);
  });

  test("reverse-proxy headers from 127.0.0.1 (e.g. cloudflared) CANNOT bypass auth", () => {
    const proxiedReq = new Request("http://127.0.0.1:4400/api/dashboard", {
      headers: {
        "cf-ray": "8c1234567890abcd-SIN",
        "cf-connecting-ip": "203.0.113.42",
      },
    });
    expect(hasReverseProxyHeaders(proxiedReq)).toBe(true);
    const auth = verifyRequestAuth(proxiedReq, "127.0.0.1");
    expect(auth.ok).toBe(false);

    const xffReq = new Request("http://localhost:4400/api/dashboard", {
      headers: { "x-forwarded-for": "203.0.113.42" },
    });
    expect(verifyRequestAuth(xffReq, "127.0.0.1").ok).toBe(false);
  });

  test("verifyRequestAuth rejects query ?token= on APIs and enforces header/cookie tokens", () => {
    const token = getOrCreateOrbitAuthToken();

    const loopbackReq = new Request("http://127.0.0.1:4400/api/health");
    expect(verifyRequestAuth(loopbackReq, "127.0.0.1").ok).toBe(true);

    const queryTokenReq = new Request(`http://192.168.1.50:4400/api/health?token=${token}`);
    expect(verifyRequestAuth(queryTokenReq, "192.168.1.50").ok).toBe(false);

    const headerReq = new Request("http://192.168.1.50:4400/api/health", {
      headers: { "x-orbit-token": token },
    });
    expect(verifyRequestAuth(headerReq, "192.168.1.50").ok).toBe(true);

    const bearerReq = new Request("http://192.168.1.50:4400/api/health", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(verifyRequestAuth(bearerReq, "192.168.1.50").ok).toBe(true);

    const cookieReq = new Request("http://192.168.1.50:4400/api/health", {
      headers: { Cookie: `orbit_auth=${token}` },
    });
    expect(verifyRequestAuth(cookieReq, "192.168.1.50").ok).toBe(true);
  });

  test("verifyRequestAuth enforces explicit Tailscale-User-Login allowlist when enabled", () => {
    const prevAllow = process.env.ORBIT_ALLOWED_TAILSCALE_LOGINS;
    try {
      process.env.ORBIT_ALLOWED_TAILSCALE_LOGINS = "alice";

      const allowedReq = new Request("http://workstation.ts.net:4400/api/health", {
        headers: { "tailscale-user-login": "alice" },
      });
      const allowedAuth = verifyRequestAuth(allowedReq, "127.0.0.1");
      expect(allowedAuth.ok).toBe(true);
      expect(allowedAuth.tailscaleUser).toBe("alice");

      const deniedReq = new Request("http://workstation.ts.net:4400/api/health", {
        headers: { "tailscale-user-login": "bob" },
      });
      const deniedAuth = verifyRequestAuth(deniedReq, "127.0.0.1");
      expect(deniedAuth.ok).toBe(false);
      expect(deniedAuth.forbidden).toBe(true);
    } finally {
      if (prevAllow === undefined) delete process.env.ORBIT_ALLOWED_TAILSCALE_LOGINS;
      else process.env.ORBIT_ALLOWED_TAILSCALE_LOGINS = prevAllow;
    }
  });

  test("verifyCloudflareAccessJwt cryptographically verifies RS256 JWKS, claims, and key rotation", async () => {
    clearJwksCacheForTests();
    const kp1 = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"]
    );
    const kp2 = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"]
    );

    const jwk1 = { ...(await crypto.subtle.exportKey("jwk", kp1.publicKey)), kid: "key-1", alg: "RS256" };
    const jwk2 = { ...(await crypto.subtle.exportKey("jwk", kp2.publicKey)), kid: "key-2", alg: "RS256" };

    const cfg: CloudflareAccessConfig = {
      teamDomain: "example-team.cloudflareaccess.com",
      aud: "aud-tag-123",
      allowedEmails: new Set(["owner@example.com"]),
    };

    let fetchCount = 0;
    const mockFetchJwks = async () => {
      fetchCount++;
      if (fetchCount === 1) return { keys: [jwk1] };
      return { keys: [jwk1, jwk2] };
    };

    const now = Math.floor(Date.now() / 1000);
    const validJwt = await signRs256Jwt(
      kp1.privateKey,
      { alg: "RS256", kid: "key-1", typ: "JWT" },
      {
        iss: "https://example-team.cloudflareaccess.com",
        aud: ["aud-tag-123"],
        exp: now + 300,
        nbf: now - 10,
        email: "owner@example.com",
        sub: "user-1",
      }
    );
    const okRes = await verifyCloudflareAccessJwt(validJwt, cfg, mockFetchJwks);
    expect(okRes.ok).toBe(true);
    expect(okRes.email).toBe("owner@example.com");

    const rotatedJwt = await signRs256Jwt(
      kp2.privateKey,
      { alg: "RS256", kid: "key-2", typ: "JWT" },
      {
        iss: "https://example-team.cloudflareaccess.com",
        aud: "aud-tag-123",
        exp: now + 300,
        email: "owner@example.com",
      }
    );
    const rotRes = await verifyCloudflareAccessJwt(rotatedJwt, cfg, mockFetchJwks);
    expect(rotRes.ok).toBe(true);
    expect(fetchCount).toBe(2);

    const algNoneJwt = `${toB64Url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${toB64Url(
      JSON.stringify({
        iss: "https://example-team.cloudflareaccess.com",
        aud: ["aud-tag-123"],
        exp: now + 300,
        email: "owner@example.com",
      })
    )}.`;
    expect((await verifyCloudflareAccessJwt(algNoneJwt, cfg, mockFetchJwks)).ok).toBe(false);

    const expiredJwt = await signRs256Jwt(
      kp1.privateKey,
      { alg: "RS256", kid: "key-1" },
      {
        iss: "https://example-team.cloudflareaccess.com",
        aud: ["aud-tag-123"],
        exp: now - 120,
        email: "owner@example.com",
      }
    );
    expect((await verifyCloudflareAccessJwt(expiredJwt, cfg, mockFetchJwks)).ok).toBe(false);

    const wrongAudJwt = await signRs256Jwt(
      kp1.privateKey,
      { alg: "RS256", kid: "key-1" },
      {
        iss: "https://example-team.cloudflareaccess.com",
        aud: ["wrong-aud"],
        exp: now + 300,
        email: "owner@example.com",
      }
    );
    expect((await verifyCloudflareAccessJwt(wrongAudJwt, cfg, mockFetchJwks)).ok).toBe(false);

    const wrongIssJwt = await signRs256Jwt(
      kp1.privateKey,
      { alg: "RS256", kid: "key-1" },
      {
        iss: "https://attacker.cloudflareaccess.com",
        aud: ["aud-tag-123"],
        exp: now + 300,
        email: "owner@example.com",
      }
    );
    expect((await verifyCloudflareAccessJwt(wrongIssJwt, cfg, mockFetchJwks)).ok).toBe(false);

    const otherUserJwt = await signRs256Jwt(
      kp1.privateKey,
      { alg: "RS256", kid: "key-1" },
      {
        iss: "https://example-team.cloudflareaccess.com",
        aud: ["aud-tag-123"],
        exp: now + 300,
        email: "intruder@example.com",
      }
    );
    expect((await verifyCloudflareAccessJwt(otherUserJwt, cfg, mockFetchJwks)).ok).toBe(false);
  });

  test("ORBIT_CF_ACCESS_REQUIRED=1 blocks proxied requests lacking CF Access JWT", async () => {
    const prevReq = process.env.ORBIT_CF_ACCESS_REQUIRED;
    try {
      process.env.ORBIT_CF_ACCESS_REQUIRED = "1";
      const token = getOrCreateOrbitAuthToken();
      const bypassedReq = new Request("http://127.0.0.1:4400/api/dashboard", {
        headers: {
          "cf-ray": "8c00000000000000-SIN",
          "x-orbit-token": token,
        },
      });
      const res = await verifyRequestAuthAsync(bypassedReq, "127.0.0.1");
      expect(res.ok).toBe(false);
      expect(res.forbidden).toBe(true);
    } finally {
      if (prevReq === undefined) delete process.env.ORBIT_CF_ACCESS_REQUIRED;
      else process.env.ORBIT_CF_ACCESS_REQUIRED = prevReq;
    }
  });

  test("POST /api/auth/login, single-use /pair?code=, and static path traversal protection", async () => {
    const instance = startOrbitServer(0);
    const baseUrl = `http://127.0.0.1:${instance.server.port}`;
    const token = getOrCreateOrbitAuthToken();
    try {
      const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: baseUrl },
        body: JSON.stringify({ token: "wrong-token" }),
      });
      expect(badLogin.status).toBe(401);

      const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: baseUrl,
          "X-Forwarded-Proto": "https",
        },
        body: JSON.stringify({ token }),
      });
      expect(goodLogin.status).toBe(200);
      const setCookie = goodLogin.headers.get("set-cookie") || "";
      expect(setCookie).toContain("orbit_auth=");
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Lax");
      expect(setCookie).toContain("Secure");

      const code = mintPairingCode();
      const pairRes = await fetch(`${baseUrl}/pair?code=${code}`, { redirect: "manual" });
      expect(pairRes.status).toBe(302);
      expect(pairRes.headers.get("location")).toBe("/");
      expect(pairRes.headers.get("set-cookie")).toContain("orbit_auth=");
      expect(consumePairingCode(code)).toBe(false);

      const travRes = await fetch(`${baseUrl}/..%2fpackage.json`);
      expect(travRes.status).toBe(403);
    } finally {
      instance.stop();
    }
  });

  test("GET /pair?code=expired succeeds when Cloudflare Access JWT is valid and rejects unauthenticated requests", async () => {
    clearJwksCacheForTests();
    const kp = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"]
    );
    const pubJwk = (await crypto.subtle.exportKey("jwk", kp.publicKey)) as JwkKey;
    pubJwk.kid = "pair-key-1";
    pubJwk.alg = "RS256";

    const origFetch = globalThis.fetch;
    const prevTeam = process.env.ORBIT_CF_ACCESS_TEAM_DOMAIN;
    const prevAud = process.env.ORBIT_CF_ACCESS_AUD;
    const prevEmails = process.env.ORBIT_ALLOWED_EMAILS;

    process.env.ORBIT_CF_ACCESS_TEAM_DOMAIN = "example-team.cloudflareaccess.com";
    process.env.ORBIT_CF_ACCESS_AUD = "pair-aud-123";
    process.env.ORBIT_ALLOWED_EMAILS = "owner@example.com";

    (globalThis as any).fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://example-team.cloudflareaccess.com/cdn-cgi/access/certs") {
        return Response.json({ keys: [pubJwk] });
      }
      return origFetch(input, init);
    };

    const instance = startOrbitServer(0);
    const baseUrl = `http://127.0.0.1:${instance.server.port}`;
    try {
      const unauthRes = await origFetch(`${baseUrl}/pair?code=expired`, {
        redirect: "manual",
        headers: { "cf-ray": "8c00000000000002-SIN" },
      });
      expect(unauthRes.status).toBe(401);

      const now = Math.floor(Date.now() / 1000);
      const validJwt = await signRs256Jwt(
        kp.privateKey,
        { alg: "RS256", kid: "pair-key-1", typ: "JWT" },
        {
          iss: "https://example-team.cloudflareaccess.com",
          aud: ["pair-aud-123"],
          exp: now + 300,
          email: "owner@example.com",
        }
      );

      const cfRes = await origFetch(`${baseUrl}/pair?code=expired`, {
        redirect: "manual",
        headers: {
          "cf-ray": "8c00000000000001-SIN",
          "cf-access-jwt-assertion": validJwt,
        },
      });
      expect(cfRes.status).toBe(302);
      expect(cfRes.headers.get("location")).toBe("/");
      expect(cfRes.headers.get("set-cookie")).toContain("orbit_auth=");
    } finally {
      instance.stop();
      globalThis.fetch = origFetch;
      if (prevTeam === undefined) delete process.env.ORBIT_CF_ACCESS_TEAM_DOMAIN;
      else process.env.ORBIT_CF_ACCESS_TEAM_DOMAIN = prevTeam;
      if (prevAud === undefined) delete process.env.ORBIT_CF_ACCESS_AUD;
      else process.env.ORBIT_CF_ACCESS_AUD = prevAud;
      if (prevEmails === undefined) delete process.env.ORBIT_ALLOWED_EMAILS;
      else process.env.ORBIT_ALLOWED_EMAILS = prevEmails;
      clearJwksCacheForTests();
    }
  });

  test("isCsrfSafe validates Origin and Sec-Fetch-Site", () => {
    const crossSiteReq = new Request("http://localhost:4400/api/action", {
      method: "POST",
      headers: {
        "Sec-Fetch-Site": "cross-site",
        Origin: "https://evil.com",
      },
    });
    expect(isCsrfSafe(crossSiteReq)).toBe(false);

    const evilOriginReq = new Request("http://localhost:4400/api/action", {
      method: "POST",
      headers: {
        Origin: "https://attacker.com",
      },
    });
    expect(isCsrfSafe(evilOriginReq)).toBe(false);

    const safeReq = new Request("http://localhost:4400/api/action", {
      method: "POST",
      headers: {
        "Sec-Fetch-Site": "same-origin",
        Origin: "http://localhost:4400",
        "X-Orbit-Request": "1",
      },
    });
    expect(isCsrfSafe(safeReq)).toBe(true);
  });

  test("isPathSafeAndAllowed blocks sensitive credential files, Cloudflare/Wrangler dirs, and traversal", () => {
    expect(isPathSafeAndAllowed("/etc/passwd").ok).toBe(false);
    expect(isPathSafeAndAllowed("/var/log/system.log").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/.ssh/id_rsa").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/.ssh/id_ed25519").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/.aws/credentials").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/.gnupg/secring.gpg").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/.cloudflared/tunnel.json").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/.wrangler/config/default.toml").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/.config/gh/hosts.yml").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/.local/state/cmux-orbit/e2ee.key").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/.local/state/cmux-orbit/cloudflare.json").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/Projects/app/.env").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/Projects/app/.env.local").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/Projects/app/server.key").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/Projects/app/cert.pem").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/.cmuxterm/wireguard/cmux.terminal.private.key").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/.cmuxterm/orbit-auth.token").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/.grok/auth.json").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/.gemini/antigravity-cli/antigravity-oauth-token").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/.claude.json").ok).toBe(false);
    expect(isPathSafeAndAllowed("~/.kube/config").ok).toBe(false);

    expect(isPathSafeAndAllowed(join(homedir(), "cmux-orbit-safe-test/README.md")).ok).toBe(true);
  });

  test("escapeShellArg safely escapes arbitrary shell inputs", () => {
    expect(escapeShellArg("/tmp/simple")).toBe("'/tmp/simple'");
    expect(escapeShellArg("/tmp/with 'quotes'")).toBe("'/tmp/with '\\''quotes'\\'''");
    expect(escapeShellArg("/tmp/`whoami`")).toBe("'/tmp/`whoami`'");
    expect(escapeShellArg("/tmp/$(rm -rf /)")).toBe("'/tmp/$(rm -rf /)'");
  });

  test("redactSecrets masks API keys, Cloudflare tokens, Slack/Stripe tokens, and E2EE fragments", () => {
    const fakeAnthropic = ["sk", "ant", "api03", "abcdef1234567890abcdef1234567890"].join("-");
    const fakeOpenAi = ["sk", "proj", "9876543210zyxwvutsrqponmlkjihgfedcba"].join("-");
    const fakeXai = ["xai", "1234567890abcdefghijklmnopqrstuvwxyzABCD"].join("-");
    const fakeGemini = ["AIza", "SyA1234567890abcdefghijklmnopqrstuvw"].join("");
    const fakeGithub = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz"].join("_");
    const fakeSlack = ["xoxb", "123456789012", "1234567890123", "abcdefghijklmnopqrstuvwx"].join("-");
    const fakeStripe = ["sk", "live", "1234567890abcdefghijklmnopqrstuvwxyz"].join("_");
    const fakeCfTunnel = ["eyJhIjoi", "MTIzNDU2Nzg5MGFiY2RlZiIsInQiOiJhYmNkZWYxMjM0NTYifQ=="].join("");
    const fakeE2ee = ["ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqr"].join("");
    const fakePemHeader = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
    const fakePemFooter = ["-----END", "RSA PRIVATE KEY-----"].join(" ");

    const raw = `
      export ANTHROPIC_API_KEY=${fakeAnthropic}
      export OPENAI_API_KEY=${fakeOpenAi}
      export XAI_API_KEY=${fakeXai}
      export GEMINI_API_KEY=${fakeGemini}
      export GITHUB_TOKEN=${fakeGithub}
      export SLACK_TOKEN=${fakeSlack}
      export STRIPE_KEY=${fakeStripe}
      export CF_TUNNEL=${fakeCfTunnel}
      Link: https://orbit.example.com/#e2ee=${fakeE2ee}
      Cookie: orbit_auth=0123456789abcdef0123456789abcdef0123456789abcdef
      Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.e30.t-ID5umQrQ98CQ
      ${fakePemHeader}
      MIIEowIBAAKCAQEA0Y...
      ${fakePemFooter}
    `;

    const sanitized = redactSecrets(raw);
    expect(sanitized).not.toContain(fakeAnthropic.slice(0, 16));
    expect(sanitized).not.toContain(fakeOpenAi.slice(0, 16));
    expect(sanitized).not.toContain(fakeXai.slice(0, 14));
    expect(sanitized).not.toContain(fakeGemini.slice(0, 16));
    expect(sanitized).not.toContain("0123456789abcdef0123456789abcdef");
    expect(sanitized).not.toContain(fakeGithub.slice(0, 14));
    expect(sanitized).not.toContain(fakeSlack.slice(0, 17));
    expect(sanitized).not.toContain(fakeStripe.slice(0, 18));
    expect(sanitized).not.toContain(fakeCfTunnel.slice(0, 12));
    expect(sanitized).not.toContain(fakeE2ee);
    expect(sanitized).not.toContain("MIIEowIBAAKCAQEA0Y");
    expect(sanitized).toContain("[REDACTED SECRET]");
  });

  test("GET /api/git redacts secrets present in uncommitted diffs", async () => {
    const repoDir = mkdtempSync(join(homedir(), ".orbit-git-redact-"));
    const instance = startOrbitServer(0);
    const baseUrl = `http://127.0.0.1:${instance.server.port}`;
    try {
      Bun.spawnSync(["git", "init"], { cwd: repoDir });
      Bun.spawnSync(["git", "config", "user.email", "dev@example.com"], { cwd: repoDir });
      Bun.spawnSync(["git", "config", "user.name", "Developer"], { cwd: repoDir });
      writeFileSync(join(repoDir, "app.ts"), "export const x = 1;\n");
      Bun.spawnSync(["git", "add", "app.ts"], { cwd: repoDir });
      Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: repoDir });
      const fakeGitSecret = ["sk", "ant", "api03", "secretvalue1234567890abcdef"].join("-");
      writeFileSync(join(repoDir, "app.ts"), `export const key = '${fakeGitSecret}';\n`);

      const res = await fetch(`${baseUrl}/api/git?cwd=${encodeURIComponent(repoDir)}`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(true);
      const patch = body.data.files[0]?.patch || "";
      expect(patch).not.toContain(fakeGitSecret);
      expect(patch).toContain("[REDACTED SECRET]");
    } finally {
      instance.stop();
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  test("cmux connection management tracks online status", () => {
    const unsub = onCmuxConnectionChange(() => {});
    expect(typeof isCmuxConnected()).toBe("boolean");
    unsub();
  });
});

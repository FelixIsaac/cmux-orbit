import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeKeyId,
  decryptJson,
  encryptJson,
  generateMasterKey,
  getOrCreateLocalE2eeKey,
} from "../src/shared/e2ee";
import {
  generateOtpCode,
  generateSaltHex,
  hashOtpCode,
  signSessionToken,
  timingSafeStringEqual,
  verifyMacBearer,
  verifySessionToken,
} from "../edge/src/auth";

describe("Zero-Knowledge E2EE (AES-256-GCM + HKDF-SHA256)", () => {
  test("encrypts and decrypts JSON payloads cleanly with key fingerprint validation", async () => {
    const key = generateMasterKey();
    const kid = await computeKeyId(key);
    expect(kid.length).toBe(16);

    const payload = {
      workspaces: [{ id: "ws-1", title: "api-server", state: "needs_input" }],
      timestamp: "2026-11-28T00:00:00Z",
    };

    const envelope = await encryptJson(payload, key, "snapshot", "dashboard:1");
    expect(envelope.v).toBe(1);
    expect(envelope.alg).toBe("A256GCM");
    expect(envelope.kid).toBe(kid);
    expect(envelope.ct).not.toContain("api-server");

    const decrypted = await decryptJson<typeof payload>(envelope, key, "snapshot");
    expect(decrypted).toEqual(payload);
  });

  test("rejects wrong key, tampered ciphertext, tampered AAD, and cross-purpose HKDF reuse", async () => {
    const keyA = generateMasterKey();
    const keyB = generateMasterKey();
    const envelope = await encryptJson({ action: "send_prompt", text: "ls" }, keyA, "command-queue", "cmd:1");

    await expect(decryptJson(envelope, keyB, "command-queue")).rejects.toThrow(/fingerprint mismatch/i);
    await expect(decryptJson(envelope, keyA, "snapshot")).rejects.toThrow(/purpose mismatch/i);

    const tamperedAad = { ...envelope, aad: "command-queue:tampered" };
    await expect(decryptJson(tamperedAad, keyA, "command-queue")).rejects.toThrow();

    const tamperedCt = {
      ...envelope,
      ct: envelope.ct.slice(0, -4) + (envelope.ct.endsWith("AAAA") ? "BBBB" : "AAAA"),
    };
    await expect(decryptJson(tamperedCt, keyA, "command-queue")).rejects.toThrow();
  });

  test("getOrCreateLocalE2eeKey persists key with 0600 permissions", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-e2ee-key-"));
    try {
      const k1 = getOrCreateLocalE2eeKey(dir);
      const k2 = getOrCreateLocalE2eeKey(dir);
      expect(k1).toBe(k2);
      const mode = statSync(join(dir, "e2ee.key")).mode & 0o777;
      expect(mode).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Edge Worker Zero-Trust Email OTP & Session Auth", () => {
  test("OTP code generation and salted SHA-256 verification", async () => {
    const code = generateOtpCode();
    expect(code).toMatch(/^[0-9]{6}$/);
    const salt = generateSaltHex();
    const hash = await hashOtpCode(code, salt);
    expect(timingSafeStringEqual(hash, await hashOtpCode(code, salt))).toBe(true);
    expect(timingSafeStringEqual(hash, await hashOtpCode("000000", salt))).toBe(code === "000000");
  });

  test("HMAC-SHA256 session tokens verify allowlist and reject tampering or expiry", async () => {
    const secret = "super-secret-signing-key-at-least-32-chars";
    const allowed = new Set(["dev@example.com"]);

    const token = await signSessionToken("dev@example.com", secret, 300);
    const ok = await verifySessionToken(token, secret, allowed);
    expect(ok.ok).toBe(true);
    expect(ok.email).toBe("dev@example.com");

    const tampered = token.slice(0, -2) + (token.endsWith("aa") ? "bb" : "aa");
    expect((await verifySessionToken(tampered, secret, allowed)).ok).toBe(false);

    const wrongUser = await signSessionToken("other@example.com", secret, 300);
    expect((await verifySessionToken(wrongUser, secret, allowed)).ok).toBe(false);

    const expired = await signSessionToken("dev@example.com", secret, -10);
    expect((await verifySessionToken(expired, secret, allowed)).ok).toBe(false);
  });

  test("verifyMacBearer validates Mac sync bearer secret in constant time", () => {
    const secret = "mac-sync-secret-with-high-entropy";
    const goodReq = new Request("https://edge.example.com/api/mac/snapshot", {
      headers: { Authorization: `Bearer ${secret}` },
    });
    const badReq = new Request("https://edge.example.com/api/mac/snapshot", {
      headers: { Authorization: "Bearer wrong-secret" },
    });
    expect(verifyMacBearer(goodReq, secret)).toBe(true);
    expect(verifyMacBearer(badReq, secret)).toBe(false);
    expect(verifyMacBearer(goodReq, "short")).toBe(false);
  });
});

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type E2eePurpose = "snapshot" | "realtime" | "command-queue";

export interface EncryptedEnvelope {
  v: 1;
  alg: "A256GCM";
  kid: string;
  iv: string;
  aad: string;
  ct: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(input: string): Uint8Array {
  const clean = input.trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4 === 0 ? "" : "=".repeat(4 - (clean.length % 4));
  const binary = atob(clean + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function generateMasterKey(): string {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  return toBase64Url(raw);
}

export async function computeKeyId(masterKeyB64Url: string): Promise<string> {
  const raw = fromBase64Url(masterKeyB64Url);
  if (raw.byteLength < 16) {
    throw new Error("E2EE master key must be at least 128 bits");
  }
  const digest = await crypto.subtle.digest("SHA-256", toArrayBuffer(raw));
  const bytes = new Uint8Array(digest);
  return Array.from(bytes.slice(0, 8))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function derivePurposeKey(
  masterKeyB64Url: string,
  purpose: E2eePurpose
): Promise<CryptoKey> {
  const raw = fromBase64Url(masterKeyB64Url);
  if (raw.byteLength < 32) {
    throw new Error("E2EE master key must be 256 bits (32 bytes)");
  }
  const baseKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(raw),
    "HKDF",
    false,
    ["deriveKey"]
  );
  const salt = textEncoder.encode("cmux-orbit-e2ee-salt-v1");
  const info = textEncoder.encode(`cmux-orbit-v1-${purpose}`);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(salt),
      info: toArrayBuffer(info),
    },
    baseKey,
    {
      name: "AES-GCM",
      length: 256,
    },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function encryptJson<T>(
  data: T,
  masterKeyB64Url: string,
  purpose: E2eePurpose,
  aadContext?: string
): Promise<EncryptedEnvelope> {
  const [kid, aesKey] = await Promise.all([
    computeKeyId(masterKeyB64Url),
    derivePurposeKey(masterKeyB64Url, purpose),
  ]);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const aad = aadContext ? `${purpose}:${aadContext}` : `${purpose}:${Date.now()}`;
  const plaintext = textEncoder.encode(JSON.stringify(data));

  const cipherBuf = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(textEncoder.encode(aad)),
      tagLength: 128,
    },
    aesKey,
    toArrayBuffer(plaintext)
  );

  return {
    v: 1,
    alg: "A256GCM",
    kid,
    iv: toBase64Url(iv),
    aad,
    ct: toBase64Url(new Uint8Array(cipherBuf)),
  };
}

export async function decryptJson<T>(
  envelope: EncryptedEnvelope,
  masterKeyB64Url: string,
  purpose: E2eePurpose
): Promise<T> {
  if (!envelope || envelope.v !== 1 || envelope.alg !== "A256GCM") {
    throw new Error("Unsupported E2EE envelope version or algorithm");
  }
  if (!envelope.aad || !envelope.aad.startsWith(`${purpose}:`)) {
    throw new Error(`E2EE purpose mismatch (expected ${purpose})`);
  }
  const expectedKid = await computeKeyId(masterKeyB64Url);
  if (envelope.kid !== expectedKid) {
    throw new Error(`E2EE key fingerprint mismatch (expected ${expectedKid}, got ${envelope.kid})`);
  }

  const aesKey = await derivePurposeKey(masterKeyB64Url, purpose);
  const iv = fromBase64Url(envelope.iv);
  const ct = fromBase64Url(envelope.ct);
  if (iv.byteLength !== 12) {
    throw new Error("Invalid AES-GCM IV length");
  }

  const plainBuf = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(textEncoder.encode(envelope.aad)),
      tagLength: 128,
    },
    aesKey,
    toArrayBuffer(ct)
  );

  return JSON.parse(textDecoder.decode(plainBuf)) as T;
}

let _cachedLocalE2eeKey = "";

export function getOrCreateLocalE2eeKey(stateDir?: string): string {
  const envKey = process.env.ORBIT_E2EE_KEY?.trim();
  if (envKey) return envKey;
  if (!stateDir && _cachedLocalE2eeKey) return _cachedLocalE2eeKey;

  const dir = stateDir || join(homedir(), ".local/state/cmux-orbit");
  const keyFile = join(dir, "e2ee.key");

  try {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    if (existsSync(keyFile)) {
      const existing = readFileSync(keyFile, "utf8").trim();
      if (existing.length >= 32) {
        if (!stateDir) _cachedLocalE2eeKey = existing;
        return existing;
      }
    }
    const generated = generateMasterKey();
    writeFileSync(keyFile, generated + "\n", { mode: 0o600 });
    try {
      chmodSync(keyFile, 0o600);
    } catch {}
    if (!stateDir) _cachedLocalE2eeKey = generated;
    return generated;
  } catch {
    const fallback = generateMasterKey();
    if (!stateDir) _cachedLocalE2eeKey = fallback;
    return fallback;
  }
}

// Zero-knowledge AES-256-GCM + HKDF-SHA256 client module using Web Crypto API.
// The master key never leaves the device over HTTP or WebSockets.

const STORAGE_KEY = "orbit_e2ee_key";
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toBase64Url(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str) {
  const clean = String(str || "").trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4 === 0 ? "" : "=".repeat(4 - (clean.length % 4));
  const binary = atob(clean + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function getStoredE2eeKey() {
  try {
    return localStorage.getItem(STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

export function setStoredE2eeKey(key) {
  try {
    if (key && key.trim()) {
      localStorage.setItem(STORAGE_KEY, key.trim());
    }
  } catch {}
}

export function clearStoredE2eeKey() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {}
}

export function initE2eeFromHash() {
  try {
    const rawHash = window.location.hash || "";
    if (!rawHash.includes("e2ee=")) return getStoredE2eeKey();
    const params = new URLSearchParams(rawHash.replace(/^#/, ""));
    const key = params.get("e2ee");
    if (key && key.length >= 32) {
      setStoredE2eeKey(key);
      params.delete("e2ee");
      const rest = params.toString();
      const nextUrl = window.location.pathname + window.location.search + (rest ? `#${rest}` : "");
      window.history.replaceState({}, "", nextUrl);
      return key;
    }
  } catch {}
  return getStoredE2eeKey();
}

export async function computeKeyId(masterKeyB64Url) {
  const raw = fromBase64Url(masterKeyB64Url || getStoredE2eeKey());
  if (raw.byteLength < 16) {
    throw new Error("Invalid E2EE key");
  }
  const digest = await crypto.subtle.digest("SHA-256", raw);
  const bytes = new Uint8Array(digest);
  return Array.from(bytes.slice(0, 8))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function derivePurposeKey(masterKeyB64Url, purpose) {
  const raw = fromBase64Url(masterKeyB64Url);
  if (raw.byteLength < 32) {
    throw new Error("E2EE master key must be 256 bits");
  }
  const baseKey = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: textEncoder.encode("cmux-orbit-e2ee-salt-v1"),
      info: textEncoder.encode(`cmux-orbit-v1-${purpose}`),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function encryptEnvelope(data, purpose, aadContext, masterKeyOverride) {
  const keyStr = masterKeyOverride || getStoredE2eeKey();
  if (!keyStr) throw new Error("Missing E2EE key");
  const [kid, aesKey] = await Promise.all([
    computeKeyId(keyStr),
    derivePurposeKey(keyStr, purpose),
  ]);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const aad = aadContext ? `${purpose}:${aadContext}` : `${purpose}:${Date.now()}`;
  const plaintext = textEncoder.encode(JSON.stringify(data));
  const ct = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: textEncoder.encode(aad),
      tagLength: 128,
    },
    aesKey,
    plaintext
  );
  return {
    v: 1,
    alg: "A256GCM",
    kid,
    iv: toBase64Url(iv),
    aad,
    ct: toBase64Url(new Uint8Array(ct)),
  };
}

export async function decryptEnvelope(envelope, purpose, masterKeyOverride) {
  const keyStr = masterKeyOverride || getStoredE2eeKey();
  if (!keyStr) throw new Error("Missing E2EE key");
  if (!envelope || envelope.v !== 1 || envelope.alg !== "A256GCM") {
    throw new Error("Unsupported E2EE envelope");
  }
  if (!envelope.aad || !envelope.aad.startsWith(`${purpose}:`)) {
    throw new Error("E2EE purpose mismatch");
  }
  const expectedKid = await computeKeyId(keyStr);
  if (envelope.kid !== expectedKid) {
    throw new Error("E2EE key fingerprint mismatch");
  }
  const aesKey = await derivePurposeKey(keyStr, purpose);
  const iv = fromBase64Url(envelope.iv);
  const ct = fromBase64Url(envelope.ct);
  const plainBuf = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: textEncoder.encode(envelope.aad),
      tagLength: 128,
    },
    aesKey,
    ct
  );
  return JSON.parse(textDecoder.decode(plainBuf));
}

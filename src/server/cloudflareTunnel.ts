import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type CloudflareMode = "named" | "quick" | "edge" | "disabled";

export interface OrbitCloudflareConfig {
  mode: CloudflareMode;
  publicHostname?: string;
  tunnelToken?: string;
  accessTeamDomain?: string;
  accessAud?: string;
  allowedEmails?: string[];
  serviceTokenId?: string;
  serviceTokenSecret?: string;
  edgeUrl?: string;
  edgeMacSecret?: string;
}

const DEFAULT_STATE_DIR = join(homedir(), ".local/state/cmux-orbit");

export function resolveCloudflareConfigPath(stateDir = DEFAULT_STATE_DIR): string {
  return join(stateDir, "cloudflare.json");
}

export function normalizeHostname(input?: string | null): string {
  if (!input) return "";
  let raw = input.trim().toLowerCase();
  raw = raw.replace(/^https?:\/\//, "").replace(/^wss?:\/\//, "");
  raw = raw.split("/")[0] || "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end !== -1) return raw.slice(0, end + 1);
  }
  return raw.split(":")[0] || "";
}

export function loadCloudflareConfig(stateDir = DEFAULT_STATE_DIR): OrbitCloudflareConfig {
  const path = resolveCloudflareConfigPath(stateDir);
  let fileCfg: Partial<OrbitCloudflareConfig> = {};
  try {
    if (existsSync(path)) {
      fileCfg = JSON.parse(readFileSync(path, "utf8")) || {};
    }
  } catch {
    fileCfg = {};
  }

  const modeEnv = (process.env.ORBIT_CF_MODE || "").trim().toLowerCase();
  const mode: CloudflareMode =
    modeEnv === "named" || modeEnv === "quick" || modeEnv === "edge" || modeEnv === "disabled"
      ? modeEnv
      : fileCfg.mode || "disabled";

  const envEmails = (process.env.ORBIT_ALLOWED_EMAILS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  return {
    mode,
    publicHostname:
      normalizeHostname(process.env.ORBIT_PUBLIC_HOSTNAME) ||
      normalizeHostname(fileCfg.publicHostname) ||
      undefined,
    tunnelToken: process.env.ORBIT_CF_TUNNEL_TOKEN?.trim() || fileCfg.tunnelToken || undefined,
    accessTeamDomain:
      normalizeHostname(process.env.ORBIT_CF_ACCESS_TEAM_DOMAIN) ||
      normalizeHostname(fileCfg.accessTeamDomain) ||
      undefined,
    accessAud: process.env.ORBIT_CF_ACCESS_AUD?.trim() || fileCfg.accessAud || undefined,
    allowedEmails:
      envEmails.length > 0
        ? envEmails
        : Array.isArray(fileCfg.allowedEmails)
        ? fileCfg.allowedEmails.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
        : undefined,
    serviceTokenId:
      process.env.ORBIT_CF_SERVICE_TOKEN_ID?.trim() || fileCfg.serviceTokenId || undefined,
    serviceTokenSecret:
      process.env.ORBIT_CF_SERVICE_TOKEN_SECRET?.trim() || fileCfg.serviceTokenSecret || undefined,
    edgeUrl: process.env.ORBIT_EDGE_URL?.trim() || fileCfg.edgeUrl || undefined,
    edgeMacSecret: process.env.ORBIT_EDGE_MAC_SECRET?.trim() || fileCfg.edgeMacSecret || undefined,
  };
}

export function saveCloudflareConfig(
  cfg: OrbitCloudflareConfig,
  stateDir = DEFAULT_STATE_DIR
): string {
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  }
  const path = resolveCloudflareConfigPath(stateDir);
  const clean: OrbitCloudflareConfig = {
    mode: cfg.mode || "disabled",
    ...(cfg.publicHostname ? { publicHostname: normalizeHostname(cfg.publicHostname) } : {}),
    ...(cfg.tunnelToken ? { tunnelToken: cfg.tunnelToken.trim() } : {}),
    ...(cfg.accessTeamDomain ? { accessTeamDomain: normalizeHostname(cfg.accessTeamDomain) } : {}),
    ...(cfg.accessAud ? { accessAud: cfg.accessAud.trim() } : {}),
    ...(cfg.allowedEmails?.length
      ? { allowedEmails: cfg.allowedEmails.map((s) => s.trim().toLowerCase()).filter(Boolean) }
      : {}),
    ...(cfg.serviceTokenId ? { serviceTokenId: cfg.serviceTokenId.trim() } : {}),
    ...(cfg.serviceTokenSecret ? { serviceTokenSecret: cfg.serviceTokenSecret.trim() } : {}),
    ...(cfg.edgeUrl ? { edgeUrl: cfg.edgeUrl.trim().replace(/\/+$/, "") } : {}),
    ...(cfg.edgeMacSecret ? { edgeMacSecret: cfg.edgeMacSecret.trim() } : {}),
  };
  writeFileSync(path, JSON.stringify(clean, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {}
  return path;
}

export function getConfiguredAllowedHosts(stateDir?: string): Set<string> {
  const hosts = new Set<string>();
  const cfg = loadCloudflareConfig(stateDir);
  if (cfg.publicHostname) {
    hosts.add(cfg.publicHostname);
  }
  const extra = process.env.ORBIT_ALLOWED_HOSTS || "";
  for (const part of extra.split(",")) {
    const h = normalizeHostname(part);
    if (h) hosts.add(h);
  }
  return hosts;
}

export function detectCloudflaredBinary(): string | null {
  const candidates = [
    "/opt/homebrew/bin/cloudflared",
    "/usr/local/bin/cloudflared",
    "/usr/bin/cloudflared",
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  try {
    const res = Bun.spawnSync(["which", "cloudflared"]);
    if (res.exitCode === 0) {
      const p = res.stdout.toString().trim();
      if (p && existsSync(p)) return p;
    }
  } catch {}
  return null;
}

export function buildTunnelSpawnSpec(
  port: number,
  cfg: OrbitCloudflareConfig,
  forceQuick = false
): {
  args: string[];
  env: Record<string, string>;
  mode: "named" | "quick";
} {
  if (!forceQuick && cfg.mode === "named" && cfg.tunnelToken) {
    // Pass token via TUNNEL_TOKEN env var so it is never exposed in `ps` process arguments.
    return {
      args: ["tunnel", "--no-autoupdate", "run"],
      env: { TUNNEL_TOKEN: cfg.tunnelToken },
      mode: "named",
    };
  }
  return {
    args: ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`],
    env: {},
    mode: "quick",
  };
}

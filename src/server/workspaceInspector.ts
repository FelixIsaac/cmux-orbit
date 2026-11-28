import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";

export interface GitFileDiff {
  path: string;
  status: "M" | "A" | "D" | "U" | "?";
  additions: number;
  deletions: number;
  patch: string;
}

export interface GitWorkspaceSummary {
  isGitRepo: boolean;
  cwd: string;
  branch?: string;
  clean: boolean;
  totalAdditions: number;
  totalDeletions: number;
  files: GitFileDiff[];
}

export interface FilePreviewResult {
  ok: boolean;
  path: string;
  name: string;
  content: string;
  size: number;
  modifiedAt: string;
  error?: string;
}

const HOME = homedir();

const SECRET_PATTERNS = [
  /sk-ant-[a-zA-Z0-9_\-]{20,}/g, // Anthropic API keys
  /sk-(?:proj-|live-|test-)?[a-zA-Z0-9_\-]{24,}/g, // OpenAI API keys
  /xai-[a-zA-Z0-9_\-]{16,}/g, // xAI / Grok API keys
  /AIza[0-9A-Za-z_\-]{30,}/g, // Google / Gemini API keys
  /ya29\.[0-9A-Za-z_\-]{20,}/g, // Google OAuth access tokens
  /gh[pousr]_[a-zA-Z0-9]{30,}/g, // GitHub PATs
  /github_pat_[a-zA-Z0-9_]{30,}/g, // GitHub fine-grained PAT
  /xox[baprs]-[0-9A-Za-z\-]{16,}/g, // Slack tokens
  /(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{20,}/g, // Stripe keys
  /(?:AKIA|ASIA)[A-Z0-9]{16}/g, // AWS Access Key ID
  /eyJhIjoi[a-zA-Z0-9_\-=]{24,}/g, // Cloudflare Tunnel tokens (base64 JSON)
  /-----BEGIN (?:[A-Z0-9 ]+)?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+)?PRIVATE KEY-----/g, // Private keys
  /(?:Bearer\s+)[a-zA-Z0-9\-_.]+\.[a-zA-Z0-9\-_.]+/gi, // Bearer JWT tokens
  /orbit_auth=[a-f0-9]{20,}/gi, // Orbit auth cookie
  /CF_Authorization=[^;\s]{20,}/gi, // Cloudflare Access cookie
  /([?&]token=)[a-f0-9]{24,}/gi, // Orbit query token
  /(#?e2ee=)[A-Za-z0-9\-_]{32,}/gi, // E2EE key URL fragment
];

export function redactSecrets(text: string): string {
  if (!text) return text;
  let sanitized = text;
  for (const pattern of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, "[REDACTED SECRET]");
  }
  return sanitized;
}

export function escapeShellArg(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function isSensitiveCredentialPath(lower: string, lowerBase: string): { blocked: boolean; reason?: string } {
  const blockedDirs = [
    join(HOME, ".ssh").toLowerCase(),
    join(HOME, ".aws").toLowerCase(),
    join(HOME, ".gnupg").toLowerCase(),
    join(HOME, ".config/gcloud").toLowerCase(),
    join(HOME, ".config/gh").toLowerCase(),
    join(HOME, ".config/cmux").toLowerCase(),
    join(HOME, ".cloudflared").toLowerCase(),
    join(HOME, ".wrangler").toLowerCase(),
    join(HOME, ".tailscale").toLowerCase(),
    join(HOME, ".local/state/cmux-orbit").toLowerCase(),
    join(HOME, ".cmuxterm/wireguard").toLowerCase(),
    join(HOME, ".kube").toLowerCase(),
    join(HOME, ".docker").toLowerCase(),
  ];

  for (const b of blockedDirs) {
    if (lower === b || lower.startsWith(b + "/")) {
      return { blocked: true, reason: "Access to credential directory denied" };
    }
  }

  const blockedExactFiles = [
    join(HOME, ".grok/auth.json").toLowerCase(),
    join(HOME, ".gemini/antigravity-cli/antigravity-oauth-token").toLowerCase(),
    join(HOME, ".gemini/jetski-standalone-oauth-token").toLowerCase(),
    join(HOME, ".gemini/oauth_creds.json").toLowerCase(),
    join(HOME, ".claude.json").toLowerCase(),
    join(HOME, ".claude/.credentials.json").toLowerCase(),
    join(HOME, ".codex/auth.json").toLowerCase(),
    join(HOME, ".git-credentials").toLowerCase(),
    join(HOME, ".netrc").toLowerCase(),
    join(HOME, ".npmrc").toLowerCase(),
    join(HOME, ".pypirc").toLowerCase(),
  ];

  for (const f of blockedExactFiles) {
    if (lower === f) {
      return { blocked: true, reason: "Access to sensitive credential file denied" };
    }
  }

  if (
    lowerBase === ".env" ||
    lowerBase.startsWith(".env.") ||
    lowerBase === "credentials" ||
    lowerBase === "auth_token" ||
    lowerBase === "e2ee.key" ||
    lowerBase === "cloudflare.json" ||
    lowerBase === "vapid.json" ||
    lowerBase === "antigravity-oauth-token" ||
    lowerBase === "jetski-standalone-oauth-token" ||
    lowerBase === "id_rsa" ||
    lowerBase === "id_ed25519" ||
    lowerBase === "id_ecdsa" ||
    lowerBase === "id_dsa" ||
    lowerBase === "authorized_keys" ||
    lowerBase === ".netrc" ||
    lowerBase === ".npmrc" ||
    lowerBase.endsWith(".pem") ||
    lowerBase.endsWith(".key") ||
    lowerBase.endsWith(".token") ||
    lowerBase.endsWith(".p12") ||
    lowerBase.endsWith(".pfx") ||
    lowerBase.endsWith(".p8") ||
    lowerBase.endsWith(".jwk")
  ) {
    return { blocked: true, reason: "Access to sensitive credential file denied" };
  }

  return { blocked: false };
}

export function isPathSafeAndAllowed(targetPath: string): { ok: boolean; error?: string } {
  if (targetPath.includes("\0")) {
    return { ok: false, error: "Invalid path: null bytes forbidden" };
  }
  let p = targetPath.trim();
  if (p.startsWith("~/")) {
    p = join(HOME, p.slice(2));
  }
  const resolved = resolve(p);

  // Check realpath if it exists to prevent symlink traversal
  let canonical = resolved;
  try {
    if (existsSync(resolved)) {
      canonical = realpathSync(resolved);
    }
  } catch {}

  const lower = canonical.toLowerCase();
  const lowerBase = basename(canonical).toLowerCase();

  // Block root system directories
  if (
    lower.startsWith("/etc") ||
    lower.startsWith("/private/etc") ||
    lower.startsWith("/var") ||
    lower.startsWith("/private/var") ||
    lower.startsWith("/system") ||
    lower.startsWith("/library/keychains")
  ) {
    return { ok: false, error: "Access to system directory denied" };
  }

  const credCheck = isSensitiveCredentialPath(lower, lowerBase);
  if (credCheck.blocked) {
    return { ok: false, error: credCheck.reason };
  }

  // Containment: must reside inside HOME or explicit workspace roots
  if (!lower.startsWith(HOME.toLowerCase() + "/") && lower !== HOME.toLowerCase()) {
    return { ok: false, error: "Access outside home directory denied" };
  }

  return { ok: true };
}

export const MEDIA_DIR = join(HOME, ".local/state/cmux-orbit/media");

export function isMediaSafeAndAllowed(targetPath: string): { ok: boolean; error?: string } {
  if (!targetPath || targetPath.includes("\0")) {
    return { ok: false, error: "Invalid path: null bytes forbidden" };
  }
  let p = targetPath.trim();
  if (p.startsWith("~/")) {
    p = join(HOME, p.slice(2));
  }
  const resolved = resolve(p);
  let canonical = resolved;
  try {
    if (existsSync(resolved)) {
      canonical = realpathSync(resolved);
    }
  } catch {}

  const lower = canonical.toLowerCase();
  const lowerBase = basename(canonical).toLowerCase();
  const mediaDirLower = MEDIA_DIR.toLowerCase();
  const isInPrivateMediaDir = lower.startsWith(mediaDirLower + "/");

  if (!isInPrivateMediaDir) {
    const credCheck = isSensitiveCredentialPath(lower, lowerBase);
    if (credCheck.blocked) {
      return { ok: false, error: credCheck.reason };
    }
  }

  // Block root system directories EXCEPT /tmp, /private/tmp, and /var/folders (macOS clipboard / TMPDIR)
  if (
    lower.startsWith("/etc") ||
    lower.startsWith("/private/etc") ||
    lower.startsWith("/system") ||
    lower.startsWith("/library/keychains")
  ) {
    return { ok: false, error: "Access to system directory denied" };
  }

  // Check if it is an allowed image or document extension
  const ALLOWED_MEDIA_EXTS = new Set([
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".pdf",
    ".txt", ".md", ".json", ".csv", ".log"
  ]);
  const dotIdx = lowerBase.lastIndexOf(".");
  const ext = dotIdx !== -1 ? lowerBase.slice(dotIdx) : "";
  if (!ALLOWED_MEDIA_EXTS.has(ext)) {
    return { ok: false, error: `Disallowed media extension: ${ext}` };
  }

  // Allow if in private MEDIA_DIR or /tmp or /private/tmp or /var/folders or within HOME
  if (
    isInPrivateMediaDir ||
    lower.startsWith("/tmp/") ||
    lower.startsWith("/private/tmp/") ||
    lower.startsWith("/var/folders/") ||
    lower.startsWith("/private/var/folders/") ||
    lower.startsWith(HOME.toLowerCase() + "/") ||
    lower === HOME.toLowerCase()
  ) {
    return { ok: true };
  }

  return { ok: false, error: "Media path outside allowed boundaries" };
}


export function resolveSafeFilePath(rawPath: string, baseCwd?: string): string {
  let p = rawPath.trim();
  if (p.startsWith("~/")) {
    p = join(HOME, p.slice(2));
  } else if (!isAbsolute(p) && baseCwd) {
    p = resolve(baseCwd, p);
  }
  return resolve(p);
}

export function readFilePreview(rawPath: string, baseCwd?: string, maxBytes = 250 * 1024): FilePreviewResult {
  const fullPath = resolveSafeFilePath(rawPath, baseCwd);
  const safety = isPathSafeAndAllowed(fullPath);
  if (!safety.ok) {
    return {
      ok: false,
      path: fullPath,
      name: basename(fullPath),
      content: "",
      size: 0,
      modifiedAt: "",
      error: safety.error || "Access denied",
    };
  }

  if (!existsSync(fullPath)) {
    return {
      ok: false,
      path: fullPath,
      name: basename(fullPath),
      content: "",
      size: 0,
      modifiedAt: "",
      error: "File does not exist",
    };
  }
  try {
    const st = statSync(fullPath);
    if (st.isDirectory()) {
      const entries = readdirSync(fullPath).slice(0, 100);
      return {
        ok: true,
        path: fullPath,
        name: basename(fullPath),
        content: entries.map((e) => `- ${e}`).join("\n"),
        size: st.size,
        modifiedAt: st.mtime.toISOString(),
      };
    }
    const raw = readFileSync(fullPath, "utf8");
    const content =
      raw.length > maxBytes
        ? raw.slice(0, maxBytes) + `\n\n... [Truncated — file is ${(st.size / 1024).toFixed(1)} KB]`
        : raw;
    return {
      ok: true,
      path: fullPath,
      name: basename(fullPath),
      content: redactSecrets(content),
      size: st.size,
      modifiedAt: st.mtime.toISOString(),
    };
  } catch (err: any) {
    return {
      ok: false,
      path: fullPath,
      name: basename(fullPath),
      content: "",
      size: 0,
      modifiedAt: "",
      error: err?.message || "Failed to read file",
    };
  }
}

async function runCmd(cmd: string[], cwd: string, timeoutMs = 2500): Promise<{ exitCode: number; stdout: string }> {
  try {
    const proc = Bun.spawn(cmd, {
      cwd,
      stdout: "pipe",
      stderr: "ignore",
    });
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }, timeoutMs);
    const out = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    clearTimeout(timer);
    return { exitCode, stdout: out };
  } catch {
    return { exitCode: 1, stdout: "" };
  }
}

export async function inspectGitWorkspace(
  cwd?: string,
  source: "all" | "unstaged" | "staged" = "all"
): Promise<GitWorkspaceSummary & { source?: string }> {
  if (!cwd || !existsSync(cwd)) {
    return {
      isGitRepo: false,
      cwd: cwd || "",
      clean: true,
      totalAdditions: 0,
      totalDeletions: 0,
      files: [],
      source,
    };
  }

  const branchRes = await runCmd(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd);
  if (branchRes.exitCode !== 0) {
    return {
      isGitRepo: false,
      cwd,
      clean: true,
      totalAdditions: 0,
      totalDeletions: 0,
      files: [],
      source,
    };
  }

  const branch = branchRes.stdout.trim();
  const statusRes = await runCmd(["git", "status", "--porcelain"], cwd);
  const diffArgs =
    source === "staged"
      ? ["git", "diff", "--cached", "--no-color"]
      : source === "unstaged"
      ? ["git", "diff", "--no-color"]
      : ["git", "diff", "--no-color", "HEAD"];
  const diffRes = await runCmd(diffArgs, cwd, 3000);

  // Parse unified diff by file
  const patchByFile = new Map<string, { additions: number; deletions: number; patch: string }>();
  const rawDiff = diffRes.stdout.slice(0, 180 * 1024);
  const chunks = rawDiff.split(/^diff --git /m).filter(Boolean);

  for (const chunk of chunks) {
    const firstLineEnd = chunk.indexOf("\n");
    if (firstLineEnd === -1) continue;
    const header = chunk.slice(0, firstLineEnd);
    const bMatch = header.match(/ b\/(.+)$/);
    const filePath = bMatch ? bMatch[1].trim() : header.trim();
    const body = chunk.slice(firstLineEnd + 1);
    let additions = 0;
    let deletions = 0;
    for (const ln of body.split("\n")) {
      if (ln.startsWith("+") && !ln.startsWith("+++")) additions++;
      else if (ln.startsWith("-") && !ln.startsWith("---")) deletions++;
    }
    patchByFile.set(filePath, {
      additions,
      deletions,
      patch: redactSecrets(body.slice(0, 12000)),
    });
  }

  const files: GitFileDiff[] = [];
  const seenPaths = new Set<string>();

  for (const line of statusRes.stdout.split("\n")) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2).trim();
    const filePath = line.slice(3).trim().replace(/^"(.*)"$/, "$1");
    seenPaths.add(filePath);
    const diffInfo = patchByFile.get(filePath);
    let status: GitFileDiff["status"] = "M";
    if (code.includes("?")) status = "?";
    else if (code.includes("A")) status = "A";
    else if (code.includes("D")) status = "D";
    else if (code.includes("U")) status = "U";

    files.push({
      path: filePath,
      status,
      additions: diffInfo?.additions || 0,
      deletions: diffInfo?.deletions || 0,
      patch: diffInfo?.patch || "",
    });
  }

  for (const [filePath, diffInfo] of patchByFile.entries()) {
    if (!seenPaths.has(filePath)) {
      files.push({
        path: filePath,
        status: "M",
        additions: diffInfo.additions,
        deletions: diffInfo.deletions,
        patch: diffInfo.patch,
      });
    }
  }

  const totalAdditions = files.reduce((acc, f) => acc + f.additions, 0);
  const totalDeletions = files.reduce((acc, f) => acc + f.deletions, 0);

  return {
    isGitRepo: true,
    cwd,
    branch,
    clean: files.length === 0,
    totalAdditions,
    totalDeletions,
    files: files.slice(0, 40),
    source,
  };
}

export interface WorkspaceMarkdownFile {
  path: string;
  relPath: string;
  name: string;
  size: number;
  modifiedAt: string;
}

const IGNORED_SCAN_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".build",
  ".turbo",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  "DerivedData",
]);

/**
 * Lists markdown documentation files inside a workspace directory (depth <= 2)
 * for quick mobile reading in the companion Docs viewer.
 */
export function listWorkspaceMarkdownFiles(cwd?: string, limit = 40): WorkspaceMarkdownFile[] {
  if (!cwd) return [];
  const fullCwd = resolveSafeFilePath(cwd);
  if (!isPathSafeAndAllowed(fullCwd).ok || !existsSync(fullCwd)) return [];

  const found: WorkspaceMarkdownFile[] = [];
  const walk = (dir: string, relPrefix: string, depth: number) => {
    if (found.length >= limit * 2 || depth > 2) return;
    let entries: any[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".") && ent.name !== ".github") continue;
      const abs = join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (!IGNORED_SCAN_DIRS.has(ent.name)) {
          walk(abs, rel, depth + 1);
        }
      } else if (ent.isFile() && /\.(?:md|mdx|markdown)$/i.test(ent.name)) {
        try {
          if (!isPathSafeAndAllowed(abs).ok) continue;
          const st = statSync(abs);
          found.push({
            path: abs,
            relPath: rel,
            name: ent.name,
            size: st.size,
            modifiedAt: st.mtime.toISOString(),
          });
        } catch {}
      }
    }
  };

  walk(fullCwd, "", 0);
  found.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  return found.slice(0, limit);
}

export interface ProjectDirectoryEntry {
  path: string;
  name: string;
  shortPath: string;
  label: string;
  category: "workspace" | "project" | "vault" | "folder";
  icon: string;
  isGitRepo?: boolean;
}

export function formatDirectoryEntry(p: string, isWorkspace = false): ProjectDirectoryEntry {
  const norm = p.replace(/\/+$/, "");
  const base = basename(norm) || norm;

  let shortPath = norm.replace(HOME, "~");
  if (shortPath.includes("Library/CloudStorage/GoogleDrive-")) {
    shortPath = shortPath.replace(/~\/Library\/CloudStorage\/GoogleDrive-[^/]+\/My Drive/, "~/GDrive");
  } else if (shortPath.includes("Library/CloudStorage/OneDrive-")) {
    shortPath = shortPath.replace(/~\/Library\/CloudStorage\/OneDrive-[^/]+/, "~/OneDrive");
  } else if (shortPath.includes("Library/Mobile Documents/com~apple~CloudDocs")) {
    shortPath = shortPath.replace(/~\/Library\/Mobile Documents\/com~apple~CloudDocs/, "~/iCloud");
  }

  let category: ProjectDirectoryEntry["category"] = "folder";
  let icon = "📁";

  if (isWorkspace) {
    category = "workspace";
    icon = "⚡";
  } else if (norm.includes("/Projects/")) {
    category = "project";
    icon = "📁";
  }

  let isGit = false;
  try {
    isGit = existsSync(join(norm, ".git"));
  } catch {}

  return {
    path: norm,
    name: base,
    shortPath,
    label: base,
    category,
    icon,
    isGitRepo: isGit,
  };
}

export function listRecentDirectories(activeWorkspaceDirs: string[]): ProjectDirectoryEntry[] {
  const seenPaths = new Set<string>();
  const results: ProjectDirectoryEntry[] = [];

  for (const d of activeWorkspaceDirs) {
    if (d && existsSync(d) && !seenPaths.has(d)) {
      seenPaths.add(d);
      results.push(formatDirectoryEntry(d, true));
    }
  }

  const projectsDir = join(HOME, "Projects");
  if (existsSync(projectsDir)) {
    try {
      for (const entry of readdirSync(projectsDir)) {
        if (entry.startsWith(".")) continue;
        const full = join(projectsDir, entry);
        if (!seenPaths.has(full)) {
          try {
            if (statSync(full).isDirectory()) {
              seenPaths.add(full);
              results.push(formatDirectoryEntry(full, false));
            }
          } catch {}
        }
      }
    } catch {}
  }

  const extraDirs = (process.env.ORBIT_EXTRA_DIRS || "")
    .split(/[:,]/)
    .map((d) => d.trim())
    .filter(Boolean);
  for (const extraDir of extraDirs) {
    const resolvedExtra = extraDir.startsWith("~/") ? join(HOME, extraDir.slice(2)) : extraDir;
    if (existsSync(resolvedExtra) && !seenPaths.has(resolvedExtra)) {
      seenPaths.add(resolvedExtra);
      results.push(formatDirectoryEntry(resolvedExtra, false));
    }
  }

  return results.slice(0, 20);
}

export interface SlashCommandOption {
  label: string;
  value: string;
  description?: string;
}

export interface SlashCommandEntry {
  command: string; // e.g. "/model"
  name: string; // e.g. "model"
  aliases?: string[]; // e.g. ["/m"]
  argHint?: string; // e.g. "[model]"
  description: string;
  category: "session" | "model" | "context" | "workflow" | "tools" | "skill";
  agents: string[]; // ["claude", "antigravity", "grok", "codex", "pi"] or ["all"]
  opensTui?: boolean; // true if command opens an interactive TUI picker/overlay in terminal
  options?: SlashCommandOption[]; // quick 1-tap sub-options
  mruScore?: number;
}

const BUILTIN_SLASH_COMMANDS: SlashCommandEntry[] = [
  // Universal / Multi-agent session & model commands
  {
    command: "/model",
    name: "model",
    aliases: ["/m"],
    argHint: "[model]",
    description: "Switch AI model or open interactive model selector",
    category: "model",
    agents: ["claude", "antigravity", "grok", "codex", "pi"],
    opensTui: true,
  },
  {
    command: "/compact",
    name: "compact",
    argHint: "[instructions]",
    description: "Compact & summarize conversation history to free context window",
    category: "context",
    agents: ["claude", "antigravity", "grok", "codex", "pi"],
  },
  {
    command: "/status",
    name: "status",
    description: "Show session status, active model, account, and connectivity",
    category: "session",
    agents: ["claude", "antigravity", "grok", "codex"],
    opensTui: true,
  },
  {
    command: "/context",
    name: "context",
    description: "Inspect context window token usage breakdown",
    category: "context",
    agents: ["claude", "antigravity"],
    opensTui: true,
  },
  {
    command: "/usage",
    name: "usage",
    aliases: ["/cost"],
    description: "Show session token usage, rate limits, and cost",
    category: "session",
    agents: ["claude", "antigravity"],
    opensTui: true,
  },
  {
    command: "/clear",
    name: "clear",
    description: "Clear conversation history and start a fresh turn",
    category: "session",
    agents: ["claude", "antigravity", "codex"],
  },
  {
    command: "/new",
    name: "new",
    description: "Start a fresh conversation session (clears context)",
    category: "session",
    agents: ["grok", "antigravity", "codex", "pi"],
  },
  {
    command: "/resume",
    name: "resume",
    aliases: ["/load"],
    argHint: "[session]",
    description: "Resume or switch to a previous conversation session",
    category: "session",
    agents: ["claude", "antigravity", "grok", "codex"],
    opensTui: true,
  },
  {
    command: "/rewind",
    name: "rewind",
    argHint: "[prompt]",
    description: "Rewind conversation and/or code to an earlier checkpoint",
    category: "session",
    agents: ["claude", "grok"],
    opensTui: true,
  },
  {
    command: "/effort",
    name: "effort",
    argHint: "<low|medium|high|max>",
    description: "Set model reasoning effort level",
    category: "model",
    agents: ["claude", "antigravity"],
    options: [
      { label: "Low", value: "/effort low" },
      { label: "Medium", value: "/effort medium" },
      { label: "High", value: "/effort high" },
      { label: "Max", value: "/effort max" },
    ],
  },
  // Antigravity / Gemini-first & shared workflow slash commands
  {
    command: "/goal",
    name: "goal",
    argHint: "<objective>",
    description: "Run an autonomous long-running task until the goal is achieved",
    category: "workflow",
    agents: ["antigravity", "claude", "grok"],
  },
  {
    command: "/plan",
    name: "plan",
    argHint: "[task]",
    description: "Enter structured step-by-step planning mode before execution",
    category: "workflow",
    agents: ["antigravity", "claude"],
  },
  {
    command: "/grill-me",
    name: "grill-me",
    argHint: "[topic]",
    description: "Interactive design interview to align on architecture & decisions",
    category: "workflow",
    agents: ["antigravity", "claude", "grok"],
  },
  {
    command: "/boost",
    name: "boost",
    argHint: "[task]",
    description: "Deep thinking, strategic planning, multiple perspectives & verification",
    category: "workflow",
    agents: ["antigravity"],
  },
  {
    command: "/teamwork",
    name: "teamwork",
    argHint: "[project]",
    description: "Coordinate a team of autonomous subagents working in parallel",
    category: "workflow",
    agents: ["antigravity"],
  },
  {
    command: "/browser",
    name: "browser",
    argHint: "[url or task]",
    description: "Launch web browsing & interactive web application automation",
    category: "tools",
    agents: ["antigravity"],
  },
  {
    command: "/schedule",
    name: "schedule",
    argHint: "<cron or timer>",
    description: "Schedule a recurring instruction or one-shot timer",
    category: "workflow",
    agents: ["antigravity", "claude"],
  },
  {
    command: "/learn",
    name: "learn",
    argHint: "[lesson]",
    description: "Persist corrections or project setup patterns for future sessions",
    category: "context",
    agents: ["antigravity"],
  },
  // Claude-specific built-in commands
  {
    command: "/btw",
    name: "btw",
    argHint: "<question>",
    description: "Ask a quick side question without polluting main conversation context",
    category: "workflow",
    agents: ["claude"],
  },
  {
    command: "/diff",
    name: "diff",
    description: "Inspect uncommitted git changes in interactive diff viewer",
    category: "tools",
    agents: ["claude", "codex"],
    opensTui: true,
  },
  {
    command: "/review",
    name: "review",
    argHint: "[PR or branch]",
    description: "Review a pull request or current working tree changes",
    category: "workflow",
    agents: ["claude", "codex"],
  },
  {
    command: "/copy",
    name: "copy",
    description: "Copy the assistant's last response to system clipboard",
    category: "tools",
    agents: ["claude"],
  },
  {
    command: "/memory",
    name: "memory",
    aliases: ["/mem"],
    description: "Browse, edit, or toggle persistent agent memory (CLAUDE.md / Grok memory)",
    category: "context",
    agents: ["claude", "grok"],
    opensTui: true,
  },
  {
    command: "/permissions",
    name: "permissions",
    description: "View or update tool execution permission rules",
    category: "tools",
    agents: ["claude", "codex"],
    opensTui: true,
  },
  {
    command: "/fast",
    name: "fast",
    argHint: "[on|off]",
    description: "Toggle fast output mode",
    category: "model",
    agents: ["claude"],
    options: [
      { label: "Fast On", value: "/fast on" },
      { label: "Fast Off", value: "/fast off" },
    ],
  },
  {
    command: "/mcp",
    name: "mcp",
    aliases: ["/mcps"],
    description: "View and manage Model Context Protocol (MCP) servers",
    category: "tools",
    agents: ["claude", "antigravity"],
    opensTui: true,
  },
  {
    command: "/agents",
    name: "agents",
    description: "Manage custom subagent configurations",
    category: "tools",
    agents: ["claude"],
    opensTui: true,
  },
  {
    command: "/tasks",
    name: "tasks",
    description: "List and manage running background tasks",
    category: "tools",
    agents: ["claude"],
    opensTui: true,
  },
  {
    command: "/doctor",
    name: "doctor",
    description: "Diagnose and verify CLI installation, auth, and environment",
    category: "tools",
    agents: ["claude"],
    opensTui: true,
  },
  {
    command: "/init",
    name: "init",
    description: "Initialize project instructions file (CLAUDE.md / AGENTS.md)",
    category: "context",
    agents: ["claude", "codex"],
  },
  {
    command: "/export",
    name: "export",
    argHint: "[filename]",
    description: "Export current conversation transcript to a file",
    category: "session",
    agents: ["claude"],
  },
  // Grok-specific built-in commands
  {
    command: "/always-approve",
    name: "always-approve",
    aliases: ["/yolo"],
    argHint: "[on|off]",
    description: "Toggle auto-approve mode for tool executions",
    category: "tools",
    agents: ["grok"],
    options: [
      { label: "Enable Auto-Approve", value: "/always-approve on" },
      { label: "Disable Auto-Approve", value: "/always-approve off" },
    ],
  },
  {
    command: "/remember",
    name: "remember",
    argHint: "<note>",
    description: "Save an explicit observation or rule to Grok global memory",
    category: "context",
    agents: ["grok"],
  },
  {
    command: "/skills",
    name: "skills",
    argHint: "[name]",
    description: "List available skills or inject a skill into session context",
    category: "tools",
    agents: ["grok", "antigravity", "claude"],
    opensTui: true,
  },
  {
    command: "/plugins",
    name: "plugins",
    aliases: ["/plugin"],
    argHint: "[list|reload|trust]",
    description: "Manage CLI plugins (list, reload, trust)",
    category: "tools",
    agents: ["grok"],
    options: [
      { label: "List Plugins", value: "/plugins list" },
      { label: "Reload Plugins", value: "/plugins reload" },
      { label: "Trust Folder", value: "/plugins trust" },
    ],
  },
  {
    command: "/hooks-list",
    name: "hooks-list",
    description: "Show hooks loaded in this session",
    category: "tools",
    agents: ["grok"],
  },
  {
    command: "/hooks-trust",
    name: "hooks-trust",
    description: "Trust current workspace folder for hooks",
    category: "tools",
    agents: ["grok"],
  },
  {
    command: "/dream",
    name: "dream",
    description: "Fold memory observations into consolidated topics now",
    category: "context",
    agents: ["grok"],
  },
  {
    command: "/flush",
    name: "flush",
    description: "Wait for memory capture of finished turns",
    category: "context",
    agents: ["grok"],
  },
  {
    command: "/multiline",
    name: "multiline",
    aliases: ["/ml"],
    description: "Toggle multiline input mode in TUI",
    category: "tools",
    agents: ["grok"],
  },
  {
    command: "/help",
    name: "help",
    description: "Show available slash commands and keyboard shortcuts",
    category: "session",
    agents: ["claude", "antigravity", "grok", "codex", "pi"],
    opensTui: true,
  },
];

function getModelOptionsForAgent(
  agentKind: string,
  dynamicModels?: { id: string; displayName: string; description?: string }[]
): SlashCommandOption[] {
  if (dynamicModels && dynamicModels.length > 0) {
    return [
      ...dynamicModels.slice(0, 8).map((m) => ({
        label: m.displayName || m.id,
        value: `/model ${m.id}`,
        description: m.description,
      })),
      { label: "Open TUI Picker…", value: "/model", description: "Open interactive model menu in terminal" },
    ];
  }
  if (agentKind === "antigravity") {
    return [
      { label: "Gemini 4 Neon (High)", value: "/model Gemini 4 Neon (High)", description: "Frontier reasoning" },
      { label: "Gemini 4 Argon (Medium)", value: "/model Gemini 4 Argon (Medium)", description: "Balanced reasoning" },
      { label: "Gemini 3.8 Flash", value: "/model Gemini 3.8 Flash", description: "Fast low-latency coding" },
      { label: "Open TUI Picker…", value: "/model", description: "Open interactive model menu in terminal" },
    ];
  }
  if (agentKind === "grok") {
    return [
      { label: "grok-4", value: "/model grok-4", description: "Grok 4 flagship" },
      { label: "grok-build", value: "/model grok-build", description: "Grok Build coding specialist" },
      { label: "grok-4-fast", value: "/model grok-4-fast", description: "High-speed Grok 4" },
      { label: "Open TUI Picker…", value: "/model", description: "Open interactive model menu in terminal" },
    ];
  }
  if (agentKind === "codex") {
    return [
      { label: "GPT-6.2-Sol", value: "/model gpt-6.2-sol", description: "Latest Codex flagship" },
      { label: "GPT-6.2-Astra", value: "/model gpt-6.2-astra", description: "Deep reasoning" },
      { label: "GPT-6.1-Sol", value: "/model gpt-6.1-sol", description: "Stable Codex Sol" },
      { label: "Open TUI Picker…", value: "/model", description: "Open interactive model menu in terminal" },
    ];
  }
  // Default: Claude
  return [
    { label: "Opus", value: "/model opus", description: "Claude Opus (deep reasoning)" },
    { label: "Fable", value: "/model fable", description: "Claude Fable" },
    { label: "Sonnet", value: "/model sonnet", description: "Claude Sonnet (fast & capable)" },
    { label: "Haiku", value: "/model haiku", description: "Claude Haiku (ultra-fast)" },
    { label: "Open TUI Picker…", value: "/model", description: "Open interactive model menu in terminal" },
  ];
}

let cachedDynamicSkills: { ts: number; items: SlashCommandEntry[] } | null = null;

function loadDynamicUserSkills(cwd?: string): SlashCommandEntry[] {
  const now = Date.now();
  if (cachedDynamicSkills && now - cachedDynamicSkills.ts < 15_000 && !cwd) {
    return cachedDynamicSkills.items;
  }

  const discovered = new Map<string, SlashCommandEntry>();

  const parseFrontmatterDescription = (filePath: string): string => {
    try {
      const head = readFileSync(filePath, "utf8").slice(0, 1200);
      const descMatch = head.match(/description:\s*["']?([^\n"']+)["']?/i);
      if (descMatch?.[1]) return descMatch[1].trim().slice(0, 120);
      const lines = head
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("---") && !l.startsWith("#"));
      if (lines[0]) return lines[0].slice(0, 120);
    } catch {}
    return "Custom skill / command";
  };

  // 1. Scan markdown command folders (~/.claude/commands, <cwd>/.claude/commands)
  const cmdDirs = [
    join(HOME, ".claude/commands"),
    ...(cwd ? [join(cwd, ".claude/commands")] : []),
  ];
  for (const dir of cmdDirs) {
    if (!existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir)) {
        if (!entry.endsWith(".md")) continue;
        const name = entry.slice(0, -3);
        if (!name || discovered.has(name)) continue;
        discovered.set(name, {
          command: `/${name}`,
          name,
          description: parseFrontmatterDescription(join(dir, entry)),
          category: "skill",
          agents: ["claude", "antigravity", "grok"],
        });
      }
    } catch {}
  }

  // 2. Scan skill directories (~/.agents/skills, ~/.gemini/skills, ~/.claude/skills, ~/.grok/skills)
  const skillRoots = [
    join(HOME, ".agents/skills"),
    join(HOME, ".gemini/skills"),
    join(HOME, ".gemini/antigravity-cli/builtin/skills"),
    join(HOME, ".claude/skills"),
    join(HOME, ".grok/skills"),
  ];
  for (const root of skillRoots) {
    if (!existsSync(root)) continue;
    try {
      for (const dirName of readdirSync(root)) {
        if (dirName.startsWith(".")) continue;
        const skillMd = join(root, dirName, "SKILL.md");
        if (!existsSync(skillMd)) continue;
        const name = dirName.replace(/_/g, "-");
        if (discovered.has(name)) continue;
        discovered.set(name, {
          command: `/${name}`,
          name,
          description: parseFrontmatterDescription(skillMd),
          category: "skill",
          agents: ["claude", "antigravity", "grok", "codex"],
        });
      }
    } catch {}
  }

  const items = Array.from(discovered.values());
  if (!cwd) {
    cachedDynamicSkills = { ts: now, items };
  }
  return items;
}

function loadSlashMruScores(): Record<string, number> {
  try {
    const mruPath = join(HOME, ".grok/slash-mru.json");
    if (existsSync(mruPath)) {
      const parsed = JSON.parse(readFileSync(mruPath, "utf8"));
      if (parsed && typeof parsed.by_command === "object") {
        return parsed.by_command;
      }
    }
  } catch {}
  return {};
}

export function getSlashCommandCatalog(
  agentKind = "claude",
  cwd?: string,
  dynamicModels?: { id: string; displayName: string; description?: string }[]
): SlashCommandEntry[] {
  const normAgent =
    agentKind === "ag" || agentKind === "agy" || agentKind === "gemini"
      ? "antigravity"
      : agentKind || "claude";

  const mru = loadSlashMruScores();
  const builtins = BUILTIN_SLASH_COMMANDS.filter(
    (cmd) =>
      cmd.agents.includes("all") ||
      cmd.agents.includes(normAgent) ||
      normAgent === "unknown" ||
      normAgent === "shell"
  ).map((cmd) => {
    const clone: SlashCommandEntry = {
      ...cmd,
      mruScore: mru[cmd.name] || 0,
    };
    if (cmd.name === "model") {
      clone.options = getModelOptionsForAgent(normAgent, dynamicModels);
    }
    return clone;
  });

  const builtinNames = new Set(builtins.map((b) => b.name));
  const skills = loadDynamicUserSkills(cwd)
    .filter((s) => !builtinNames.has(s.name))
    .map((s) => ({
      ...s,
      mruScore: mru[s.name] || 0,
    }));

  return [...builtins, ...skills];
}

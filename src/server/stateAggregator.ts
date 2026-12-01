import { existsSync, readFileSync } from "fs";
import { homedir, hostname } from "os";
import { basename, join } from "path";
import { cmuxRpc, isCmuxConnected, resolveCmuxSocketPath } from "./cmuxSocket";
import {
  analyzeScreenText,
  extractLiveStreamFromScreen,
  type AgentStatusTelemetry,
  type DetectedPrompt,
  type LiveStreamState,
} from "./screenAnalyzer";
import { renderGridToAnsiAndPlain } from "./terminalAnsi";
import {
  getLatestAntigravitySessionId,
  loadHookSessions,
  parseTranscriptFile,
  readGrokLiveUpdatesDelta,
  resolveTranscriptPath,
  type ConversationMessage,
  type HookSessionMetadata,
} from "./transcriptEngine";
import { listRecentDirectories, readFilePreview, redactSecrets } from "./workspaceInspector";

export type AgentBrand =
  | "claude"
  | "grok"
  | "codex"
  | "pi"
  | "antigravity"
  | "markdown"
  | "browser"
  | "shell";

export type LifecycleState = "needs_input" | "running" | "unread" | "idle";

export interface OrbitFeedOption {
  id: string;
  label: string;
}

export interface OrbitFeedQuestion {
  id: string;
  prompt: string;
  multiSelect: boolean;
  options: OrbitFeedOption[];
}

export interface OrbitFeedItem {
  id: string;
  requestId?: string;
  workstreamId: string;
  source: string;
  kind: "permissionRequest" | "exitPlan" | "question" | string;
  status: string;
  createdAt?: string;
  cwd?: string;
  surfaceId?: string;
  workspaceId?: string;
  title: string;
  detail: string;
  defaultMode?: string;
  questionMultiSelect: boolean;
  questionOptions: OrbitFeedOption[];
  questions: OrbitFeedQuestion[];
  canResolve: boolean;
  supportsBypass: boolean;
  supportsAlways: boolean;
  supportsAll: boolean;
}

export interface OrbitNotificationItem {
  id: string;
  title: string;
  subtitle?: string;
  body?: string;
  workspaceId?: string;
  surfaceId?: string;
  tabTitle?: string;
  isRead: boolean;
  createdAt?: string;
}

export interface OrbitAgentMessageItem {
  id: string;
  threadId?: string;
  inReplyTo?: string | null;
  senderName: string;
  senderSurfaceId?: string;
  senderWorkspaceId?: string;
  recipientSurfaceId?: string;
  recipientWorkspaceId?: string;
  body: string;
  state: string;
  createdAt?: number;
  deliveredAt?: number | null;
  readAt?: number | null;
}

export interface ProviderEffortOption {
  id: string;
  displayName: string;
  description?: string;
}

export interface ProviderModelInfo {
  id: string;
  displayName: string;
  description?: string;
  defaultEffortId?: string;
  efforts: ProviderEffortOption[];
}

export interface ProviderCatalogEntry {
  provider: "claude" | "codex" | "antigravity" | "grok" | "pi" | "shell";
  label: string;
  icon: string;
  command: string;
  description: string;
  source: "discovered" | "local_settings" | "preset";
  defaultModelId?: string;
  models: ProviderModelInfo[];
}

export interface OrbitHostStatus {
  macDisplayName: string;
  caffeineEnabled: boolean;
  workspaceCount: number;
  terminalFidelity?: string;
}

export interface OrbitSurfaceSummary {
  id: string;
  workspaceId: string;
  title: string;
  kind: "terminal" | "markdown" | "browser" | string;
  filePath?: string | null;
  cwd?: string;
  isFocused: boolean;
  agentKind: AgentBrand;
  sessionId?: string;
  state: LifecycleState;
  agentStateRaw?: string | null;
  hasError?: boolean;
  hasUnread?: boolean;
  hasHumanObligation: boolean;
  obligationSummary?: string;
  lastPreview?: string;
  lastActivityAt?: string | number;
  transcriptPath?: string | null;
}

export interface OrbitWorkspaceSummary {
  id: string;
  title: string;
  cwd: string;
  isPinned: boolean;
  isSelected: boolean;
  unreadCount: number;
  hasUnread: boolean;
  state: LifecycleState;
  customColor?: string | null;
  description?: string | null;
  groupId?: string | null;
  listeningPorts?: number[];
  preview?: string;
  lastActivityAt?: number;
  surfaces: OrbitSurfaceSummary[];
}

export interface OrbitDashboardSnapshot {
  timestamp: string;
  stateHash?: string;
  hostName: string;
  cmuxConnected: boolean;
  cmuxSocketPath?: string;
  hostStatus?: OrbitHostStatus;
  totalWorkspaces: number;
  totalSurfaces: number;
  needsInputCount: number;
  runningCount: number;
  unreadCount: number;
  needsInputWorkspaceCount?: number;
  activeWorkspaceCount?: number;
  unreadNotificationsCount?: number;
  queuedAgentMessagesCount?: number;
  feedItems?: OrbitFeedItem[];
  notifications?: OrbitNotificationItem[];
  agentMessages?: OrbitAgentMessageItem[];
  attentionItems: {
    workspaceId: string;
    workspaceTitle: string;
    surfaceId: string;
    surfaceTitle: string;
    agentKind: AgentBrand;
    state: LifecycleState;
    summary: string;
    sessionId?: string;
    feedRequestId?: string;
    feedKind?: string;
  }[];
  workspaces: OrbitWorkspaceSummary[];
  recentDirectories: { label: string; path: string; name?: string; shortPath?: string; icon?: string; category?: string }[];
}

export interface OrbitSurfaceDetail {
  workspaceId: string;
  surface: OrbitSurfaceSummary;
  modeDefault: "agent" | "markdown" | "terminal" | "browser";
  messages: ConversationMessage[];
  totalMessageCount?: number;
  hasEarlierMessages?: boolean;
  rawTerminalText: string;
  rawTerminalAnsi?: string;
  cleanTerminalText: string;
  liveProseSnippet: string | null;
  liveStream?: LiveStreamState | null;
  streamHash?: string;
  detectedPrompt: DetectedPrompt | null;
  feedItem?: OrbitFeedItem | null;
  telemetry: AgentStatusTelemetry | null;
  detectedFiles: string[];
  markdownDocument?: {
    path: string;
    name: string;
    content: string;
    modifiedAt: string;
  } | null;
  browserInfo?: {
    url: string;
    title: string;
  } | null;
  isAlternateScreen?: boolean;
  hasMouseTracking?: boolean;
}

export interface VaultSessionEntry {
  agent: string;
  session_id: string;
  title: string;
  cwd: string;
  file: string;
  git_branch?: string;
  created?: string;
  modified?: string;
  status?: string;
  resume_command?: string;
}

export function cleanSessionTitle(
  rawTitle: string,
  agent = "",
  cwd = "",
  filePath = ""
): string {
  let text = (rawTitle || "").trim();

  // If Grok session file, extract actual user prompt from chat_history.jsonl
  if (
    agent.toLowerCase() === "grok" &&
    (!text || text.includes("<rules>") || text.startsWith("<")) &&
    filePath &&
    existsSync(filePath)
  ) {
    try {
      const content = readFileSync(filePath, "utf8");
      const lines = content.trim().split("\n");
      for (let i = 1; i < Math.min(lines.length, 15); i++) {
        try {
          const obj = JSON.parse(lines[i]);
          if (obj.type === "user" && Array.isArray(obj.content)) {
            for (const item of obj.content) {
              if (item && typeof item.text === "string" && item.text.includes("<user_query>")) {
                const q = item.text
                  .replace(/^[\s\S]*?<user_query>\s*/, "")
                  .replace(/<\/user_query>[\s\S]*$/, "")
                  .trim();
                if (q) {
                  text = q;
                  break;
                }
              }
            }
          }
        } catch {}
        if (text && !text.startsWith("<rules>")) break;
      }
    } catch {}
  }

  // Strip XML and system prompt wrappers
  text = text
    .replace(/<rules>[\s\S]*?<\/rules>/gi, "")
    .replace(/<user_rules[\s\S]*?<\/user_rules>/gi, "")
    .replace(/<user_rule>[\s\S]*?<\/user_rule>/gi, "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/<system>[\s\S]*?<\/system>/gi, "")
    .replace(/<user_info>[\s\S]*?<\/user_info>/gi, "")
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, "")
    .replace(/<user_query>\s*/gi, "")
    .replace(/<\/user_query>/gi, "")
    .replace(/<USER_REQUEST>\s*/gi, "")
    .replace(/<\/USER_REQUEST>/gi, "")
    .replace(/<[^>]+>/g, " ");

  // Collapse whitespace
  text = text.replace(/\s+/g, " ").trim();

  // Fallback if empty, too short, or default placeholder
  if (!text || text.length < 2 || text === "Untitled chat") {
    const dir = cwd ? basename(cwd) : "workspace";
    return agent ? `${agent.toUpperCase()} session in ${dir}` : "Untitled session";
  }

  // Truncate excessively long titles
  if (text.length > 160) {
    text = text.slice(0, 157) + "…";
  }

  return text;
}

/**
 * Parses a raw `cmux` `feed.list` record into a normalized OrbitFeedItem
 * matching the canonical schema in cmux `feed-tui/index.ts`.
 */
export function parseFeedItem(raw: Record<string, any>): OrbitFeedItem | null {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const workstreamId = typeof raw.workstream_id === "string" ? raw.workstream_id.trim() : "";
  const source = typeof raw.source === "string" ? raw.source.trim() : "";
  const kind = typeof raw.kind === "string" ? raw.kind.trim() : "";
  const status = typeof raw.status === "string" ? raw.status.trim() : "";
  if (!id || !kind || !status) return null;

  const parseOptions = (arr: any): OrbitFeedOption[] => {
    if (!Array.isArray(arr)) return [];
    return arr
      .map((opt) => {
        if (!opt || typeof opt !== "object") return null;
        const oid = typeof opt.id === "string" ? opt.id.trim() : "";
        const label = typeof opt.label === "string" ? opt.label.trim() : "";
        return oid && label ? { id: oid, label } : null;
      })
      .filter((x): x is OrbitFeedOption => Boolean(x));
  };

  const questionOptions = parseOptions(raw.question_options);
  let questions: OrbitFeedQuestion[] = [];
  if (Array.isArray(raw.questions)) {
    questions = raw.questions
      .map((q: any, idx: number) => {
        if (!q || typeof q !== "object") return null;
        const prompt = String(q.prompt || q.question || q.header || "").trim();
        const opts = parseOptions(q.options);
        if (!prompt && opts.length === 0) return null;
        return {
          id: String(q.id || `question-${idx + 1}`),
          prompt: prompt || "Answer the agent question.",
          multiSelect: q.multi_select === true || q.multiSelect === true,
          options: opts,
        };
      })
      .filter((x: any): x is OrbitFeedQuestion => Boolean(x));
  }
  if (questions.length === 0 && kind === "question") {
    questions = [
      {
        id: "question-1",
        prompt: String(raw.question_prompt || raw.title || "Answer the agent question."),
        multiSelect: raw.question_multi_select === true,
        options: questionOptions,
      },
    ];
  }

  let title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : "";
  if (!title) {
    if (kind === "permissionRequest") title = `Permission: ${raw.tool_name || "tool"}`;
    else if (kind === "exitPlan") title = "Review Proposed Plan";
    else if (kind === "question") title = "Agent Question";
    else title = kind;
  }

  let detail = "";
  if (kind === "permissionRequest") {
    const tool = String(raw.tool_name || "tool");
    const inputStr =
      typeof raw.tool_input === "string"
        ? raw.tool_input
        : raw.tool_input
        ? JSON.stringify(raw.tool_input)
        : "";
    detail = inputStr ? `${tool}: ${inputStr}` : tool;
  } else if (kind === "exitPlan") {
    detail = String(raw.plan_summary || raw.plan || "Review the proposed plan.");
  } else if (kind === "question") {
    detail = String(raw.question_prompt || questions[0]?.prompt || "Answer the agent question.");
  } else {
    detail = String(raw.text || raw.reason || raw.cwd || "");
  }

  const requestId = typeof raw.request_id === "string" && raw.request_id.trim() ? raw.request_id.trim() : undefined;
  const canResolve =
    status === "pending" &&
    Boolean(requestId) &&
    ["permissionRequest", "exitPlan", "question"].includes(kind);

  const srcLower = source.toLowerCase();
  const supportsBypass = srcLower === "claude" || srcLower === "claude_code";
  const supportsAlways = srcLower !== "hermes-agent";
  const supportsAll = srcLower !== "hermes-agent";

  return {
    id,
    requestId,
    workstreamId,
    source: source || "agent",
    kind,
    status,
    createdAt: typeof raw.created_at === "string" ? raw.created_at : undefined,
    cwd: typeof raw.cwd === "string" ? raw.cwd : undefined,
    surfaceId: typeof raw.surface_id === "string" ? raw.surface_id : undefined,
    workspaceId: typeof raw.workspace_id === "string" ? raw.workspace_id : undefined,
    title: redactSecrets(title),
    detail: redactSecrets(detail.slice(0, 1200)),
    defaultMode: typeof raw.default_mode === "string" ? raw.default_mode : undefined,
    questionMultiSelect: raw.question_multi_select === true,
    questionOptions,
    questions,
    canResolve,
    supportsBypass,
    supportsAlways,
    supportsAll,
  };
}

/**
 * Queries live provider model catalogs from cmux (`mobile.task.models.list`)
 * and local Antigravity/Grok/Pi settings with 60s caching.
 */
let cachedProviderCatalog: { ts: number; entries: ProviderCatalogEntry[] } | null = null;

function readAntigravityActiveModel(): string {
  try {
    const p = join(homedir(), ".gemini/antigravity-cli/settings.json");
    if (existsSync(p)) {
      const parsed = JSON.parse(readFileSync(p, "utf8"));
      if (parsed && typeof parsed.model === "string" && parsed.model.trim()) {
        return parsed.model.trim();
      }
    }
  } catch {}
  return "Gemini 4 Neon (High)";
}

export async function getProviderCatalog(forceRefresh = false): Promise<ProviderCatalogEntry[]> {
  const now = Date.now();
  if (!forceRefresh && cachedProviderCatalog && now - cachedProviderCatalog.ts < 60_000) {
    return cachedProviderCatalog.entries;
  }

  const [claudeRes, codexRes] = await Promise.all([
    cmuxRpc<any>("mobile.task.models.list", { provider: "claude" }, 2500).catch(() => null),
    cmuxRpc<any>("mobile.task.models.list", { provider: "codex" }, 2500).catch(() => null),
  ]);

  const mapCmuxModels = (rawList: any[]): ProviderModelInfo[] =>
    (Array.isArray(rawList) ? rawList : []).map((m) => ({
      id: String(m.id || ""),
      displayName: String(m.display_name || m.id || ""),
      description: typeof m.description === "string" ? m.description : undefined,
      defaultEffortId: typeof m.default_effort_id === "string" ? m.default_effort_id : undefined,
      efforts: (Array.isArray(m.efforts) ? m.efforts : []).map((e: any) => ({
        id: String(e.id || ""),
        displayName: String(e.display_name || e.id || ""),
        description: typeof e.description === "string" ? e.description : undefined,
      })),
    }));

  const claudeModels = mapCmuxModels(claudeRes?.models);
  const codexModels = mapCmuxModels(codexRes?.models);
  const activeAgyModel = readAntigravityActiveModel();

  const agyBaseModels: ProviderModelInfo[] = [
    {
      id: activeAgyModel,
      displayName: activeAgyModel,
      description: "Active default in ~/.gemini/antigravity-cli/settings.json",
      efforts: [
        { id: "low", displayName: "Low" },
        { id: "medium", displayName: "Medium" },
        { id: "high", displayName: "High" },
      ],
    },
    {
      id: "Gemini 4 Neon (High)",
      displayName: "Gemini 4 Neon (High)",
      description: "Frontier deep reasoning",
      efforts: [
        { id: "low", displayName: "Low" },
        { id: "medium", displayName: "Medium" },
        { id: "high", displayName: "High" },
      ],
    },
    {
      id: "Gemini 4 Argon (Medium)",
      displayName: "Gemini 4 Argon (Medium)",
      description: "Balanced reasoning",
      efforts: [
        { id: "low", displayName: "Low" },
        { id: "medium", displayName: "Medium" },
        { id: "high", displayName: "High" },
      ],
    },
    {
      id: "Gemini 3.8 Flash",
      displayName: "Gemini 3.8 Flash",
      description: "Fast low-latency coding",
      efforts: [
        { id: "low", displayName: "Low" },
        { id: "medium", displayName: "Medium" },
      ],
    },
  ];
  // Deduplicate Antigravity models by id
  const agyModels = agyBaseModels.filter(
    (m, idx, arr) => arr.findIndex((x) => x.id.toLowerCase() === m.id.toLowerCase()) === idx
  );

  const entries: ProviderCatalogEntry[] = [
    {
      provider: "claude",
      label: "Claude Code",
      icon: "✦",
      command: "claude",
      description: "Anthropic agentic CLI",
      source: claudeModels.length > 0 ? "discovered" : "preset",
      defaultModelId: claudeRes?.default_model?.id || claudeModels[0]?.id || "opus",
      models:
        claudeModels.length > 0
          ? claudeModels
          : [
              { id: "opus", displayName: "Opus", efforts: [{ id: "low", displayName: "Low" }, { id: "medium", displayName: "Medium" }, { id: "high", displayName: "High" }, { id: "max", displayName: "Max" }] },
              { id: "fable", displayName: "Fable", efforts: [{ id: "low", displayName: "Low" }, { id: "medium", displayName: "Medium" }, { id: "high", displayName: "High" }] },
              { id: "sonnet", displayName: "Sonnet", efforts: [{ id: "low", displayName: "Low" }, { id: "medium", displayName: "Medium" }, { id: "high", displayName: "High" }] },
              { id: "haiku", displayName: "Haiku", efforts: [{ id: "low", displayName: "Low" }, { id: "medium", displayName: "Medium" }] },
            ],
    },
    {
      provider: "codex",
      label: "OpenAI Codex",
      icon: "⚡",
      command: "codex",
      description: "OpenAI reasoning & coding agent",
      source: codexModels.length > 0 ? "discovered" : "preset",
      defaultModelId: codexRes?.default_model?.id || codexModels[0]?.id || "gpt-6.2-sol",
      models:
        codexModels.length > 0
          ? codexModels
          : [
              { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", efforts: [{ id: "low", displayName: "Low" }, { id: "medium", displayName: "Medium" }, { id: "high", displayName: "High" }, { id: "xhigh", displayName: "Xhigh" }, { id: "max", displayName: "Max" }] },
              { id: "gpt-6.2-astra", displayName: "GPT-6.2-Astra", efforts: [{ id: "low", displayName: "Low" }, { id: "medium", displayName: "Medium" }, { id: "high", displayName: "High" }] },
            ],
    },
    {
      provider: "antigravity",
      label: "Antigravity · Gemini",
      icon: "▲",
      command: "agy",
      description: "Google DeepMind agentic CLI",
      source: "local_settings",
      defaultModelId: activeAgyModel,
      models: agyModels,
    },
    {
      provider: "grok",
      label: "Grok CLI",
      icon: "𝕏",
      command: "grok",
      description: "xAI deep research & code",
      source: "preset",
      defaultModelId: "grok-4",
      models: [
        { id: "grok-4", displayName: "Grok 4", description: "Flagship reasoning", efforts: [] },
        { id: "grok-build", displayName: "Grok Build", description: "Coding specialist", efforts: [] },
        { id: "grok-4-fast", displayName: "Grok 4 Fast", description: "Low-latency", efforts: [] },
      ],
    },
    {
      provider: "pi",
      label: "Pi Agent",
      icon: "π",
      command: "pi",
      description: "Lightweight coding harness",
      source: "preset",
      defaultModelId: "claude-sonnet-5",
      models: [
        { id: "claude-sonnet-5", displayName: "Claude Sonnet 5", efforts: [] },
        { id: "claude-opus-5", displayName: "Claude Opus 5", efforts: [] },
      ],
    },
    {
      provider: "shell",
      label: "Shell",
      icon: ">_",
      command: "",
      description: "Standard zsh terminal",
      source: "preset",
      models: [],
    },
  ];

  cachedProviderCatalog = { ts: now, entries };
  return entries;
}

/**
 * Builds a clean, safe CLI launch command for spawning a provider with an optional model/effort.
 */
export function buildProviderLaunchCommand(
  provider: string,
  model?: string,
  effort?: string,
  rawCommand?: string
): string {
  const cleanRaw = typeof rawCommand === "string" ? rawCommand.replace(/[\r\n\0]+/g, " ").trim() : "";
  const safeModel = typeof model === "string" ? model.replace(/[^a-zA-Z0-9._\-\s()/+]/g, "").trim() : "";
  const safeEffort = typeof effort === "string" ? effort.replace(/[^a-zA-Z0-9_\-]/g, "").trim() : "";
  const p = (provider || "").toLowerCase().trim();

  if (p === "shell") return cleanRaw;
  if (p === "claude") {
    const parts = ["claude"];
    if (safeModel && safeModel !== "default") parts.push("--model", safeModel);
    return parts.join(" ");
  }
  if (p === "codex") {
    const parts = ["codex"];
    if (safeModel && safeModel !== "default") parts.push("-m", safeModel);
    if (safeEffort) parts.push("-c", `model_reasoning_effort=${safeEffort}`);
    return parts.join(" ");
  }
  if (p === "antigravity" || p === "agy" || p === "ag" || p === "gemini") {
    return "agy";
  }
  if (p === "grok") {
    const parts = ["grok"];
    if (safeModel && safeModel !== "default") parts.push("--model", safeModel);
    return parts.join(" ");
  }
  if (p === "pi") {
    const parts = ["pi"];
    if (safeModel && safeModel !== "default") parts.push("--model", safeModel);
    return parts.join(" ");
  }
  return cleanRaw;
}

let cachedVaultSessions: VaultSessionEntry[] = [];
let lastVaultFetchMs = 0;
let vaultRefreshInFlight: Promise<VaultSessionEntry[]> | null = null;

function resolveAntigravityBrainLog(sessionId: string): string | null {
  const home = process.env.HOME || "";
  const fullLog = join(
    home,
    ".gemini/antigravity-cli/brain",
    sessionId,
    ".system_generated/logs/transcript_full.jsonl"
  );
  if (existsSync(fullLog)) return fullLog;
  const compactLog = join(
    home,
    ".gemini/antigravity-cli/brain",
    sessionId,
    ".system_generated/logs/transcript.jsonl"
  );
  if (existsSync(compactLog)) return compactLog;
  return null;
}

const liveSidBySurfaceId = new Map<string, string>();

export async function getVaultSessions(waitIfEmpty = false): Promise<VaultSessionEntry[]> {
  const now = Date.now();
  if (now - lastVaultFetchMs > 60000 && !vaultRefreshInFlight) {
    vaultRefreshInFlight = cmuxRpc<{ sessions: VaultSessionEntry[] }>("vault.sessions", { limit: 120 }, 4500)
      .then((res) => {
        if (res?.sessions) {
          cachedVaultSessions = res.sessions.map((s) => {
            let file = s.file;
            if (s.agent === "antigravity" && s.file?.endsWith("history.jsonl") && s.session_id) {
              const brainLog = resolveAntigravityBrainLog(s.session_id);
              if (brainLog) {
                file = brainLog;
              }
            }
            const cleanTitle = cleanSessionTitle(s.title, s.agent, s.cwd, file);
            return { ...s, file, title: cleanTitle };
          });
          lastVaultFetchMs = Date.now();
        }
        return cachedVaultSessions;
      })
      .catch(() => {
        lastVaultFetchMs = Date.now();
        return cachedVaultSessions;
      })
      .finally(() => {
        vaultRefreshInFlight = null;
      });
  }
  if (waitIfEmpty && cachedVaultSessions.length === 0 && vaultRefreshInFlight) {
    return await vaultRefreshInFlight;
  }
  return cachedVaultSessions;
}

function inferAgentBrand(
  surfaceKind: string,
  title: string,
  explicitKind?: string | null
): AgentBrand {
  if (surfaceKind === "markdown") return "markdown";
  if (surfaceKind === "browser") return "browser";
  const k = (explicitKind || "").toLowerCase().trim();
  if (k.includes("claude")) return "claude";
  if (k.includes("grok")) return "grok";
  if (k.includes("codex")) return "codex";
  if (k === "pi") return "pi";
  if (k.includes("antigravity") || k.includes("gemini") || k === "agy" || k === "ag") return "antigravity";

  const t = (title || "").toLowerCase().trim();
  if (t.endsWith("- grok") || t.includes("grok")) return "grok";
  if (t.startsWith("π") || t.startsWith("pi ") || t === "pi") return "pi";
  if (t.includes("claude") || t.startsWith("✳")) return "claude";
  if (t.includes("codex")) return "codex";
  if (
    t === "ag" ||
    t === "agy" ||
    t === "gemini" ||
    t.startsWith("ag ") ||
    t.startsWith("agy ") ||
    t.startsWith("gemini ") ||
    t.includes("antigravity")
  ) {
    return "antigravity";
  }
  return "shell";
}

function selectBestCurrentAgent(agents?: any[]): any | null {
  if (!Array.isArray(agents) || agents.length === 0) return null;
  const active = agents.filter((a) => String(a?.state || "").toLowerCase() !== "ended");
  const pool = active.length > 0 ? active : agents;
  const score = (a: any) => {
    const s = String(a?.state || "").toLowerCase();
    if (s === "needs_input" || s === "needsinput" || s === "blocked") return 4;
    if (s === "running" || s === "working" || s === "active") return 3;
    if (s === "idle") return 2;
    return 1;
  };
  return [...pool].sort((a, b) => {
    const diff = score(b) - score(a);
    if (diff !== 0) return diff;
    return String(b?.last_activity_at || "").localeCompare(String(a?.last_activity_at || ""));
  })[0];
}

function mapRawState(raw?: string | null): LifecycleState {
  if (!raw) return "idle";
  const s = raw.toLowerCase();
  if (s === "needs_input" || s === "needsinput" || s === "waiting" || s === "blocked") {
    return "needs_input";
  }
  if (s === "running" || s === "working" || s === "active" || s === "streaming") {
    return "running";
  }
  return "idle";
}

let cachedDashboard: { snapshot: OrbitDashboardSnapshot; timestamp: number } | null = null;
let dashboardInFlight: Promise<OrbitDashboardSnapshot> | null = null;

export async function buildDashboardSnapshot(forceRefresh = false): Promise<OrbitDashboardSnapshot> {
  const now = Date.now();
  if (!forceRefresh && cachedDashboard && now - cachedDashboard.timestamp < 900) {
    return cachedDashboard.snapshot;
  }
  if (!forceRefresh && dashboardInFlight) {
    return await dashboardInFlight;
  }

  dashboardInFlight = (async () => {
    try {
      const snapshot = await _buildDashboardSnapshotInternal();
      cachedDashboard = { snapshot, timestamp: Date.now() };
      return snapshot;
    } finally {
      dashboardInFlight = null;
    }
  })();

  return await dashboardInFlight;
}

async function _buildDashboardSnapshotInternal(): Promise<OrbitDashboardSnapshot> {
  const [
    mobileWsRes,
    currentRes,
    vaultSessions,
    feedRes,
    notifRes,
    agentMsgRes,
    hostStatusRes,
    caffeineRes,
    wsListRes,
  ] = await Promise.all([
    cmuxRpc<any>("mobile.workspace.list", {}, 3000).catch(() => null),
    cmuxRpc<any>("current.list", {}, 3000).catch(() => null),
    getVaultSessions(false),
    cmuxRpc<any>("feed.list", { pending_only: true }, 2000).catch(() => null),
    cmuxRpc<any>("notification.list", {}, 2000).catch(() => null),
    cmuxRpc<any>("agent.message.list", { limit: 30 }, 2000).catch(() => null),
    cmuxRpc<any>("mobile.host.status", {}, 1500).catch(() => null),
    cmuxRpc<any>("caffeine.status", {}, 1500).catch(() => null),
    cmuxRpc<any>("workspace.list", {}, 2000).catch(() => null),
  ]);

  const cmuxOnline = isCmuxConnected();

  // If cmux is unreachable or restarting, preserve existing cached workspaces
  if (!mobileWsRes && cachedDashboard?.snapshot?.workspaces?.length) {
    return {
      ...cachedDashboard.snapshot,
      timestamp: new Date().toISOString(),
      cmuxConnected: false,
      cmuxSocketPath: resolveCmuxSocketPath(),
    };
  }

  // Parse native cmux Feed items (pending actionable permissions/questions/plans)
  const feedItems: OrbitFeedItem[] = (Array.isArray(feedRes?.items) ? feedRes.items : [])
    .map(parseFeedItem)
    .filter((item: OrbitFeedItem | null): item is OrbitFeedItem => Boolean(item && item.canResolve));

  const feedBySurface = new Map<string, OrbitFeedItem>();
  for (const fi of feedItems) {
    if (fi.surfaceId && !feedBySurface.has(fi.surfaceId)) {
      feedBySurface.set(fi.surfaceId, fi);
    }
  }

  // Parse notifications
  const rawNotifs: any[] = Array.isArray(notifRes?.notifications)
    ? notifRes.notifications
    : Array.isArray(notifRes?.items)
    ? notifRes.items
    : [];
  const notifications: OrbitNotificationItem[] = rawNotifs.slice(0, 30).map((n) => ({
    id: String(n.id || ""),
    title: String(n.title || "Notification"),
    subtitle: typeof n.subtitle === "string" ? n.subtitle : undefined,
    body: typeof n.body === "string" ? redactSecrets(n.body) : undefined,
    workspaceId: typeof n.workspace_id === "string" ? n.workspace_id : undefined,
    surfaceId: typeof n.surface_id === "string" ? n.surface_id : undefined,
    tabTitle: typeof n.tab_title === "string" ? n.tab_title : undefined,
    isRead: Boolean(n.is_read),
    createdAt: typeof n.created_at === "string" ? n.created_at : undefined,
  }));

  // Parse inter-agent messages
  const rawAgentMsgs: any[] = Array.isArray(agentMsgRes?.messages) ? agentMsgRes.messages : [];
  const agentMessages: OrbitAgentMessageItem[] = rawAgentMsgs.slice(0, 30).map((m) => ({
    id: String(m.id || ""),
    threadId: typeof m.thread_id === "string" ? m.thread_id : undefined,
    inReplyTo: typeof m.in_reply_to === "string" ? m.in_reply_to : null,
    senderName: String(m.sender_name || "Agent"),
    senderSurfaceId: typeof m.sender_surface_id === "string" ? m.sender_surface_id : undefined,
    senderWorkspaceId: typeof m.sender_workspace_id === "string" ? m.sender_workspace_id : undefined,
    recipientSurfaceId: typeof m.recipient_surface_id === "string" ? m.recipient_surface_id : undefined,
    recipientWorkspaceId: typeof m.recipient_workspace_id === "string" ? m.recipient_workspace_id : undefined,
    body: redactSecrets(String(m.body || "")),
    state: String(m.state || "queued"),
    createdAt: typeof m.created_at === "number" ? m.created_at : undefined,
    deliveredAt: typeof m.delivered_at === "number" ? m.delivered_at : null,
    readAt: typeof m.read_at === "number" ? m.read_at : null,
  }));

  // Index extra workspace metadata from workspace.list (listening_ports, etc.)
  const extraWsMeta = new Map<string, any>();
  for (const w of wsListRes?.workspaces || []) {
    if (w?.id) extraWsMeta.set(w.id, w);
  }

  const { bySurfaceId } = loadHookSessions();
  const vaultFileMap = new Map<string, string>();
  for (const vs of vaultSessions) {
    if (vs.session_id && vs.file) {
      if (vs.file.endsWith("history.jsonl")) {
        const agyBrainLog = resolveAntigravityBrainLog(vs.session_id);
        if (agyBrainLog) {
          vaultFileMap.set(vs.session_id, agyBrainLog);
          continue;
        }
      } else {
        vaultFileMap.set(vs.session_id, vs.file);
      }
    }
  }

  // Index current.list items by panel_id (surface_id)
  const currentBySurface = new Map<string, any>();
  if (currentRes?.items && Array.isArray(currentRes.items)) {
    for (const item of currentRes.items) {
      const projections = item.projections || [];
      for (const proj of projections) {
        if (proj.panel_id) currentBySurface.set(proj.panel_id, item);
        if (proj.stable_surface_id) currentBySurface.set(proj.stable_surface_id, item);
      }
    }
  }

  const rawWorkspaces: any[] = mobileWsRes?.workspaces || [];
  const workspaces: OrbitWorkspaceSummary[] = [];
  const attentionItems: OrbitDashboardSnapshot["attentionItems"] = [];

  for (const rw of rawWorkspaces) {
    const wsId = rw.id;
    const wsTitle = rw.title || "Workspace";
    const wsCwd = rw.current_directory || "";
    const extraMeta = extraWsMeta.get(wsId);
    const terminalsById = new Map<string, any>();
    for (const term of rw.terminals || []) {
      terminalsById.set(term.id, term);
    }

    const surfaces: OrbitSurfaceSummary[] = [];
    for (const rs of rw.surfaces || []) {
      const surfId = rs.surface_id;
      const termInfo = terminalsById.get(surfId);
      const currItem = currentBySurface.get(surfId);
      const hookMeta: HookSessionMetadata | undefined = bySurfaceId.get(surfId);
      const surfFeedItem = feedBySurface.get(surfId);

      const currAgent = selectBestCurrentAgent(currItem?.agents);
      const explicitAgentKind =
        currAgent?.kind || hookMeta?.agentKind || termInfo?.agent_source || null;

      const agentKind = inferAgentBrand(rs.kind || "terminal", rs.title || "", explicitAgentKind);
      const surfCwd = currItem?.cwd || termInfo?.current_directory || hookMeta?.cwd || wsCwd;
      let sessionId =
        liveSidBySurfaceId.get(surfId) || currAgent?.session_id || hookMeta?.sessionId;
      if (!sessionId && agentKind === "antigravity") {
        sessionId = getLatestAntigravitySessionId(surfCwd) || undefined;
      }

      // Determine lifecycle state
      const obligations: any[] = currItem?.possible_human_obligations || [];
      const hasHumanObligation = obligations.length > 0 || Boolean(surfFeedItem);
      const attentionList: any[] = currItem?.attention || [];
      const hasSurfaceUnread = attentionList.some((a) => a.kind === "unread");

      let state: LifecycleState = "idle";
      const currState = mapRawState(currAgent?.state);
      const hookState = hookMeta ? mapRawState(hookMeta.lifecycle) : null;
      const rawTermState = String(termInfo?.agent_state || "").toLowerCase();
      const hasError = rawTermState.includes("error");
      const termState: LifecycleState =
        rawTermState === "running" || rawTermState === "working" ? "running" : "idle";

      if (hasHumanObligation || currState === "needs_input" || hookState === "needs_input") {
        state = "needs_input";
      } else if (hookState === "idle") {
        state = hasSurfaceUnread ? "unread" : "idle";
      } else if (currState === "running" || hookState === "running" || termState === "running") {
        state = "running";
      } else if (hasSurfaceUnread) {
        state = "unread";
      }

      const obligationSummary =
        surfFeedItem?.title ||
        obligations[0]?.summary ||
        obligations[0]?.reason ||
        hookMeta?.lastBody ||
        hookMeta?.lastSubtitle ||
        (rs.is_focused && hasHumanObligation ? rw.preview : undefined) ||
        undefined;

      const lastPreview =
        hookMeta?.lastBody ||
        hookMeta?.lastSubtitle ||
        (rs.is_focused ? rw.preview : undefined) ||
        undefined;

      let transcriptPath = sessionId
        ? resolveTranscriptPath(sessionId, agentKind, vaultFileMap, hookMeta)
        : null;
      if (!transcriptPath && hookMeta?.sessionId && hookMeta.sessionId !== sessionId) {
        transcriptPath = resolveTranscriptPath(hookMeta.sessionId, agentKind, vaultFileMap, hookMeta);
        if (transcriptPath) {
          sessionId = hookMeta.sessionId;
        }
      }

      const surfSummary: OrbitSurfaceSummary = {
        id: surfId,
        workspaceId: wsId,
        title: rs.title || "Terminal",
        kind: rs.kind || "terminal",
        filePath: rs.file_path || null,
        cwd: surfCwd,
        isFocused: Boolean(rs.is_focused),
        agentKind,
        sessionId,
        state,
        agentStateRaw: termInfo?.agent_state || null,
        hasError,
        hasUnread: hasSurfaceUnread,
        hasHumanObligation,
        obligationSummary,
        lastPreview,
        lastActivityAt: currAgent?.last_activity_at || hookMeta?.updatedAt || rw.last_activity_at,
        transcriptPath,
      };

      surfaces.push(surfSummary);

      if (state === "needs_input" || state === "running") {
        attentionItems.push({
          workspaceId: wsId,
          workspaceTitle: wsTitle,
          surfaceId: surfId,
          surfaceTitle: surfSummary.title,
          agentKind,
          state,
          summary:
            surfSummary.obligationSummary ||
            surfSummary.lastPreview ||
            (state === "needs_input" ? "Waiting for your input or approval" : "Agent actively working"),
          sessionId,
          feedRequestId: surfFeedItem?.requestId,
          feedKind: surfFeedItem?.kind,
        });
      }
    }

    // Compute aggregate workspace state
    let wsState: LifecycleState = "idle";
    if (surfaces.some((s) => s.state === "needs_input")) {
      wsState = "needs_input";
    } else if (surfaces.some((s) => s.state === "running")) {
      wsState = "running";
    } else if (rw.has_unread || (rw.unread_count || 0) > 0 || surfaces.some((s) => s.state === "unread")) {
      wsState = "unread";
    }

    workspaces.push({
      id: wsId,
      title: wsTitle,
      cwd: wsCwd,
      isPinned: Boolean(rw.is_pinned),
      isSelected: Boolean(rw.is_selected),
      unreadCount: rw.unread_count || 0,
      hasUnread: Boolean(rw.has_unread),
      state: wsState,
      customColor: rw.custom_color || extraMeta?.custom_color || null,
      description: rw.description || extraMeta?.description || null,
      groupId: rw.group_id || null,
      listeningPorts: Array.isArray(extraMeta?.listening_ports) ? extraMeta.listening_ports : [],
      preview: rw.preview || surfaces.find((s) => s.lastPreview)?.lastPreview || "",
      lastActivityAt: rw.last_activity_at,
      surfaces,
    });
  }

  // Sort attentionItems: needs_input first, then running
  attentionItems.sort((a, b) => {
    if (a.state === "needs_input" && b.state !== "needs_input") return -1;
    if (a.state !== "needs_input" && b.state === "needs_input") return 1;
    return 0;
  });

  const totalSurfaces = workspaces.reduce((acc, w) => acc + w.surfaces.length, 0);
  const needsInputCount = workspaces.reduce(
    (acc, w) => acc + w.surfaces.filter((s) => s.state === "needs_input").length,
    0
  );
  const runningCount = workspaces.reduce(
    (acc, w) => acc + w.surfaces.filter((s) => s.state === "running").length,
    0
  );
  const unreadCount = workspaces.filter((w) => w.hasUnread || w.unreadCount > 0 || w.state === "unread").length;
  const needsInputWorkspaceCount = workspaces.filter((w) => w.state === "needs_input").length;
  const activeWorkspaceCount = workspaces.filter(
    (w) => w.state === "running" || w.state === "unread" || w.hasUnread
  ).length;
  const unreadNotificationsCount = notifications.filter((n) => !n.isRead).length;
  const queuedAgentMessagesCount = agentMessages.filter((m) => m.state === "queued" || !m.readAt).length;

  const hostStatus: OrbitHostStatus = {
    macDisplayName: hostStatusRes?.mac_display_name || hostname() || "Mac Host",
    caffeineEnabled: Boolean(caffeineRes?.enabled),
    workspaceCount: hostStatusRes?.workspace_count ?? workspaces.length,
    terminalFidelity: hostStatusRes?.terminal_fidelity,
  };

  const stateHash = [
    workspaces.length,
    totalSurfaces,
    needsInputCount,
    runningCount,
    unreadCount,
    feedItems.length,
    unreadNotificationsCount,
    queuedAgentMessagesCount,
    hostStatus.caffeineEnabled ? 1 : 0,
    attentionItems.map((a) => `${a.surfaceId}:${a.state}`).join(","),
    workspaces.map((w) => `${w.id}:${w.state}:${w.unreadCount}:${w.isPinned ? 1 : 0}`).join(","),
  ].join("|");

  const snapshot: OrbitDashboardSnapshot = {
    timestamp: new Date().toISOString(),
    stateHash,
    hostName: hostStatus.macDisplayName,
    cmuxConnected: cmuxOnline,
    cmuxSocketPath: resolveCmuxSocketPath(),
    hostStatus,
    totalWorkspaces: workspaces.length,
    totalSurfaces,
    needsInputCount,
    runningCount,
    unreadCount,
    needsInputWorkspaceCount,
    activeWorkspaceCount,
    unreadNotificationsCount,
    queuedAgentMessagesCount,
    feedItems,
    notifications,
    agentMessages,
    attentionItems,
    workspaces,
    recentDirectories: listRecentDirectories(workspaces.map((w) => w.cwd)),
  };

  cachedDashboardSnapshot = snapshot;
  cachedDashboardTimestamp = Date.now();
  return snapshot;
}

let cachedDashboardSnapshot: OrbitDashboardSnapshot | null = null;
let cachedDashboardTimestamp = 0;

export function invalidateDashboardCache(): void {
  cachedDashboard = null;
  cachedDashboardTimestamp = 0;
}

export function resetStateCachesForTests(): void {
  cachedDashboard = null;
  dashboardInFlight = null;
  cachedDashboardSnapshot = null;
  cachedDashboardTimestamp = 0;
  liveSidBySurfaceId.clear();
  cachedVaultSessions = [];
  lastVaultFetchMs = 0;
  vaultRefreshInFlight = null;
  cachedProviderCatalog = null;
}

const FULL_UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

/**
 * Computes a fast, comprehensive hash of an OrbitSurfaceDetail covering surface state,
 * message contents/thinking/tool outputs, live streaming deltas, terminal output, and prompts.
 * Guarantees that WebSocket push diffing never misses an in-place merged response or thinking update.
 */
export function computeSurfaceDetailHash(detail: OrbitSurfaceDetail): string {
  const msgs = detail.messages || [];
  const tailMsgs = msgs.slice(-3).map((m) => ({
    id: m.id,
    role: m.role,
    text: m.text || "",
    thinking: m.thinking || "",
    tools: (m.toolCalls || []).map((tc) => `${tc.id}:${tc.status || ""}:${tc.summary || ""}:${tc.output?.length || 0}`),
  }));
  const payload = JSON.stringify({
    sid: detail.surface.id,
    state: detail.surface.state,
    sessionId: detail.surface.sessionId || "",
    transcriptPath: detail.surface.transcriptPath || "",
    msgCount: msgs.length,
    totalCount: detail.totalMessageCount || 0,
    tailMsgs,
    liveStream: detail.liveStream || null,
    liveProse: detail.liveProseSnippet || "",
    rawTermHash: Bun.hash(detail.rawTerminalText || "").toString(36),
    prompt: detail.detectedPrompt
      ? `${detail.detectedPrompt.kind}:${detail.detectedPrompt.title}:${detail.detectedPrompt.options?.length || 0}`
      : "",
    feed: detail.feedItem ? `${detail.feedItem.id}:${detail.feedItem.status}` : "",
    browser: detail.browserInfo?.url || "",
    docMod: detail.markdownDocument?.modifiedAt || "",
  });
  return Bun.hash(payload).toString(36);
}

/**
 * Loads full detail for a specific surface (structured agent conversation + live screen analysis + markdown/browser if applicable).
 */
export async function getSurfaceDetail(
  workspaceId: string,
  surfaceId: string,
  limitMessages = 40
): Promise<OrbitSurfaceDetail> {
  let snapshot = cachedDashboardSnapshot;
  if (!snapshot || Date.now() - cachedDashboardTimestamp > 2500) {
    snapshot = await buildDashboardSnapshot();
  }
  const ws =
    snapshot.workspaces.find((w) => w.id === workspaceId) ||
    snapshot.workspaces.find((w) => w.surfaces.some((s) => s.id === surfaceId));
  const rawSurf = ws?.surfaces.find((s) => s.id === surfaceId);

  if (!ws || !rawSurf) {
    throw new Error(`Surface ${surfaceId} not found`);
  }

  // Clone surface summary so per-request enrichment never mutates shared dashboard cache
  const surf: OrbitSurfaceSummary = { ...rawSurf };

  // Case 1: Native Markdown viewer surface
  if (surf.kind === "markdown" && surf.filePath) {
    const preview = readFilePreview(surf.filePath, surf.cwd);
    return {
      workspaceId: ws.id,
      surface: surf,
      modeDefault: "markdown",
      messages: [],
      totalMessageCount: 0,
      hasEarlierMessages: false,
      rawTerminalText: "",
      cleanTerminalText: "",
      liveProseSnippet: null,
      detectedPrompt: null,
      feedItem: null,
      telemetry: null,
      detectedFiles: [surf.filePath],
      markdownDocument: {
        path: preview.path,
        name: preview.name,
        content: preview.content,
        modifiedAt: preview.modifiedAt,
      },
      browserInfo: null,
    };
  }

  // Case 2: Native Browser surface
  if (surf.kind === "browser") {
    const [urlRes, titleRes] = await Promise.all([
      cmuxRpc<any>("browser.url.get", { workspace_id: ws.id, surface_id: surf.id }, 1500).catch(() => null),
      cmuxRpc<any>("browser.get.title", { workspace_id: ws.id, surface_id: surf.id }, 1500).catch(() => null),
    ]);
    return {
      workspaceId: ws.id,
      surface: surf,
      modeDefault: "browser",
      messages: [],
      totalMessageCount: 0,
      hasEarlierMessages: false,
      rawTerminalText: "",
      cleanTerminalText: "",
      liveProseSnippet: null,
      detectedPrompt: null,
      feedItem: null,
      telemetry: null,
      detectedFiles: [],
      markdownDocument: null,
      browserInfo: {
        url: String(urlRes?.url || urlRes?.value || ""),
        title: String(titleRes?.title || titleRes?.value || surf.title || "Browser"),
      },
    };
  }

  // Case 3: Terminal / Agent surface
  let rawTerminalText = "";
  let rawTerminalAnsi = "";
  let isAlternateScreen = false;
  let hasMouseTracking = false;

  try {
    const replayRes = await cmuxRpc<{ render_grid?: any }>(
      "terminal.replay",
      { surface_id: surf.id },
      2500
    );
    if (replayRes?.render_grid) {
      isAlternateScreen = replayRes.render_grid.active_screen === "alternate";
      hasMouseTracking =
        Array.isArray(replayRes.render_grid.modes) &&
        replayRes.render_grid.modes.some(
          (m: any) =>
            !m.ansi &&
            (m.code === 1000 || m.code === 1002 || m.code === 1003 || m.code === 1006) &&
            m.on
        );
      const result = renderGridToAnsiAndPlain(replayRes.render_grid, 180);
      rawTerminalAnsi = result.ansi;
      if (result.plainText) {
        rawTerminalText = result.plainText;
      }
    }
  } catch {
    // Ignore and fall back to surface.read_text
  }

  if (!rawTerminalText) {
    try {
      const readRes = await cmuxRpc<{ text: string }>(
        "surface.read_text",
        {
          workspace_id: ws.id,
          surface_id: surf.id,
          lines: 140,
          scrollback: true,
        },
        3000
      );
      rawTerminalText = readRes?.text || "";
    } catch {
      rawTerminalText = "";
    }
  }

  if (!rawTerminalAnsi && rawTerminalText) {
    rawTerminalAnsi = rawTerminalText.replace(/\n/g, "\r\n");
  }

  const analysis = analyzeScreenText(rawTerminalText);

  const rawScrapedSid = analysis.telemetry?.sessionId;
  const scrapedSid = rawScrapedSid && FULL_UUID_RE.test(rawScrapedSid) ? rawScrapedSid : undefined;

  const vaultSessions = await getVaultSessions(false);
  const vaultFileMap = new Map<string, string>();
  for (const vs of vaultSessions) {
    if (vs.session_id && vs.file) {
      if (vs.file.endsWith("history.jsonl")) {
        const agyBrainLog = resolveAntigravityBrainLog(vs.session_id);
        if (agyBrainLog) {
          vaultFileMap.set(vs.session_id, agyBrainLog);
          continue;
        }
      } else {
        vaultFileMap.set(vs.session_id, vs.file);
      }
    }
  }
  const { bySessionId, bySurfaceId } = loadHookSessions();
  const surfaceHookMeta = bySurfaceId.get(surf.id);

  // Discover fresh session IDs immediately (e.g. brand new session or newly started turn)
  let effectiveSessionId = scrapedSid || surfaceHookMeta?.sessionId || surf.sessionId;
  if (!effectiveSessionId && surf.agentKind === "antigravity" && surf.cwd) {
    effectiveSessionId = getLatestAntigravitySessionId(surf.cwd) || undefined;
  }

  const hookMeta =
    (effectiveSessionId ? bySessionId.get(effectiveSessionId) : undefined) ||
    surfaceHookMeta;

  let transcriptPath = surf.transcriptPath || null;
  const sidChanged = Boolean(effectiveSessionId && effectiveSessionId !== surf.sessionId);
  if ((!transcriptPath || sidChanged) && effectiveSessionId) {
    const resolved = resolveTranscriptPath(
      effectiveSessionId,
      surf.agentKind,
      vaultFileMap,
      hookMeta
    );
    // Never wipe a valid existing transcriptPath with null if a scraped SID failed to resolve
    if (resolved) {
      transcriptPath = resolved;
      surf.transcriptPath = resolved;
      surf.sessionId = effectiveSessionId;
      if (scrapedSid && effectiveSessionId === scrapedSid) {
        liveSidBySurfaceId.set(surf.id, scrapedSid);
      }
    } else if (!transcriptPath && effectiveSessionId) {
      surf.sessionId = effectiveSessionId;
    }
  }

  // Match any pending native cmux Feed item for this surface or cwd
  const matchedFeedItem =
    (snapshot.feedItems || []).find(
      (fi) =>
        fi.canResolve &&
        (fi.surfaceId === surf.id ||
          (effectiveSessionId && fi.workstreamId.includes(Buffer.from(effectiveSessionId).toString("base64"))) ||
          (fi.cwd && surf.cwd && fi.cwd === surf.cwd && fi.source.toLowerCase().includes(surf.agentKind)))
    ) || null;

  // Reflect fresher hook lifecycle right away instead of waiting for 2.5s dashboard cache
  if (hookMeta?.lifecycle === "running" && surf.state === "idle") {
    surf.state = "running";
  } else if (hookMeta?.lifecycle === "needs_input") {
    surf.state = "needs_input";
  } else if (
    hookMeta?.lifecycle === "idle" &&
    surf.state === "running" &&
    !matchedFeedItem &&
    analysis.prompt?.kind !== "busy"
  ) {
    surf.state = "idle";
  }

  // Upgrade prompt state if native feed item or screenAnalyzer detected an interactive prompt
  if (matchedFeedItem) {
    surf.state = "needs_input";
  } else if (
    analysis.prompt &&
    (analysis.prompt.kind === "numbered" || analysis.prompt.kind === "binary")
  ) {
    surf.state = "needs_input";
  } else if (analysis.prompt && analysis.prompt.kind === "busy") {
    surf.state = "running";
  }

  const clampedLimit = Math.min(300, Math.max(20, limitMessages || 40));
  const allMessages = transcriptPath
    ? parseTranscriptFile(transcriptPath, surf.agentKind, 300)
    : [];
  const totalMessageCount = allMessages.length;
  const messages = allMessages.slice(-clampedLimit);
  const hasEarlierMessages = totalMessageCount > messages.length;

  // If no JSONL messages were found but hookMeta has a lastBody summary, synthesize an initial card
  if (messages.length === 0 && hookMeta?.lastBody) {
    messages.push({
      id: `hook-${surf.id}`,
      role: "assistant",
      text: hookMeta.lastBody,
      toolCalls: [],
    });
  }

  // Extract real-time streaming state (thinking, response delta, active tool) from PTY + Grok updates.jsonl
  const lastMsg = messages[messages.length - 1];
  const lastAssistantMsg = lastMsg?.role === "assistant" ? lastMsg : null;
  const grokDelta =
    surf.agentKind === "grok" && transcriptPath
      ? readGrokLiveUpdatesDelta(transcriptPath)
      : null;

  const ptyStream = extractLiveStreamFromScreen(
    analysis.cleanLines,
    analysis.prompt,
    grokDelta?.isActive ? "running" : surf.state,
    lastAssistantMsg
  );

  let liveStream: LiveStreamState = ptyStream;
  if (grokDelta?.isActive) {
    const mergedThinking = grokDelta.thinking || ptyStream.thinking;
    const mergedText = grokDelta.text || ptyStream.text;
    const mergedTool = grokDelta.activeTool || ptyStream.activeTool;
    liveStream = {
      isStreaming: true,
      phase: mergedText ? "responding" : mergedThinking ? "thinking" : mergedTool ? "tooling" : "working",
      statusText: ptyStream.statusText || (mergedText ? "Responding…" : mergedThinking ? "Thinking…" : "Working…"),
      thinking: mergedThinking ? redactSecrets(mergedThinking) : undefined,
      text: mergedText ? redactSecrets(mergedText) : undefined,
      activeTool: mergedTool ? redactSecrets(mergedTool) : undefined,
      source: ptyStream.text || ptyStream.thinking ? "both" : "transcript",
    };
  } else if (ptyStream.isStreaming) {
    liveStream = {
      ...ptyStream,
      statusText: ptyStream.statusText ? redactSecrets(ptyStream.statusText) : undefined,
      thinking: ptyStream.thinking ? redactSecrets(ptyStream.thinking) : undefined,
      text: ptyStream.text ? redactSecrets(ptyStream.text) : undefined,
      activeTool: ptyStream.activeTool ? redactSecrets(ptyStream.activeTool) : undefined,
    };
  }

  if (liveStream.isStreaming && surf.state !== "needs_input") {
    surf.state = "running";
  }

  const modeDefault: "agent" | "markdown" | "terminal" =
    surf.agentKind !== "shell" || messages.length > 0 ? "agent" : "terminal";

  const isSurfaceRunning = surf.state === "running";
  const sanitizedMessages = messages.map((m, idx) => {
    const isLast = idx === messages.length - 1;
    return {
      ...m,
      text: redactSecrets(m.text),
      thinking: m.thinking ? redactSecrets(m.thinking) : undefined,
      toolCalls: m.toolCalls.map((tc) => ({
        ...tc,
        status: !isSurfaceRunning && isLast && tc.status === "running" ? "done" : tc.status,
        input: tc.input ? redactSecrets(tc.input) : undefined,
        output: tc.output ? redactSecrets(tc.output) : undefined,
      })),
    };
  });

  const detail: OrbitSurfaceDetail = {
    workspaceId: ws.id,
    surface: surf,
    modeDefault,
    messages: sanitizedMessages,
    totalMessageCount,
    hasEarlierMessages,
    rawTerminalText: redactSecrets(rawTerminalText),
    rawTerminalAnsi: redactSecrets(rawTerminalAnsi),
    cleanTerminalText: redactSecrets(analysis.cleanLines.join("\n")),
    liveProseSnippet: analysis.liveProseSnippet ? redactSecrets(analysis.liveProseSnippet) : null,
    liveStream,
    detectedPrompt: analysis.prompt,
    feedItem: matchedFeedItem,
    telemetry: analysis.telemetry,
    detectedFiles: analysis.detectedFiles,
    markdownDocument: null,
    browserInfo: null,
    isAlternateScreen,
    hasMouseTracking,
  };
  detail.streamHash = computeSurfaceDetailHash(detail);
  return detail;
}

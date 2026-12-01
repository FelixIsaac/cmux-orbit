import { existsSync, readdirSync, readFileSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ToolCallItem {
  id: string;
  name: string;
  summary: string;
  input?: string;
  output?: string;
  status?: "done" | "running" | "error";
}

export interface ConversationMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  thinking?: string;
  toolCalls: ToolCallItem[];
  timestamp?: string;
  model?: string;
}

export interface HookSessionMetadata {
  agentKind: "claude" | "grok" | "codex" | "pi" | "antigravity" | "unknown";
  sessionId: string;
  surfaceId?: string;
  workspaceId?: string;
  cwd?: string;
  lifecycle: "running" | "idle" | "needs_input" | "unknown";
  lastBody?: string;
  lastSubtitle?: string;
  transcriptPath?: string;
  updatedAt?: number;
}

const HOME = homedir();
const CMUXTERM_DIR = join(HOME, ".cmuxterm");

function normalizeLifecycle(raw?: string | null): "running" | "idle" | "needs_input" | "unknown" {
  if (!raw) return "unknown";
  const l = raw.toLowerCase();
  if (l === "running" || l === "working" || l === "active") return "running";
  if (l === "needsinput" || l === "needs_input" || l === "waiting" || l === "blocked") return "needs_input";
  if (l === "idle" || l === "completed" || l === "done" || l === "stopped") return "idle";
  return "unknown";
}

function normalizeHookRecordLifecycle(raw: any): "running" | "idle" | "needs_input" | "unknown" {
  if (!raw || typeof raw !== "object") return "unknown";
  const eventName = String(raw.hookEventName || "");
  const notifStatus = String(raw.lastNotificationStatus || "").toLowerCase();
  const runtimeStatus = String(raw.runtimeStatus || "").toLowerCase();
  const lifecycleRaw = String(raw.agentLifecycle || "");
  const lastBody = String(raw.lastBody || "").toLowerCase();
  const lastSubtitle = String(raw.lastSubtitle || "").toLowerCase();

  if (notifStatus === "needs_input" || notifStatus === "permission" || lifecycleRaw === "needsInput" || lifecycleRaw === "needs_input") {
    return "needs_input";
  }

  // If the hook explicitly recorded that the turn stopped, ended, or settled into idle at prompt
  if (
    eventName === "Stop" ||
    eventName === "SessionEnd" ||
    raw.turnSettled === true ||
    notifStatus === "idle" ||
    runtimeStatus === "idle" ||
    (eventName === "Notification" && (lastSubtitle === "waiting" || lastBody.includes("waiting for your next prompt")))
  ) {
    return "idle";
  }

  if (lifecycleRaw === "backgroundWorkPending") {
    return raw.turnSettled ? "idle" : "running";
  }

  return normalizeLifecycle(raw.agentLifecycle || raw.runtimeStatus);
}

/**
 * Loads all hook session registries from ~/.cmuxterm/*-hook-sessions.json
 * and indexes them by surfaceId and sessionId.
 */
export function loadHookSessions(): {
  bySurfaceId: Map<string, HookSessionMetadata>;
  bySessionId: Map<string, HookSessionMetadata>;
} {
  const bySurfaceId = new Map<string, HookSessionMetadata>();
  const bySessionId = new Map<string, HookSessionMetadata>();

  const files: { file: string; kind: HookSessionMetadata["agentKind"] }[] = [
    { file: "claude-hook-sessions.json", kind: "claude" },
    { file: "grok-hook-sessions.json", kind: "grok" },
    { file: "codex-hook-sessions.json", kind: "codex" },
    { file: "pi-hook-sessions.json", kind: "pi" },
    { file: "antigravity-hook-sessions.json", kind: "antigravity" },
  ];

  for (const { file, kind } of files) {
    const fullPath = join(CMUXTERM_DIR, file);
    if (!existsSync(fullPath)) continue;
    try {
      const data = JSON.parse(readFileSync(fullPath, "utf8"));
      const sessions = data?.sessions || {};
      const activeBySurface = data?.activeSessionsBySurface || {};

      for (const [sid, raw] of Object.entries<any>(sessions)) {
        const meta: HookSessionMetadata = {
          agentKind: kind,
          sessionId: raw.sessionId || sid,
          surfaceId: raw.surfaceId,
          workspaceId: raw.workspaceId,
          cwd: raw.cwd || raw.launchCommand?.workingDirectory,
          lifecycle: normalizeHookRecordLifecycle(raw),
          lastBody: typeof raw.lastBody === "string" ? raw.lastBody : undefined,
          lastSubtitle: typeof raw.lastSubtitle === "string" ? raw.lastSubtitle : undefined,
          transcriptPath: typeof raw.transcriptPath === "string" ? raw.transcriptPath : undefined,
          updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
        };

        bySessionId.set(meta.sessionId, meta);
        if (meta.surfaceId) {
          const prev = bySurfaceId.get(meta.surfaceId);
          if (!prev || (meta.updatedAt || 0) >= (prev.updatedAt || 0)) {
            bySurfaceId.set(meta.surfaceId, meta);
          }
        }
      }

      // Apply explicit activeSessionsBySurface overrides if newer
      for (const [surfId, activeEntry] of Object.entries<any>(activeBySurface)) {
        const targetSid = activeEntry?.sessionId;
        if (targetSid && bySessionId.has(targetSid)) {
          bySurfaceId.set(surfId, bySessionId.get(targetSid)!);
        }
      }
    } catch {
      // ignore read/parse error
    }
  }

  return { bySurfaceId, bySessionId };
}

/**
 * Resolves a sessionId + agentKind to an on-disk .jsonl transcript file path.
 */
const transcriptPathCache = new Map<string, string>();

export function resolveTranscriptPath(
  sessionId: string,
  agentKind?: string,
  vaultFileMap?: Map<string, string>,
  hookMeta?: HookSessionMetadata
): string | null {
  if (!sessionId) return null;
  if (
    hookMeta?.transcriptPath &&
    (!hookMeta.sessionId || hookMeta.sessionId === sessionId) &&
    existsSync(hookMeta.transcriptPath)
  ) {
    if (hookMeta.transcriptPath.endsWith("updates.jsonl")) {
      const chatHistory = hookMeta.transcriptPath.replace(/updates\.jsonl$/, "chat_history.jsonl");
      if (existsSync(chatHistory)) {
        return chatHistory;
      }
    }
    if (hookMeta.transcriptPath.endsWith("/transcript.jsonl")) {
      const fullLog = hookMeta.transcriptPath.replace(/\/transcript\.jsonl$/, "/transcript_full.jsonl");
      if (existsSync(fullLog)) {
        return fullLog;
      }
    }
    return hookMeta.transcriptPath;
  }

  // 0. Antigravity priority lookup: prefer transcript_full.jsonl (untruncated) over transcript.jsonl
  if (agentKind === "antigravity") {
    try {
      const agyFull = join(
        HOME,
        ".gemini/antigravity-cli/brain",
        sessionId,
        ".system_generated/logs/transcript_full.jsonl"
      );
      if (existsSync(agyFull)) {
        transcriptPathCache.set(sessionId, agyFull);
        return agyFull;
      }
      const agyCandidate = join(
        HOME,
        ".gemini/antigravity-cli/brain",
        sessionId,
        ".system_generated/logs/transcript.jsonl"
      );
      if (existsSync(agyCandidate)) {
        transcriptPathCache.set(sessionId, agyCandidate);
        return agyCandidate;
      }
    } catch {
      // ignore
    }
  }

  if (vaultFileMap?.has(sessionId)) {
    const vf = vaultFileMap.get(sessionId)!;
    if (!vf.endsWith("history.jsonl") && existsSync(vf)) return vf;
  }
  if (transcriptPathCache.has(sessionId)) {
    const cached = transcriptPathCache.get(sessionId)!;
    if (existsSync(cached)) return cached;
  }

  // 1. Check ~/.claude/projects/*/<sessionId>.jsonl
  try {
    const claudeProjects = join(HOME, ".claude/projects");
    if (existsSync(claudeProjects)) {
      for (const dir of readdirSync(claudeProjects)) {
        const candidate = join(claudeProjects, dir, `${sessionId}.jsonl`);
        if (existsSync(candidate)) {
          transcriptPathCache.set(sessionId, candidate);
          return candidate;
        }
      }
    }
  } catch {
    // ignore
  }

  // 2. Check ~/.grok/sessions/*/<sessionId>/chat_history.jsonl or updates.jsonl
  try {
    const grokSessions = join(HOME, ".grok/sessions");
    if (existsSync(grokSessions)) {
      for (const dir of readdirSync(grokSessions)) {
        const candidate1 = join(grokSessions, dir, sessionId, "chat_history.jsonl");
        const candidate2 = join(grokSessions, dir, sessionId, "updates.jsonl");
        if (existsSync(candidate1)) {
          transcriptPathCache.set(sessionId, candidate1);
          return candidate1;
        }
        if (existsSync(candidate2)) {
          transcriptPathCache.set(sessionId, candidate2);
          return candidate2;
        }
      }
    }
  } catch {
    // ignore
  }

  // 2b. Check ~/.codex/sessions/**/<sessionId>*.jsonl
  try {
    const codexSessions = join(HOME, ".codex/sessions");
    if (existsSync(codexSessions)) {
      const walk = (d: string, depth = 0): string | null => {
        if (depth > 4) return null;
        for (const ent of readdirSync(d, { withFileTypes: true })) {
          const full = join(d, ent.name);
          if (ent.isDirectory()) {
            const found = walk(full, depth + 1);
            if (found) return found;
          } else if (ent.isFile() && ent.name.includes(sessionId) && ent.name.endsWith(".jsonl")) {
            return full;
          }
        }
        return null;
      };
      const found = walk(codexSessions);
      if (found) {
        transcriptPathCache.set(sessionId, found);
        return found;
      }
    }
  } catch {
    // ignore
  }

  // 3. Check ~/.pi/agent/sessions/*/*<sessionId>.jsonl
  try {
    const piSessions = join(HOME, ".pi/agent/sessions");
    if (existsSync(piSessions)) {
      for (const dir of readdirSync(piSessions)) {
        const subDir = join(piSessions, dir);
        for (const f of readdirSync(subDir)) {
          if (f.includes(sessionId) && f.endsWith(".jsonl")) {
            const candidate = join(subDir, f);
            transcriptPathCache.set(sessionId, candidate);
            return candidate;
          }
        }
      }
    }
  } catch {
    // ignore
  }

  // 4. Check ~/.gemini/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript_full.jsonl (and transcript.jsonl)
  try {
    const agyFull = join(
      HOME,
      ".gemini/antigravity-cli/brain",
      sessionId,
      ".system_generated/logs/transcript_full.jsonl"
    );
    if (existsSync(agyFull)) {
      transcriptPathCache.set(sessionId, agyFull);
      return agyFull;
    }
    const agyCandidate = join(
      HOME,
      ".gemini/antigravity-cli/brain",
      sessionId,
      ".system_generated/logs/transcript.jsonl"
    );
    if (existsSync(agyCandidate)) {
      transcriptPathCache.set(sessionId, agyCandidate);
      return agyCandidate;
    }
  } catch {
    // ignore
  }

  return null;
}

const AGY_HISTORY_FILE = join(HOME, ".gemini/antigravity-cli/history.jsonl");

/**
 * Looks up the latest Antigravity session ID for a given working directory.
 */
export function getLatestAntigravitySessionId(cwd: string): string | null {
  try {
    if (!existsSync(AGY_HISTORY_FILE)) return null;
    const lines = readFileSync(AGY_HISTORY_FILE, "utf8").trim().split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        if (
          parsed.conversationId &&
          (parsed.workspace === cwd || cwd.startsWith(parsed.workspace) || parsed.workspace.startsWith(cwd))
        ) {
          return parsed.conversationId;
        }
      } catch {}
    }
  } catch {}
  return null;
}

interface TranscriptCacheEntry {
  mtimeMs: number;
  size: number;
  messages: ConversationMessage[];
}

const transcriptParseCache = new Map<string, TranscriptCacheEntry>();

export function clearTranscriptCacheForTests(): void {
  transcriptParseCache.clear();
  transcriptPathCache.clear();
}

/**
 * Reads the last `maxBytes` of a file and returns complete JSONL lines.
 */
function readTailLines(filePath: string, maxBytes = 1536 * 1024): string[] {
  try {
    const st = statSync(filePath);
    if (st.size <= maxBytes) {
      return readFileSync(filePath, "utf8").split("\n").filter(Boolean);
    }
    const fd = openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(maxBytes);
      readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
      const text = buf.toString("utf8");
      const firstNl = text.indexOf("\n");
      return (firstNl !== -1 ? text.slice(firstNl + 1) : text).split("\n").filter(Boolean);
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
}

function truncateToolInput(val: unknown, max = 800): string {
  if (typeof val === "string") return val.slice(0, max);
  if (val === undefined || val === null) return "";
  try {
    return (JSON.stringify(val) || "").slice(0, max);
  } catch {
    return String(val).slice(0, max);
  }
}

function summarizeToolInput(name: string, input: any): string {
  if (!input) return name;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      return input.slice(0, 80);
    }
  }
  if (input.command) return String(input.command).replace(/\s+/g, " ").slice(0, 90);
  if (input.file_path || input.path || input.TargetFile || input.AbsolutePath) {
    const p = String(input.file_path || input.path || input.TargetFile || input.AbsolutePath);
    const parts = p.split("/");
    return parts.slice(-2).join("/");
  }
  if (input.pattern || input.query) return String(input.pattern || input.query).slice(0, 70);
  const firstVal = Object.values(input).find((v) => typeof v === "string");
  if (firstVal) return String(firstVal).slice(0, 70);
  return name;
}

function stripAnsiSequences(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
}

function getDefaultAntigravityModel(): string {
  try {
    const settingsPath = join(HOME, ".gemini/antigravity-cli/settings.json");
    if (existsSync(settingsPath)) {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
      if (parsed && typeof parsed.model === "string" && parsed.model.trim()) {
        return parsed.model.trim();
      }
    }
  } catch {}
  return "Gemini 2.5";
}

function cleanUserText(raw: string): string {
  let s = raw;
  // Extract <user_query>...</user_query> if present (Grok CLI format)
  const uqMatch = s.match(/<user_query>([\s\S]*?)<\/user_query>/i);
  if (uqMatch) {
    return uqMatch[1].trim();
  }
  // Extract <USER_REQUEST>...</USER_REQUEST> if present (Antigravity format)
  const urMatch = s.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (urMatch) {
    return urMatch[1].trim();
  }
  // Format Claude Code slash command tags cleanly (<command-name>/cmd</command-name> + <command-args>args</command-args>)
  const cmdNameMatch = s.match(/<command-name>([\s\S]*?)<\/command-name>/i);
  if (cmdNameMatch) {
    const rawCmd = cmdNameMatch[1].trim();
    const cmdName = rawCmd.startsWith("/") ? rawCmd : `/${rawCmd}`;
    const cmdArgsMatch = s.match(/<command-args>([\s\S]*?)<\/command-args>/i);
    const cmdArgs = cmdArgsMatch ? cmdArgsMatch[1].trim() : "";
    return cmdArgs ? `${cmdName} ${cmdArgs}` : cmdName;
  }
  // Strip system injection blocks, guidelines, context summaries, and command caveats
  s = s
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, "")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, "")
    .replace(/<user_info>[\s\S]*?<\/user_info>/gi, "")
    .replace(/<user_information>[\s\S]*?<\/user_information>/gi, "")
    .replace(/<identity>[\s\S]*?<\/identity>/gi, "")
    .replace(/<guidelines>[\s\S]*?<\/guidelines>/gi, "")
    .replace(/<skills>[\s\S]*?<\/skills>/gi, "")
    .replace(/<rules>[\s\S]*?<\/rules>/gi, "")
    .replace(/<artifacts>[\s\S]*?<\/artifacts>/gi, "")
    .replace(/<conversation_transcript>[\s\S]*?<\/conversation_transcript>/gi, "")
    .replace(/<subagents>[\s\S]*?<\/subagents>/gi, "")
    .replace(/<messaging>[\s\S]*?<\/messaging>/gi, "")
    .replace(/<slash_commands>[\s\S]*?<\/slash_commands>/gi, "")
    .replace(/<communication_style>[\s\S]*?<\/communication_style>/gi, "")
    .replace(/<command-name>(.*?)<\/command-name>/gi, "$1 ")
    .replace(/<command-message>[\s\S]*?<\/command-message>/gi, "")
    .replace(/<command-args>(.*?)<\/command-args>/gi, "$1")
    .replace(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/gi, "$1")
    .replace(/<local-command-stderr>([\s\S]*?)<\/local-command-stderr>/gi, "$1")
    .trim();
  return s;
}

/**
 * Parses a JSONL transcript from Claude Code, Grok CLI, OpenAI Codex, Pi, or Antigravity
 * into normalized mobile conversation messages with grouped tool calls.
 */
export function parseTranscriptFile(
  filePath: string,
  agentHint?: string,
  limitMessages = 60
): ConversationMessage[] {
  if (!filePath || !existsSync(filePath)) return [];

  let fileMtime = 0;
  let fileSize = 0;
  try {
    const st = statSync(filePath);
    fileMtime = st.mtimeMs;
    fileSize = st.size;
    const cached = transcriptParseCache.get(filePath);
    if (cached && cached.mtimeMs === fileMtime && cached.size === fileSize) {
      return cached.messages.slice(-limitMessages);
    }
  } catch {
    return [];
  }

  const lines = readTailLines(filePath);
  const messages: ConversationMessage[] = [];
  const toolCallMap = new Map<string, ToolCallItem>();
  let currentAgyModel = getDefaultAntigravityModel();

  const pushOrMergeAssistant = (
    id: string,
    text: string,
    thinking: string | undefined,
    tools: ToolCallItem[],
    timestamp?: string,
    model?: string
  ) => {
    const prev = messages[messages.length - 1];
    if (prev && prev.role === "assistant") {
      if (text) {
        prev.text = prev.text ? `${prev.text}\n\n${text}` : text;
      }
      if (thinking) {
        prev.thinking = prev.thinking ? `${prev.thinking}\n${thinking}` : thinking;
      }
      if (tools.length > 0) {
        prev.toolCalls.push(...tools);
      }
      if (model && !prev.model) prev.model = model;
      if (timestamp) prev.timestamp = timestamp;
      return;
    }
    messages.push({
      id,
      role: "assistant",
      text: text.trim(),
      thinking: thinking?.trim(),
      toolCalls: [...tools],
      timestamp,
      model,
    });
  };

  for (let idx = 0; idx < lines.length; idx++) {
    let obj: any;
    try {
      obj = JSON.parse(lines[idx]);
    } catch {
      continue;
    }

    const type = obj.type;

    // ---------------------------------------------------------
    // 1. CLAUDE CODE & GROK CLI (`type: "user" | "assistant" | "reasoning" | "tool_result" | "system"`)
    // ---------------------------------------------------------
    if (type === "system" && obj.subtype === "local_command" && typeof obj.content === "string") {
      const stdoutMatch = obj.content.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/i);
      const stderrMatch = obj.content.match(/<local-command-stderr>([\s\S]*?)<\/local-command-stderr>/i);
      const outText = stripAnsiSequences((stdoutMatch?.[1] || stderrMatch?.[1] || "").trim());
      if (outText && outText !== "(no content)") {
        const prev = messages[messages.length - 1];
        if (!prev || prev.role !== "assistant" || !prev.text.includes(outText)) {
          pushOrMergeAssistant(obj.uuid || `sys-cmd-${idx}`, outText, undefined, [], obj.timestamp);
        }
      }
      continue;
    }

    if (type === "user" && obj.message?.role === "user") {
      // Skip synthetic Claude Code meta injections (e.g. <local-command-caveat>, skill prompt expansions)
      if (obj.isMeta === true) {
        continue;
      }

      const content = obj.message.content;
      if (typeof content === "string") {
        // Local slash command stdout/stderr wrapped in a user message record
        const stdoutMatch = content.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/i);
        const stderrMatch = content.match(/<local-command-stderr>([\s\S]*?)<\/local-command-stderr>/i);
        if (stdoutMatch || stderrMatch) {
          const outText = stripAnsiSequences((stdoutMatch?.[1] || stderrMatch?.[1] || "").trim());
          if (outText && outText !== "(no content)") {
            const prev = messages[messages.length - 1];
            if (!prev || prev.role !== "assistant" || !prev.text.includes(outText)) {
              pushOrMergeAssistant(obj.uuid || `cmd-out-${idx}`, outText, undefined, [], obj.timestamp);
            }
          }
          continue;
        }

        // Direct bash mode (! command) input & output tags
        const bashInMatch = content.match(/<bash-input>([\s\S]*?)<\/bash-input>/i);
        if (bashInMatch) {
          const cmd = bashInMatch[1].trim();
          if (cmd) {
            messages.push({
              id: obj.uuid || `bash-in-${idx}`,
              role: "user",
              text: `! ${cmd}`,
              toolCalls: [],
              timestamp: obj.timestamp,
            });
          }
          continue;
        }
        const bashOutMatch = content.match(/<bash-stdout>([\s\S]*?)<\/bash-stdout>/i);
        const bashErrMatch = content.match(/<bash-stderr>([\s\S]*?)<\/bash-stderr>/i);
        if (bashOutMatch || bashErrMatch) {
          const out = stripAnsiSequences(
            [bashOutMatch?.[1]?.trim(), bashErrMatch?.[1]?.trim()].filter(Boolean).join("\n")
          );
          if (out) {
            pushOrMergeAssistant(obj.uuid || `bash-out-${idx}`, `\`\`\`\n${out}\n\`\`\``, undefined, [], obj.timestamp);
          }
          continue;
        }

        const cleaned = cleanUserText(content);
        if (cleaned) {
          messages.push({
            id: obj.uuid || `u-${idx}`,
            role: "user",
            text: cleaned,
            toolCalls: [],
            timestamp: obj.timestamp,
          });
        }
      } else if (Array.isArray(content)) {
        const textParts: string[] = [];
        for (const block of content) {
          if (block.type === "text" && block.text) {
            const c = cleanUserText(block.text);
            if (c) textParts.push(c);
          } else if (block.type === "tool_result" && block.tool_use_id) {
            const tc = toolCallMap.get(block.tool_use_id);
            if (tc) {
              const outStr =
                typeof block.content === "string"
                  ? block.content
                  : Array.isArray(block.content)
                  ? block.content.map((x: any) => x.text || "").join("\n")
                  : JSON.stringify(block.content);
              tc.output = outStr.slice(0, 1200);
              tc.status = block.is_error ? "error" : "done";
            }
          }
        }
        if (textParts.length > 0) {
          messages.push({
            id: obj.uuid || `u-${idx}`,
            role: "user",
            text: textParts.join("\n").trim(),
            toolCalls: [],
            timestamp: obj.timestamp,
          });
        }
      }
      continue;
    }

    if (type === "assistant" && obj.message?.role === "assistant") {
      // Claude Code assistant turn
      const content = obj.message.content;
      let text = "";
      let thinking = "";
      const tools: ToolCallItem[] = [];
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === "text" && block.text) {
            text += (text ? "\n\n" : "") + block.text;
          } else if (block.type === "thinking" && block.thinking) {
            thinking += (thinking ? "\n" : "") + block.thinking;
          } else if (block.type === "tool_use") {
            const tc: ToolCallItem = {
              id: block.id || `tc-${idx}-${tools.length}`,
              name: block.name || "Tool",
              summary: summarizeToolInput(block.name || "Tool", block.input),
              input: JSON.stringify(block.input, null, 2).slice(0, 800),
              status: "running",
            };
            toolCallMap.set(tc.id, tc);
            tools.push(tc);
          }
        }
      }
      if (text || thinking || tools.length > 0) {
        pushOrMergeAssistant(
          obj.uuid || obj.message.id || `a-${idx}`,
          text,
          thinking || undefined,
          tools,
          obj.timestamp,
          obj.message.model
        );
      }
      continue;
    }

    // Grok CLI format (`type: "user"` with `obj.content` directly, `type: "reasoning"`, `type: "assistant"`, `type: "tool_result"`)
    if (type === "user" && obj.content && !obj.message) {
      if (obj.synthetic_reason) continue;
      const rawText = Array.isArray(obj.content)
        ? obj.content.map((c: any) => c.text || "").join("\n")
        : String(obj.content);
      // Skip pure system/user_info headers unless they contain <user_query>
      if (rawText.includes("<user_info>") && !rawText.includes("<user_query>")) {
        continue;
      }
      const cleaned = cleanUserText(rawText);
      if (cleaned) {
        const prev = messages[messages.length - 1];
        // Deduplicate consecutive identical retried user queries in Grok chat_history.jsonl
        if (prev && prev.role === "user" && prev.text === cleaned) {
          continue;
        }
        messages.push({
          id: `grok-u-${idx}`,
          role: "user",
          text: cleaned,
          toolCalls: [],
        });
      }
      continue;
    }

    if (type === "reasoning" && Array.isArray(obj.summary)) {
      const thinkText = obj.summary.map((s: any) => s.text || "").join("\n").trim();
      if (thinkText) {
        pushOrMergeAssistant(obj.id || `grok-r-${idx}`, "", thinkText, []);
      }
      continue;
    }

    if (type === "assistant" && !obj.message && ("content" in obj || "tool_calls" in obj)) {
      const text = typeof obj.content === "string" ? obj.content : "";
      const tools: ToolCallItem[] = [];
      if (Array.isArray(obj.tool_calls)) {
        for (const call of obj.tool_calls) {
          const tc: ToolCallItem = {
            id: call.id || `grok-tc-${idx}`,
            name: call.name || "tool",
            summary: summarizeToolInput(call.name || "tool", call.arguments),
            input: truncateToolInput(call.arguments, 800),
            status: "running",
          };
          toolCallMap.set(tc.id, tc);
          tools.push(tc);
        }
      }
      if (text || tools.length > 0) {
        pushOrMergeAssistant(
          `grok-a-${idx}`,
          text,
          undefined,
          tools,
          obj.timestamp,
          obj.model_id || obj.model
        );
      }
      continue;
    }

    if (type === "tool_result" && obj.tool_call_id) {
      const tc = toolCallMap.get(obj.tool_call_id);
      if (tc) {
        if (obj.content) tc.output = String(obj.content).slice(0, 1200);
        tc.status = obj.is_error ? "error" : "done";
      }
      continue;
    }

    // Grok ACP updates.jsonl fallback (`method: "session/update"`)
    if (obj.method === "session/update" && obj.params?.update) {
      const upd = obj.params.update;
      const su = upd.sessionUpdate;
      if (su === "user_message_chunk" && upd.content?.text) {
        const chunk = String(upd.content.text);
        const prev = messages[messages.length - 1];
        if (prev && prev.role === "user" && prev.id.startsWith("grok-acp-u-")) {
          prev.text = cleanUserText(prev.text + chunk);
        } else {
          const cleaned = cleanUserText(chunk);
          if (cleaned) {
            messages.push({
              id: `grok-acp-u-${idx}`,
              role: "user",
              text: cleaned,
              toolCalls: [],
            });
          }
        }
      } else if (su === "agent_thought_chunk" && upd.content?.text) {
        const prev = messages[messages.length - 1];
        if (prev && prev.role === "assistant") {
          prev.thinking = (prev.thinking || "") + String(upd.content.text);
        } else {
          pushOrMergeAssistant(`grok-acp-a-${idx}`, "", String(upd.content.text), []);
        }
      } else if (su === "agent_message_chunk" && upd.content?.text) {
        const prev = messages[messages.length - 1];
        if (prev && prev.role === "assistant") {
          prev.text = prev.text + String(upd.content.text);
        } else {
          pushOrMergeAssistant(`grok-acp-a-${idx}`, String(upd.content.text), undefined, []);
        }
      } else if (su === "tool_call" || su === "tool_call_update") {
        const tcId = upd.toolCallId || `grok-acp-tc-${idx}`;
        const existing = toolCallMap.get(tcId);
        const mappedStatus: ToolCallItem["status"] =
          upd.status === "failed" || upd.status === "error"
            ? "error"
            : upd.status === "completed" || upd.status === "done"
            ? "done"
            : "running";
        if (!existing) {
          const tc: ToolCallItem = {
            id: tcId,
            name: upd.title || upd.kind || "tool",
            summary: summarizeToolInput(upd.title || "tool", upd.rawInput),
            input: upd.rawInput ? JSON.stringify(upd.rawInput).slice(0, 800) : undefined,
            status: mappedStatus,
          };
          toolCallMap.set(tcId, tc);
          pushOrMergeAssistant(`grok-acp-a-${idx}`, "", undefined, [tc]);
        } else {
          existing.status = mappedStatus;
          if (upd.rawOutput && !existing.output) {
            existing.output = (typeof upd.rawOutput === "string" ? upd.rawOutput : JSON.stringify(upd.rawOutput)).slice(0, 1200);
          } else if (Array.isArray(upd.content) && !existing.output) {
            const outText = upd.content
              .map((c: any) => c?.content?.text || c?.text || "")
              .filter(Boolean)
              .join("\n");
            if (outText) existing.output = outText.slice(0, 1200);
          }
        }
      }
      continue;
    }

    // ---------------------------------------------------------
    // 2. OPENAI CODEX (`type: "response_item"`, `type: "event_msg"`, `payload.type`)
    // ---------------------------------------------------------
    if (type === "event_msg" && obj.payload) {
      const pl = obj.payload;
      if (pl.type === "agent_reasoning" && typeof pl.text === "string" && pl.text.trim()) {
        pushOrMergeAssistant(`codex-r-${idx}`, "", pl.text.trim(), [], obj.timestamp);
      }
      continue;
    }

    if (type === "response_item" && obj.payload) {
      const pl = obj.payload;
      if (pl.type === "reasoning" && Array.isArray(pl.summary)) {
        const thinkText = pl.summary
          .map((s: any) => (typeof s === "string" ? s : s?.text || ""))
          .filter(Boolean)
          .join("\n")
          .trim();
        if (thinkText) {
          pushOrMergeAssistant(pl.id || `codex-rs-${idx}`, "", thinkText, [], obj.timestamp);
        }
      } else if (pl.type === "message" && pl.role === "user" && Array.isArray(pl.content)) {
        const raw = pl.content.map((c: any) => c.text || "").join("\n");
        const cleaned = cleanUserText(raw);
        if (cleaned && !cleaned.startsWith("<environment_context>") && !cleaned.startsWith("# AGENTS.md")) {
          messages.push({
            id: pl.id || `codex-u-${idx}`,
            role: "user",
            text: cleaned,
            toolCalls: [],
            timestamp: obj.timestamp,
          });
        }
      } else if (pl.type === "message" && pl.role === "assistant" && Array.isArray(pl.content)) {
        const text = pl.content.map((c: any) => c.text || "").join("\n").trim();
        if (text) {
          pushOrMergeAssistant(pl.id || `codex-a-${idx}`, text, undefined, [], obj.timestamp);
        }
      } else if (pl.type === "function_call" || pl.type === "custom_tool_call") {
        const name = pl.name || "shell";
        const args = pl.arguments || pl.input || "";
        const tc: ToolCallItem = {
          id: pl.call_id || pl.id || `codex-tc-${idx}`,
          name,
          summary: summarizeToolInput(name, args),
          input: truncateToolInput(args, 800),
          status: "running",
        };
        toolCallMap.set(tc.id, tc);
        pushOrMergeAssistant(`codex-t-${idx}`, "", undefined, [tc], obj.timestamp);
      } else if (pl.type === "function_call_output" || pl.type === "custom_tool_call_output") {
        const tc = toolCallMap.get(pl.call_id);
        if (tc) {
          if (pl.output) tc.output = String(pl.output).slice(0, 1200);
          tc.status = "done";
        }
      }
      continue;
    }

    // ---------------------------------------------------------
    // 3. PI AGENT (`type: "message"`, `obj.message.role`)
    // ---------------------------------------------------------
    if (type === "message" && obj.message) {
      const m = obj.message;
      if (m.role === "user") {
        const raw = Array.isArray(m.content)
          ? m.content.map((c: any) => c.text || "").join("\n")
          : String(m.content || "");
        const cleaned = cleanUserText(raw);
        if (cleaned) {
          messages.push({
            id: obj.id || `pi-u-${idx}`,
            role: "user",
            text: cleaned,
            toolCalls: [],
            timestamp: obj.timestamp,
          });
        }
      } else if (m.role === "assistant") {
        let text = "";
        let thinking = "";
        const tools: ToolCallItem[] = [];
        if (Array.isArray(m.content)) {
          for (const b of m.content) {
            if (b.type === "text" && b.text) text += (text ? "\n\n" : "") + b.text;
            if (b.type === "thinking" && b.thinking) thinking += (thinking ? "\n" : "") + b.thinking;
            if (b.type === "toolCall") {
              const tc: ToolCallItem = {
                id: b.id || `pi-tc-${idx}`,
                name: b.name || "tool",
                summary: summarizeToolInput(b.name || "tool", b.arguments),
                input: truncateToolInput(b.arguments, 800),
                status: "running",
              };
              toolCallMap.set(tc.id, tc);
              tools.push(tc);
            }
          }
        }
        if (text || thinking || tools.length > 0) {
          pushOrMergeAssistant(obj.id || `pi-a-${idx}`, text, thinking || undefined, tools, obj.timestamp, m.model);
        }
      } else if (m.role === "toolResult" || m.role === "tool") {
        const tc = toolCallMap.get(m.toolCallId || m.id);
        if (tc && m.content) {
          tc.output = (typeof m.content === "string" ? m.content : JSON.stringify(m.content)).slice(0, 1200);
          tc.status = m.isError ? "error" : "done";
        }
      }
      continue;
    }

    // ---------------------------------------------------------
    // 4. ANTIGRAVITY (`type: "USER_INPUT" | "PLANNER_RESPONSE" | "TOOL_RESULT"`)
    // ---------------------------------------------------------
    if (type === "USER_INPUT" && obj.content) {
      const rawContent = String(obj.content);
      // Track dynamic model changes in <USER_SETTINGS_CHANGE> blocks
      const modelChangeMatch = rawContent.match(/Model Selection from [^\n]+? to ([^\n.<]+?)(?:\.|\s*<\/|$)/i);
      if (modelChangeMatch?.[1]) {
        currentAgyModel = modelChangeMatch[1].trim();
      }
      const cleaned = cleanUserText(rawContent);
      if (cleaned) {
        messages.push({
          id: `agy-u-${obj.step_index ?? idx}`,
          role: "user",
          text: cleaned,
          toolCalls: [],
          timestamp: obj.created_at,
        });
      }
      continue;
    }

    if (type === "PLANNER_RESPONSE") {
      const text = typeof obj.content === "string" ? obj.content : "";
      const thinking = typeof obj.thinking === "string" ? obj.thinking : undefined;
      const tools: ToolCallItem[] = [];
      if (Array.isArray(obj.tool_calls)) {
        for (const tcRaw of obj.tool_calls) {
          const tc: ToolCallItem = {
            id: tcRaw.id || `agy-tc-${idx}-${tools.length}`,
            name: tcRaw.name || "tool",
            summary: tcRaw.arguments?.toolSummary || summarizeToolInput(tcRaw.name || "tool", tcRaw.arguments),
            input: tcRaw.arguments
              ? typeof tcRaw.arguments === "string"
                ? tcRaw.arguments.slice(0, 800)
                : JSON.stringify(tcRaw.arguments, null, 2).slice(0, 800)
              : undefined,
            status: "running",
          };
          toolCallMap.set(tc.id, tc);
          tools.push(tc);
        }
      }
      if (text || thinking || tools.length > 0) {
        pushOrMergeAssistant(
          `agy-a-${obj.step_index ?? idx}`,
          text,
          thinking,
          tools,
          obj.created_at,
          obj.model || currentAgyModel
        );
      }
      continue;
    }

    if ((type === "TOOL_RESULT" || type === "TOOL_CALL_RESULT") && (obj.call_id || obj.tool_call_id || obj.id)) {
      const tc = toolCallMap.get(obj.call_id || obj.tool_call_id || obj.id);
      if (tc && (obj.content || obj.output || obj.result)) {
        const out = obj.content || obj.output || obj.result;
        tc.output = (typeof out === "string" ? out : JSON.stringify(out)).slice(0, 1200);
        tc.status = obj.status === "ERROR" || obj.is_error ? "error" : "done";
      }
      continue;
    }

    if (type === "GENERIC" && obj.source === "MODEL" && obj.content) {
      const prev = messages[messages.length - 1];
      if (prev && prev.role === "assistant" && prev.toolCalls.length > 0) {
        const pending = [...prev.toolCalls].reverse().find((tc) => !tc.output);
        if (pending) {
          pending.output = String(obj.content).slice(0, 1200);
          pending.status = obj.status === "ERROR" ? "error" : "done";
        }
      }
      continue;
    }
  }

  // Normalize any unmatched tool calls on non-final turns to "done" so historical turns never look stuck running.
  for (let i = 0; i < messages.length - 1; i++) {
    for (const tc of messages[i].toolCalls) {
      if (tc.status === "running") tc.status = "done";
    }
  }

  // Update memoization cache
  if (fileMtime > 0 && fileSize > 0) {
    transcriptParseCache.set(filePath, {
      mtimeMs: fileMtime,
      size: fileSize,
      messages,
    });
  }

  return messages.slice(-limitMessages);
}

export interface GrokLiveDelta {
  thinking?: string;
  text?: string;
  activeTool?: string;
  isActive: boolean;
}

/**
 * Reads in-flight streaming chunks (thinking, response text, tool calls) from Grok's sibling
 * `updates.jsonl` whenever it is newer than `chat_history.jsonl` and has an uncompleted turn.
 */
export function readGrokLiveUpdatesDelta(chatHistoryPath: string): GrokLiveDelta | null {
  if (!chatHistoryPath || !chatHistoryPath.endsWith("chat_history.jsonl")) return null;
  const updatesPath = chatHistoryPath.replace(/chat_history\.jsonl$/, "updates.jsonl");
  if (!existsSync(updatesPath)) return null;

  try {
    const chStat = statSync(chatHistoryPath);
    const upStat = statSync(updatesPath);
    // Only inspect updates.jsonl if it has been written recently relative to chat_history.jsonl
    if (upStat.mtimeMs + 500 < chStat.mtimeMs) return null;

    const lines = readTailLines(updatesPath, 96 * 1024);
    let startIdx = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].includes('"turn_completed"')) {
        startIdx = i + 1;
        break;
      }
    }
    if (startIdx >= lines.length) return null;

    let thinking = "";
    let text = "";
    let activeTool: string | undefined;
    const runningTools = new Map<string, string>();

    for (let i = startIdx; i < lines.length; i++) {
      let obj: any;
      try {
        obj = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      const upd = obj?.params?.update;
      if (!upd) continue;
      const su = upd.sessionUpdate;
      if (su === "agent_thought_chunk" && upd.content?.text) {
        thinking += String(upd.content.text);
      } else if (su === "agent_message_chunk" && upd.content?.text) {
        text += String(upd.content.text);
      } else if (su === "tool_call" || su === "tool_call_update") {
        const id = upd.toolCallId || `t-${i}`;
        if (upd.status === "completed" || upd.status === "done" || upd.status === "failed") {
          runningTools.delete(id);
        } else if (upd.title || upd.kind) {
          runningTools.set(id, String(upd.title || upd.kind));
        }
      }
    }

    const lastRunning = Array.from(runningTools.values()).pop();
    if (lastRunning) activeTool = lastRunning;

    const cleanThink = thinking.trim() || undefined;
    const cleanText = text.trim() || undefined;
    if (!cleanThink && !cleanText && !activeTool) return null;

    return {
      thinking: cleanThink,
      text: cleanText,
      activeTool,
      isActive: true,
    };
  } catch {
    return null;
  }
}

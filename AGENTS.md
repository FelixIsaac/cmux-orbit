# `cmux-orbit` — Engineering Manifesto, Product Principles, and Data State Architecture

This document is the **authoritative engineering manifesto and technical guide** for human engineers and AI coding agents working on `cmux-orbit`.

It codifies:
1. **The Four Foundational Engineering Tenets** (How to build, debug, and verify without making assumptions)
2. **The "It Just Works" Product Philosophy** (Universal input ergonomics, platform-native polish, and first-class parity)
3. **Agent & Model Detection Architecture** (How sessions identify models, agents, tokens, and telemetry)
4. **Resilience, Memory Bounding & Network Degradation** (Limits, sliding windows, caching, and reconnects)
5. **On-Disk Data State & Multiplexer Protocol Catalog** (Ground-truth filesystem inventory for Claude, Grok, Codex, Pi, Antigravity, and cmux)
6. **End-to-End Lifecycle Representation** (State flow from PTY to UI subcomponents and back)
7. **Cloudflare Zero-Trust & E2EE Security Architecture**

---

## 1. The Four Foundational Engineering Tenets

Whenever an agent builds or modifies software in this repository, it MUST adhere to these four principles. **Never skip a step. Never guess.**

1. **Check Documentation First**: Ground truth in official manuals, protocol specifications, and CLI references (`cmux --help`, Cloudflare docs, Apple developer specs).
2. **Check the Data State & Make Zero Assumptions**: Inspect actual files on disk (`~/.cmuxterm/*.json`, `~/.claude/projects/`, `~/.gemini/antigravity-cli/brain/`, `~/.grok/`, `~/.codex/`, `~/.pi/`). Note: `~/.gemini/antigravity-cli/history.jsonl` is an index only—never a conversation transcript; canonical transcripts live in `brain/<conversationId>/.system_generated/logs/transcript.jsonl` (`transcript_full.jsonl`).
3. **Analyze Code Implications, Parsing & Transforms**: Guard regexes, system tag stripping (`<rules>`, `<CONTEXT_SUMMARY>`, `<USER_REQUEST>`), mid-write JSONL parse errors, secret redaction, and optimistic UI rollbacks.
4. **Guarantee Representative Lifecycle Across All Subcomponents**: Trace transitions (`needs_input`, `running`, `unread`, `idle`) end-to-end across `cmux.sock`, `stateAggregator.ts`, WebSockets, Web UI, macOS Menu Bar/HUD, iOS Live Activities, and E2EE Edge snapshots.

---

## 2. The "It Just Works" Product Philosophy

- **Universal Input Ergonomics**: Clipboard image paste, file drag-and-drop, mobile uploads (`/api/upload`), and `window.visualViewport` keyboard pinning across desktop and mobile Safari.
- **First-Class Parity Across All Agents**: Claude Code (`claude`), Grok CLI (`grok`), OpenAI Codex (`codex`), Pi Agent (`pi`), Google Antigravity (`agy`), and raw shells (`zsh`, `bash`).
- **Platform-Native Fidelity**: Pure SwiftUI/AppKit macOS Menu Bar + Floating HUD (`⌘⇧O`), pure SwiftUI iOS Live Activities + Widgets, and zero-expiry PWA.

---

## 3. Agent & Model Detection Architecture

Three-tier pipeline:
1. **Real-Time Statusline Scraping (`screenAnalyzer.ts`)**: Extracts model strings, context %, cost/burn rate, permission mode, and active subagent waves from PTY tail rows.
2. **Agent Hook Session Registries (`~/.cmuxterm/*-hook-sessions.json`)**: Maps `surfaceId` → `sessionId`, lifecycle, and `transcriptPath`.
3. **Structured Transcript Headers (`transcriptEngine.ts`)**: Extracts model metadata from native JSONL records.

---

## 4. Resilience, Memory Bounding & Network Degradation

- **Heartbeat & Wake Recovery**: WebSocket ping/pong heartbeats + immediate `visibilitychange`/`focus`/`pageshow`/`online` wake resync.
- **Sliding Window Rendering**: Defaults to the most recent 40 turns (`Load earlier turns` on demand) and clamps mobile `xterm.js` scrollback.
- **Offline E2EE Edge Fallback**: When the Mac is asleep or offline, the optional `edge/` Cloudflare Worker + Durable Object serves the latest AES-256-GCM encrypted snapshot and queues encrypted actions for Mac wake.

---

## 5. On-Disk Data State Catalog (Example Layouts)

1. **Google Antigravity (`agy`)**: `~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl` (`transcript.jsonl`) with `USER_INPUT`, `PLANNER_RESPONSE`, and `GENERIC` steps. (`history.jsonl` is index-only.)
2. **Claude Code (`claude`)**: `~/.cmuxterm/claude-hook-sessions.json` and `~/.claude/projects/<escaped-cwd>/<sessionId>.jsonl`.
3. **Grok CLI (`grok`)**: `~/.cmuxterm/grok-hook-sessions.json` and `~/.grok/sessions/<workspace>/<sessionId>/chat_history.jsonl` (`updates.jsonl` for live streaming).
4. **OpenAI Codex (`codex`)**: `~/.cmuxterm/codex-hook-sessions.json` and `~/.codex/sessions/**/<sessionId>*.jsonl`.
5. **Pi Agent (`pi`)**: `~/.cmuxterm/pi-hook-sessions.json` and `~/.pi/agent/sessions/*/*<sessionId>.jsonl`.
6. **Interactive Shell (`zsh` / `bash`)**: Captured dynamically via `cmux` RPCs `terminal.replay` and `surface.read_text`.

---

## 6. Host Network, Zero-Trust & E2EE Security Architecture

1. **Loopback-Only Origin Binding**:
   - `cmux-orbit` binds strictly to `127.0.0.1:4400` (`ORBIT_HOST=127.0.0.1`).
   - Reverse-proxy headers (`CF-Ray`, `CF-Connecting-IP`, `X-Forwarded-For`, etc.) strictly disable implicit loopback trust so traffic arriving through `cloudflared` can never bypass authentication.
2. **Cloudflare Tunnel + Cloudflare Access**:
   - Outbound-only QUIC tunnel via `cloudflared` (`TUNNEL_TOKEN` passed via environment, never CLI argv).
   - `src/server/cloudflareAccess.ts` cryptographically verifies `Cf-Access-Jwt-Assertion` / `CF_Authorization` using Web Crypto `RS256` against `https://<team>/cdn-cgi/access/certs`, checking `alg === "RS256"`, `iss`, `aud`, `exp`/`nbf`, and `ORBIT_ALLOWED_EMAILS`.
3. **Zero-Knowledge End-to-End Encryption (`src/shared/e2ee.ts` & `src/public/js/crypto.js`)**:
   - Uses 256-bit master key (`~/.local/state/cmux-orbit/e2ee.key`, `0600`) + HKDF-SHA256 domain separation (`snapshot`, `realtime`, `command-queue`) + AES-256-GCM authenticated encryption.
   - The `edge/` Cloudflare Worker + Durable Object (`OrbitEdgeVault`) stores only ciphertext envelopes in SQLite and relays opaque frames over hibernatable WebSockets.
4. **Media, CSP, & Credential Containment**:
   - Uploads are capped at 15 MB, exclude `.svg`, and are stored in `~/.local/state/cmux-orbit/media` (`0700` dir, `0600` files).
   - `/api/media` returns `Cache-Control: private, no-store` and `Content-Security-Policy: default-src 'none'; sandbox`.
   - CSP enforces `script-src 'self'` with zero inline scripts and zero external CDNs.
   - `isSensitiveCredentialPath` blocks `.ssh`, `.aws`, `.gnupg`, `.cloudflared`, `.wrangler`, `.config/gh`, `.config/cmux`, `.local/state/cmux-orbit`, `.env*`, and key files; `redactSecrets()` scrubs API keys, JWTs, tunnel tokens, and cookies across transcripts, terminal buffers, notifications, and git diffs.

---

## 7. Quality Checklist for Changes

1. [ ] `bun run typecheck` completes with 0 errors.
2. [ ] `bun test` passes 100% (including `test/security.test.ts`, `test/e2ee.test.ts`, and `test/audit.test.ts`).
3. [ ] `cd native && swift build` compiles cleanly.
4. [ ] `cmux-orbit` binds strictly to `127.0.0.1` and enforces proxy-header non-bypass + RS256 JWKS verification.
5. [ ] Zero personal hostnames, IPs, emails, team IDs, or private paths exist anywhere in the repository.

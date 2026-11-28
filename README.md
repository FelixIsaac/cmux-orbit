# ✦ `cmux-orbit`

**Agent-First Mobile Mission Control for [`cmux`](https://github.com/manaflow-ai/cmux)** — Run and orchestrate **Claude Code (`claude`), Grok CLI (`grok`), OpenAI Codex (`codex`), Pi (`pi`), Antigravity (`agy`), and raw shells** from your iPhone or laptop over **Cloudflare Zero Trust & End-to-End Encryption**.

---

## Why `cmux-orbit` Exists

When running 5–10+ parallel workspaces and 20+ surfaces in `cmux` on macOS, stepping away from your desk breaks the multi-agent supervision loop:
1. **Why Terminal Mirroring Apps Fail AI Coding Agents:** Traditional SSH / remote terminal apps treat AI coding agents like 1980s `vim`. Rendering a 120-column ASCII grid at `8pt` font inside a 2D scroll view makes reading 1,500-word syntheses, diffs, or `.md` plans painful, and resizing a desktop PTY (`SIGWINCH`) to mobile portrait width corrupts Ink/TUI box rendering on your Mac.
2. **Why Pure Single-Provider Chat Wrappers Fail `cmux` Power Users:** `cmux` power users don't just run one CLI agent—they run **Claude Code, Grok CLI, Codex, Pi, and Antigravity side-by-side** alongside native `cmux markdown` viewer panels and raw shells.

### Core Design Philosophy: **Agent-First by Default, Raw CLI on Demand**

| Dimension | Traditional SSH / Mirroring | ✦ `cmux-orbit` |
| :--- | :--- | :--- |
| **Default Surface View** | `8pt` 120-column ASCII grid requiring 2D horizontal/vertical panning | **Mobile-Reflowed `15px` Agent Conversation Stream** with collapsible tool call accordions & reasoning blocks |
| **Supported Agent Transcripts** | None (raw terminal text only) | **5-Agent Native JSONL Engine**: Claude Code (`claude`), Grok CLI (`grok`), OpenAI Codex (`codex`), Pi (`pi`), and Antigravity (`agy`) + live terminal tail |
| **Interactive TUI Prompts** | Manually hunt for tiny `↑`/`↓`/`Enter` keys | **Deterministic TUI Action Deck**: Auto-detects numbered choices (`1. Yes`, `2. Always`, `3. No`), `(y/n)` prompts, and `esc to interrupt` and renders `44px+` 1-tap thumb pills above the composer |
| **Multi-Workspace Triage** | Static index list | **Mission Control Triage Deck**: Priority-sorted `NEEDS INPUT` & `RUNNING` attention cards with **1-tap inline approval** and direct surface jump pills |
| **Statusline & Subagents** | Buried in raw bottom rows | **Native Telemetry Chips**: Extracts model, context `%`, session/daily cost, permission mode, and active subagent waves |
| **Markdown & Git Diffs** | Unreadable in 80-column terminal | **Native `Doc` & `Diff` Modes**: Renders `cmux markdown` surfaces and syntax-highlighted unified `git diff` cards |
| **Raw CLI / Shell Access** | Forced as the cramped default everywhere | **1-Tap `>_ CLI` Mode**: Drop down to the raw terminal, toggle `$ Cmd` mode (`! <cmd>`), or open the tactile key strip on demand |
| **Remote Zero Trust** | Exposed ports or manual VPN setup | **Cloudflare Tunnel + Cloudflare Access (Email OTP) + Optional E2EE Edge Vault** (`edge/` Worker + Durable Object SQLite) |

---

## System Architecture

```mermaid
flowchart TB
    subgraph Client["Phone / Remote Browser (Zero-Expiry PWA)"]
        CF_AUTH["Cloudflare Access Email OTP / Passkey"]
        WEB_CRYPTO["Web Crypto E2EE Client (AES-256-GCM + HKDF-SHA256)"]
        UI["Mission Control · Agent Stream · Markdown/Diff · Raw CLI"]
    end

    subgraph CF["Cloudflare Global Edge"]
        ACCESS["Cloudflare Access Edge Policy + RS256 JWKS"]
        TUNNEL["Cloudflare Tunnel (Outbound QUIC, Zero Open Ports)"]
        EDGE_DO["Optional Edge Companion (`edge/` Worker + Hibernatable DO SQLite)<br/>Encrypted Offline Snapshots · Outbound WSS Relay · Queued Actions"]
    end

    subgraph Mac["Mac Host (`cmux-orbit` Bun Server on 127.0.0.1:4400)"]
        JWKS["RS256 JWKS Verifier + CSRF + Secret Redaction"]
        API["REST + WebSocket Multiplexer (`/ws`, `/api/*`)"]
        AGG["Unified State & Attention Aggregator"]
        TP["5-Agent JSONL Transcript Engine<br/>(`claude` · `grok` · `codex` · `pi` · `agy`)"]
        PE["Screen Analyzer & TUI Prompt Detector"]
        GIT["Workspace Git & Markdown Inspector"]
    end

    subgraph CMUX["cmux Runtime & Local State on Mac"]
        SOCK["Unix Control Socket (`~/.local/state/cmux/cmux.sock`)"]
        HOOKS["Hook Session Registries (`~/.cmuxterm/*-hook-sessions.json`)"]
        JSONL["Native Agent Transcripts (`~/.claude`, `~/.grok`, `~/.codex`, `~/.pi`, `~/.gemini`)"]
    end

    Client -->|"TLS 1.3 + Email OTP"| ACCESS
    ACCESS -->|"Signed Cf-Access-Jwt-Assertion"| TUNNEL
    TUNNEL -->|"Loopback 127.0.0.1:4400"| JWKS
    JWKS --> API
    Client <-->|"Ciphertext Only (When Mac Sleeps / *.workers.dev)"| EDGE_DO
    API <-->|"AES-256-GCM Envelopes over Outbound WSS"| EDGE_DO
    API --> AGG
    AGG <--> SOCK
    AGG --> HOOKS
    AGG --> TP
    TP --> JSONL
    AGG --> PE
    AGG --> GIT
```

---

## Quick Start

### Prerequisites
- macOS running [`cmux`](https://cmux.com) with Socket Control enabled (`"automation": { "socketControlMode": "allowAll" }` in `~/.config/cmux/cmux.json`)
- [Bun](https://bun.sh) (`brew install oven-sh/bun/bun`)
- [Cloudflare Tunnel (`cloudflared`)](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) (`brew install cloudflared`)

### 1. Clone, Configure Cloudflare Zero Trust, & Start

```bash
git clone https://github.com/FelixIsaac/cmux-orbit.git
cd cmux-orbit
bun install

# Interactive setup wizard (saves ~/.local/state/cmux-orbit/cloudflare.json with 0600 perms)
./bin/cmux-orbit cloudflare setup

# Install and start the persistent macOS LaunchAgent on 127.0.0.1:4400 (+ tunnel if configured)
./bin/cmux-orbit install-service

# Check live status, Cloudflare config, and E2EE key fingerprint
./bin/cmux-orbit status
```

### 2. Optional: Deploy the Offline Encrypted Edge Vault (`edge/`)

If you want to view your last agent state when your Mac sleeps, queue encrypted prompts for wake, or connect via a free `*.workers.dev` URL without owning a custom domain:

```bash
cd edge
bun install
npx wrangler secret put MAC_SYNC_SECRET
npx wrangler secret put SESSION_SIGNING_SECRET
npx wrangler deploy
```

See [`edge/README.md`](./edge/README.md) for full details.

### 3. Pair Your Phone / Add to Home Screen
1. Run `./bin/cmux-orbit pair` on your Mac to generate a single-use pairing URL with your `#e2ee=` master key in the URL hash fragment (never sent to servers).
2. Open the URL on your iPhone, complete Cloudflare Access Email OTP verification, and tap **Share (`↑`) → Add to Home Screen → Add**.

---

## CLI Reference

```bash
./bin/cmux-orbit start --port 4400     # Run server in foreground (127.0.0.1 only)
./bin/cmux-orbit cloudflare setup      # Interactive Cloudflare Tunnel + Access + Edge setup
./bin/cmux-orbit tunnel [--quick]      # Run named tunnel or ephemeral *.trycloudflare.com tunnel
./bin/cmux-orbit pair                  # Mint single-use pairing code + #e2ee= hash URL
./bin/cmux-orbit status                # Inspect cmux.sock, Cloudflare mode, and E2EE key ID
./bin/cmux-orbit doctor                # Run full runtime, security, and connectivity checks
./bin/cmux-orbit install-service       # Install auto-restarting LaunchAgent (dev.cmux.orbit)
./bin/cmux-orbit uninstall-service     # Remove LaunchAgent services
bun test                               # Run unit, E2EE, audit, and security tests
```

---

## Native Swift Companion (macOS & iOS)

`cmux-orbit` includes a pure Swift native companion package in `native/` with **zero third-party dependencies**, leveraging Apple frameworks (`SwiftUI`, `AppKit`, `Network.framework`, `UserNotifications`, `ActivityKit`, and `WidgetKit`).

- **macOS (`CmuxOrbitMac`)**: Menu Bar Extra, Spotlight Floating HUD (`⌘⇧O`), Interactive Action Notifications (`Approve (1)`, `Always Allow (2)`, `Deny (Esc)`), Dynamic Dock Badge, and direct `cmux.sock` Unix Domain Socket IPC (`NWConnection`).
- **iOS (`CmuxOrbitIOS`)**: Dynamic Island & Lock Screen Live Activities (`ActivityKit`), Lock Screen & Home Screen Widgets (`WidgetKit`), and Tactile Haptics.
- Supports Cloudflare Access Service Tokens (`CF-Access-Client-Id` / `CF-Access-Client-Secret`) alongside local Orbit auth tokens.

```bash
cd native
swift build
swift run cmux-orbit-mac
```

---

## Security & Threat Model

- **100% Loopback-Bound Origin**: `cmux-orbit` binds strictly to `127.0.0.1:4400` and refuses `0.0.0.0` exposure on untrusted Wi-Fi/LANs.
- **Anti-Bypass Reverse Proxy Guard**: Requests arriving with reverse-proxy headers (`CF-Ray`, `CF-Connecting-IP`, `X-Forwarded-For`, etc.) are **never** granted loopback trust, even though `cloudflared` connects locally over `127.0.0.1`.
- **Cryptographic Cloudflare Access Verification**: `Cf-Access-Jwt-Assertion` / `CF_Authorization` JWTs are verified in-process via Web Crypto **RS256** against your team's JWKS endpoint (`/cdn-cgi/access/certs`), checking `alg === "RS256"`, `iss`, `aud`, `exp`/`nbf`, and an explicit email allowlist (`ORBIT_ALLOWED_EMAILS`).
- **Zero-Knowledge End-to-End Encryption (AES-256-GCM + HKDF-SHA256)**: All state persisted or relayed through the optional `edge/` Cloudflare Worker & Durable Object SQLite is encrypted locally on your Mac with domain-separated HKDF keys (`snapshot`, `realtime`, `command-queue`). The E2EE master key stays in `~/.local/state/cmux-orbit/e2ee.key` (`0600`) and your browser's `localStorage`.
- **Automatic Secret Redaction & Credential Path Containment**: API keys, JWTs, Cloudflare tunnel tokens, private keys, and `.env` / `.ssh` / `.cloudflared` / `.wrangler` / `.cmuxterm` paths are blocked from file inspection and scrubbed from terminal buffers, transcripts, and git diffs.
- **Strict HTTP Hardening**: `script-src 'self'` CSP (zero inline scripts), `X-Frame-Options: DENY`, `X-Robots-Tag: noindex, nofollow`, HSTS on HTTPS, `private, no-store` media caching, `.svg` upload blocking, 15 MB upload cap, and `0700`/`0600` private media storage.

## License
MIT © Felix Isaac Lim

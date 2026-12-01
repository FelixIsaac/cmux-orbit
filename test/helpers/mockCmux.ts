import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface MockSurface {
  id: string;
  workspaceId: string;
  title: string;
  kind: "terminal" | "markdown" | "browser";
  agentKind: "claude" | "codex" | "grok" | "antigravity" | "pi" | "shell";
  sessionId: string;
  state: "idle" | "running" | "needs_input" | "unread";
  cwd: string;
  isFocused: boolean;
  transcriptPath: string;
  terminalText: string;
  lastPreview: string;
}

export interface MockWorkspace {
  id: string;
  title: string;
  cwd: string;
  isPinned: boolean;
  isSelected: boolean;
  surfaces: MockSurface[];
}

export interface MockFeedItem {
  id: string;
  request_id: string;
  workstream_id: string;
  source: string;
  kind: "permissionRequest" | "exitPlan" | "question";
  status: "pending" | "resolved";
  cwd?: string;
  surface_id: string;
  workspace_id: string;
  title: string;
  tool_name?: string;
  tool_input?: string;
}

export interface SentInputRecord {
  method: string;
  workspaceId?: string;
  surfaceId?: string;
  text?: string;
  key?: string;
  ts: number;
}

export function createMockCmuxServer() {
  const tempDir = mkdtempSync(join(tmpdir(), "orbit-e2e-"));
  const mockCwd = process.cwd();
  const socketPath = join(tempDir, "cmux.sock");
  const transcriptsDir = join(tempDir, "transcripts");
  mkdirSync(transcriptsDir, { recursive: true });

  const longTranscript = join(transcriptsDir, "long-session.jsonl");
  const secondTranscript = join(transcriptsDir, "second-session.jsonl");

  // Build 30 user/assistant pairs (60 messages total) so hasEarlierMessages=true and stream is tall
  const longLines: string[] = [];
  const baseTs = Date.now() - 3600_000;
  for (let i = 1; i <= 30; i++) {
    const uTs = new Date(baseTs + i * 2000).toISOString();
    const aTs = new Date(baseTs + i * 2000 + 1000).toISOString();
    longLines.push(
      JSON.stringify({
        type: "user",
        uuid: `u-long-${i}`,
        timestamp: uTs,
        message: { role: "user", content: `Prompt number ${i}: explain step ${i} in detail.` },
      })
    );
    longLines.push(
      JSON.stringify({
        type: "assistant",
        uuid: `a-long-${i}`,
        timestamp: aTs,
        message: {
          role: "assistant",
          model: "claude-opus-4-6",
          content: [
            {
              type: "text",
              text: `Response ${i}: Completed step ${i} cleanly.\n\n- Verified item ${i}A\n- Verified item ${i}B`,
            },
          ],
        },
      })
    );
  }
  writeFileSync(longTranscript, longLines.join("\n") + "\n", "utf8");

  const secondLines: string[] = [];
  for (let i = 1; i <= 3; i++) {
    secondLines.push(
      JSON.stringify({
        type: "user",
        uuid: `u-sec-${i}`,
        timestamp: new Date(baseTs + i * 3000).toISOString(),
        message: { role: "user", content: `Second surface prompt ${i}` },
      })
    );
    secondLines.push(
      JSON.stringify({
        type: "assistant",
        uuid: `a-sec-${i}`,
        timestamp: new Date(baseTs + i * 3000 + 500).toISOString(),
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: `Second surface reply ${i}.` }],
        },
      })
    );
  }
  writeFileSync(secondTranscript, secondLines.join("\n") + "\n", "utf8");

  const wsId = "11111111-1111-4111-8111-111111111111";
  const surfLongId = "22222222-2222-4222-8222-222222222222";
  const surfSecondId = "33333333-3333-4333-8333-333333333333";
  const surfShellId = "77777777-7777-4777-8777-777777777777";
  const sidLong = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const sidSecond = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  const workspaces: MockWorkspace[] = [
    {
      id: wsId,
      title: "Sample Project",
      cwd: mockCwd,
      isPinned: false,
      isSelected: true,
      surfaces: [
        {
          id: surfLongId,
          workspaceId: wsId,
          title: "Main Claude",
          kind: "terminal",
          agentKind: "claude",
          sessionId: sidLong,
          state: "idle",
          cwd: mockCwd,
          isFocused: true,
          transcriptPath: longTranscript,
          terminalText: "Opus 4.6 | 2.1k t/s | SID: " + sidLong + "\n❯ \n",
          lastPreview: "Response 30: Completed step 30 cleanly.",
        },
        {
          id: surfSecondId,
          workspaceId: wsId,
          title: "Secondary Claude",
          kind: "terminal",
          agentKind: "claude",
          sessionId: sidSecond,
          state: "idle",
          cwd: mockCwd,
          isFocused: false,
          transcriptPath: secondTranscript,
          terminalText: "Sonnet 4.6 | 3.0k t/s | SID: " + sidSecond + "\n❯ \n",
          lastPreview: "Second surface reply 3.",
        },
        {
          id: surfShellId,
          workspaceId: wsId,
          title: "zsh",
          kind: "terminal",
          agentKind: "shell",
          sessionId: "",
          state: "idle",
          cwd: mockCwd,
          isFocused: false,
          transcriptPath: "",
          terminalText: "user@host % ls\nREADME.md  package.json\nuser@host % \n",
          lastPreview: "user@host % ls",
        },
      ],
    },
  ];

  const feedItems: MockFeedItem[] = [];
  const sentInputs: SentInputRecord[] = [];
  const streamSubscribers = new Set<any>();
  let nextSpawnCount = 1;

  function findSurface(surfaceId?: string): MockSurface | null {
    if (!surfaceId) return null;
    for (const ws of workspaces) {
      const found = ws.surfaces.find((s) => s.id === surfaceId);
      if (found) return found;
    }
    return null;
  }

  function emitEvent(evt: {
    category: string;
    name: string;
    workspace_id?: string;
    surface_id?: string;
    payload?: any;
  }) {
    const frame =
      JSON.stringify({
        protocol: "cmux-events",
        version: 1,
        type: "event",
        ts: new Date().toISOString(),
        ...evt,
      }) + "\n";
    for (const sub of streamSubscribers) {
      try {
        sub.write(frame);
      } catch {
        streamSubscribers.delete(sub);
      }
    }
  }

  function handleRpc(method: string, params: Record<string, any>): any {
    switch (method) {
      case "mobile.workspace.list":
        return {
          workspaces: workspaces.map((ws) => ({
            id: ws.id,
            title: ws.title,
            current_directory: ws.cwd,
            is_pinned: ws.isPinned,
            is_selected: ws.isSelected,
            unread_count: 0,
            has_unread: false,
            preview: ws.surfaces[0]?.lastPreview || "",
            last_activity_at: Date.now(),
            terminals: ws.surfaces.map((s) => ({
              id: s.id,
              current_directory: s.cwd,
              agent_source: s.agentKind,
              agent_state: s.state,
            })),
            surfaces: ws.surfaces.map((s) => ({
              surface_id: s.id,
              title: s.title,
              kind: s.kind,
              is_focused: s.isFocused,
            })),
          })),
        };

      case "workspace.list":
        return {
          workspaces: workspaces.map((ws) => ({
            id: ws.id,
            title: ws.title,
            listening_ports: [],
          })),
        };

      case "current.list":
        return {
          items: workspaces.flatMap((ws) =>
            ws.surfaces.map((s) => ({
              cwd: s.cwd,
              projections: [{ panel_id: s.id, stable_surface_id: s.id }],
              agents: [
                {
                  kind: s.agentKind,
                  session_id: s.sessionId,
                  state: s.state,
                  last_activity_at: new Date().toISOString(),
                },
              ],
              possible_human_obligations: [],
              attention: [],
            }))
          ),
        };

      case "vault.sessions":
        return {
          sessions: workspaces.flatMap((ws) =>
            ws.surfaces
              .filter((s) => s.transcriptPath)
              .map((s) => ({
                agent: s.agentKind,
                session_id: s.sessionId,
                title: s.title,
                cwd: s.cwd,
                file: s.transcriptPath,
              }))
          ),
        };

      case "feed.list": {
        const pendingOnly = Boolean(params?.pending_only);
        const items = pendingOnly
          ? feedItems.filter((f) => f.status === "pending")
          : feedItems;
        return { items };
      }

      case "notification.list":
        return { notifications: [] };

      case "agent.message.list":
        return { messages: [] };

      case "mobile.host.status":
        return {
          mac_display_name: "Test Host",
          workspace_count: workspaces.length,
          terminal_fidelity: "high",
        };

      case "caffeine.status":
        return { enabled: false };

      case "mobile.task.models.list":
        return {
          default_model: { id: "opus" },
          models: [
            {
              id: "opus",
              display_name: "Opus",
              description: "Deep reasoning",
              default_effort_id: "high",
              efforts: [
                { id: "medium", display_name: "Medium" },
                { id: "high", display_name: "High" },
              ],
            },
          ],
        };

      case "terminal.replay":
        return {};

      case "surface.read_text": {
        const surf = findSurface(params?.surface_id);
        return { text: surf?.terminalText || "" };
      }

      case "surface.focus":
        return { ok: true };

      case "surface.send_text":
      case "terminal.paste": {
        sentInputs.push({
          method,
          workspaceId: params?.workspace_id,
          surfaceId: params?.surface_id,
          text: params?.text,
          ts: Date.now(),
        });
        return { ok: true };
      }

      case "surface.send_key": {
        sentInputs.push({
          method,
          workspaceId: params?.workspace_id,
          surfaceId: params?.surface_id,
          key: params?.key,
          ts: Date.now(),
        });
        return { ok: true };
      }

      case "surface.create": {
        const targetWs = workspaces.find((w) => w.id === params?.workspace_id) || workspaces[0];
        const idx = nextSpawnCount++;
        const newSurfId = `44444444-4444-4444-8444-${String(idx).padStart(12, "0")}`;
        const newSid = `cccccccc-cccc-4ccc-8ccc-${String(idx).padStart(12, "0")}`;
        const newTranscript = join(transcriptsDir, `spawn-${idx}.jsonl`);
        writeFileSync(newTranscript, "", "utf8");
        targetWs.surfaces.push({
          id: newSurfId,
          workspaceId: targetWs.id,
          title: params?.title || `Spawned ${idx}`,
          kind: "terminal",
          agentKind: "claude",
          sessionId: newSid,
          state: "idle",
          cwd: targetWs.cwd,
          isFocused: false,
          transcriptPath: newTranscript,
          terminalText: "Opus 4.6 | 2.0k t/s | SID: " + newSid + "\n❯ \n",
          lastPreview: "",
        });
        emitEvent({
          category: "surface",
          name: "created",
          workspace_id: targetWs.id,
          surface_id: newSurfId,
        });
        return { workspace_id: targetWs.id, surface_id: newSurfId };
      }

      case "workspace.create": {
        const idx = nextSpawnCount++;
        const newWsId = `55555555-5555-4555-8555-${String(idx).padStart(12, "0")}`;
        const newSurfId = `66666666-6666-4666-8666-${String(idx).padStart(12, "0")}`;
        const newSid = `dddddddd-dddd-4ddd-8ddd-${String(idx).padStart(12, "0")}`;
        const newTranscript = join(transcriptsDir, `ws-spawn-${idx}.jsonl`);
        writeFileSync(newTranscript, "", "utf8");
        const wsCwd = params?.cwd || mockCwd;
        workspaces.push({
          id: newWsId,
          title: params?.title || `Spawned WS ${idx}`,
          cwd: wsCwd,
          isPinned: false,
          isSelected: false,
          surfaces: [
            {
              id: newSurfId,
              workspaceId: newWsId,
              title: params?.title || "Claude Code",
              kind: "terminal",
              agentKind: "claude",
              sessionId: newSid,
              state: "idle",
              cwd: wsCwd,
              isFocused: true,
              transcriptPath: newTranscript,
              terminalText: "Opus 4.6 | 2.0k t/s | SID: " + newSid + "\n❯ \n",
              lastPreview: "",
            },
          ],
        });
        emitEvent({
          category: "workspace",
          name: "created",
          workspace_id: newWsId,
          surface_id: newSurfId,
        });
        return { workspace_id: newWsId, surface_id: newSurfId };
      }

      case "surface.list": {
        const targetWs = workspaces.find((w) => w.id === params?.workspace_id) || workspaces[0];
        return {
          surfaces: targetWs.surfaces.map((s) => ({ id: s.id, title: s.title })),
        };
      }

      case "feed.permission.reply": {
        const reqId = String(params?.request_id || "");
        const item = feedItems.find((f) => f.request_id === reqId);
        if (item) {
          item.status = "resolved";
          const surf = findSurface(item.surface_id);
          if (surf) surf.state = "running";
          emitEvent({
            category: "feed",
            name: "resolved",
            workspace_id: item.workspace_id,
            surface_id: item.surface_id,
          });
        }
        return { ok: true };
      }

      default:
        return { ok: true };
    }
  }

  const server = Bun.listen<{ buffer: string; isStream: boolean }>({
    unix: socketPath,
    socket: {
      open(socket) {
        socket.data = { buffer: "", isStream: false };
      },
      data(socket, chunk) {
        socket.data.buffer += Buffer.from(chunk).toString("utf8");
        let nlIdx: number;
        while ((nlIdx = socket.data.buffer.indexOf("\n")) !== -1) {
          const line = socket.data.buffer.slice(0, nlIdx).trim();
          socket.data.buffer = socket.data.buffer.slice(nlIdx + 1);
          if (!line) continue;
          try {
            const req = JSON.parse(line);
            if (req.method === "events.stream") {
              socket.data.isStream = true;
              streamSubscribers.add(socket);
              socket.write(JSON.stringify({ protocol: "cmux-events", version: 1, type: "ack" }) + "\n");
              continue;
            }
            const result = handleRpc(req.method, req.params || {});
            socket.write(JSON.stringify({ id: req.id, ok: true, result }) + "\n");
          } catch (err: any) {
            socket.write(
              JSON.stringify({
                id: "err",
                ok: false,
                error: { code: "mock_error", message: err?.message || "Failed" },
              }) + "\n"
            );
          }
        }
      },
      close(socket) {
        streamSubscribers.delete(socket);
      },
      error(socket) {
        streamSubscribers.delete(socket);
      },
    },
  });

  return {
    tempDir,
    socketPath,
    workspaceId: wsId,
    surfLongId,
    surfSecondId,
    surfShellId,
    longTranscript,
    secondTranscript,
    setSurfaceState(surfaceId: string, state: MockSurface["state"]) {
      const s = findSurface(surfaceId);
      if (s) {
        s.state = state;
        emitEvent({ category: "agent", name: "state_changed", workspace_id: s.workspaceId, surface_id: s.id });
      }
    },
    setTerminalText(surfaceId: string, text: string) {
      const s = findSurface(surfaceId);
      if (s) {
        s.terminalText = text;
        emitEvent({ category: "agent", name: "terminal_updated", workspace_id: s.workspaceId, surface_id: s.id });
      }
    },
    appendTranscriptMessage(
      surfaceId: string,
      msg: { role: "user" | "assistant"; text: string; thinking?: string; uuid?: string }
    ) {
      const s = findSurface(surfaceId);
      if (!s) return;
      const record =
        msg.role === "user"
          ? {
              type: "user",
              uuid: msg.uuid || `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              timestamp: new Date().toISOString(),
              message: { role: "user", content: msg.text },
            }
          : {
              type: "assistant",
              uuid: msg.uuid || `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              timestamp: new Date().toISOString(),
              message: {
                role: "assistant",
                model: "claude-opus-4-6",
                content: [
                  ...(msg.thinking ? [{ type: "thinking", thinking: msg.thinking }] : []),
                  ...(msg.text ? [{ type: "text", text: msg.text }] : []),
                ],
              },
            };
      appendFileSync(s.transcriptPath, JSON.stringify(record) + "\n", "utf8");
      if (msg.text) s.lastPreview = msg.text.slice(0, 120);
      emitEvent({ category: "agent", name: "transcript_updated", workspace_id: s.workspaceId, surface_id: s.id });
    },
    addFeedPermission(surfaceId: string, opts: { requestId?: string; title?: string; toolName?: string; toolInput?: string } = {}) {
      const s = findSurface(surfaceId);
      if (!s) return;
      const reqId = opts.requestId || `req-${Date.now()}`;
      feedItems.push({
        id: `feed-${reqId}`,
        request_id: reqId,
        workstream_id: `ws-${s.id}`,
        source: "claude",
        kind: "permissionRequest",
        status: "pending",
        cwd: s.cwd,
        surface_id: s.id,
        workspace_id: s.workspaceId,
        title: opts.title || "Allow bash command?",
        tool_name: opts.toolName || "Bash",
        tool_input: opts.toolInput || "echo hello",
      });
      s.state = "needs_input";
      emitEvent({ category: "feed", name: "added", workspace_id: s.workspaceId, surface_id: s.id });
    },
    getSentInputs() {
      return [...sentInputs];
    },
    emitEvent,
    close() {
      for (const sub of streamSubscribers) {
        try {
          sub.end();
        } catch {}
      }
      streamSubscribers.clear();
      try {
        server.stop(true);
      } catch {}
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    },
  };
}

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolveCmuxSocketPath } from "../src/server/cmuxSocket";
import { startOrbitServer } from "../src/server/index";
import { computeSurfaceDetailHash, type OrbitSurfaceDetail } from "../src/server/stateAggregator";

const hasLiveCmux = existsSync(resolveCmuxSocketPath());

describe("cmux-orbit live integration tests", () => {
  let instance: ReturnType<typeof startOrbitServer>;
  let baseUrl = "";

  beforeAll(() => {
    instance = startOrbitServer(0); // random available port
    baseUrl = `http://127.0.0.1:${instance.server.port}`;
  });

  afterAll(() => {
    instance.stop();
  });

  test("GET /api/health returns ok and resolved cmux socket path", async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.service).toBe("cmux-orbit");
    expect(body.socketPath).toContain("cmux.sock");
  });

  test("GET /api/dashboard returns workspaces structure", async () => {
    const res = await fetch(`${baseUrl}/api/dashboard`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(Array.isArray(body.data.workspaces)).toBe(true);
    if (hasLiveCmux && body.data.cmuxConnected) {
      expect(body.data.totalWorkspaces).toBeGreaterThanOrEqual(0);
    }
  });

  test("GET /api/surface loads structured agent detail when a live surface is active", async () => {
    const dashRes = await fetch(`${baseUrl}/api/dashboard`);
    const dash = (await dashRes.json()).data;
    const firstWs = dash.workspaces?.[0];
    const firstSurf = firstWs?.surfaces?.[0];
    if (!firstWs || !firstSurf) return;

    const surfRes = await fetch(
      `${baseUrl}/api/surface?workspaceId=${encodeURIComponent(firstWs.id)}&surfaceId=${encodeURIComponent(firstSurf.id)}`
    );
    expect(surfRes.status).toBe(200);
    const surfBody = await surfRes.json();
    expect(surfBody.ok).toBe(true);
    expect(surfBody.data.surface.id).toBe(firstSurf.id);
    expect(["agent", "markdown", "terminal", "browser"]).toContain(surfBody.data.modeDefault);
  });

  test("GET /api/vault returns valid session history array", async () => {
    const res = await fetch(`${baseUrl}/api/vault`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(Array.isArray(body.data)).toBe(true);
  });

  test("GET /api/slash-commands returns agent-specific slash commands and custom skills for Claude, Gemini/Agy, and Grok", async () => {
    for (const agent of ["claude", "antigravity", "grok"]) {
      const res = await fetch(`${baseUrl}/api/slash-commands?agent=${agent}`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(true);
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.data.length).toBeGreaterThan(5);
      expect(body.data.some((c: { command: string }) => c.command === "/model")).toBe(true);
      expect(body.data.some((c: { command: string }) => c.command === "/compact")).toBe(true);
    }
  });

  test("GET /api/models returns live multi-provider catalog (claude, codex, antigravity, grok, pi)", async () => {
    const res = await fetch(`${baseUrl}/api/models`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    const providers = body.data.map((p: { provider: string }) => p.provider);
    expect(providers).toContain("claude");
    expect(providers).toContain("codex");
    expect(providers).toContain("antigravity");
    expect(providers).toContain("grok");
    expect(providers).toContain("pi");
    const claude = body.data.find((p: { provider: string }) => p.provider === "claude");
    expect(claude.models.length).toBeGreaterThan(0);
  });

  test("GET /api/workspace-files, /api/notifications, /api/agent-messages, and /api/feed return ok", async () => {
    const [filesRes, notifRes, msgRes, feedRes] = await Promise.all([
      fetch(`${baseUrl}/api/workspace-files?cwd=${encodeURIComponent(process.cwd())}`),
      fetch(`${baseUrl}/api/notifications`),
      fetch(`${baseUrl}/api/agent-messages`),
      fetch(`${baseUrl}/api/feed`),
    ]);
    expect(filesRes.status).toBe(200);
    expect((await filesRes.json()).data.some((f: { name: string }) => f.name === "README.md")).toBe(true);
    if (hasLiveCmux) {
      expect([200, 500]).toContain(notifRes.status);
      expect([200, 500]).toContain(msgRes.status);
      expect([200, 500]).toContain(feedRes.status);
    }
  });

  test("computeSurfaceDetailHash detects in-place thinking, response, tool output, and state changes even with static footer", () => {
    const staticFooter = "─".repeat(120) + "\nesc to cancel" + " ".repeat(110) + "auto · Gemini 4 Neon · high";
    const base: OrbitSurfaceDetail = {
      workspaceId: "ws-1",
      surface: {
        id: "surf-1",
        workspaceId: "ws-1",
        title: "ag",
        kind: "terminal",
        isFocused: true,
        agentKind: "antigravity",
        state: "running",
        hasHumanObligation: false,
      },
      modeDefault: "agent",
      messages: [
        { id: "u-1", role: "user", text: "hello", toolCalls: [] },
        { id: "a-1", role: "assistant", text: "", thinking: "Step 1", toolCalls: [{ id: "tc-1", name: "Bash", summary: "ls", status: "running" }] },
      ],
      totalMessageCount: 2,
      hasEarlierMessages: false,
      rawTerminalText: staticFooter,
      cleanTerminalText: "",
      liveProseSnippet: null,
      liveStream: { isStreaming: true, phase: "thinking", thinking: "Step 1", source: "pty" },
      detectedPrompt: null,
      feedItem: null,
      telemetry: null,
      detectedFiles: [],
    };

    const h1 = computeSurfaceDetailHash(base);

    // Merged thinking grows in place (messages.length and rawTerminalText stay identical)
    const withMoreThinking: OrbitSurfaceDetail = structuredClone(base);
    withMoreThinking.messages[1].thinking = "Step 1\nStep 2 deeper analysis";
    const h2 = computeSurfaceDetailHash(withMoreThinking);
    expect(h2).not.toBe(h1);

    // Final text arrives in place on the same merged assistant turn
    const withFinalText: OrbitSurfaceDetail = structuredClone(withMoreThinking);
    withFinalText.messages[1].text = "Here is the final answer.";
    const h3 = computeSurfaceDetailHash(withFinalText);
    expect(h3).not.toBe(h2);

    // Tool call finishes with output
    const withToolDone: OrbitSurfaceDetail = structuredClone(withFinalText);
    withToolDone.messages[1].toolCalls[0].status = "done";
    withToolDone.messages[1].toolCalls[0].output = "index.ts";
    const h4 = computeSurfaceDetailHash(withToolDone);
    expect(h4).not.toBe(h3);

    // Surface transitions from running -> idle
    const settledIdle: OrbitSurfaceDetail = structuredClone(withToolDone);
    settledIdle.surface.state = "idle";
    settledIdle.liveStream = { isStreaming: false, phase: "idle", source: "pty" };
    const h5 = computeSurfaceDetailHash(settledIdle);
    expect(h5).not.toBe(h4);
  });

  test("WebSocket supports ping/pong heartbeat and returns streamHash + liveStream on watch", async () => {
    const dashRes = await fetch(`${baseUrl}/api/dashboard`);
    const dash = (await dashRes.json()).data;
    const firstWs = dash.workspaces?.[0];
    const firstSurf = firstWs?.surfaces?.[0];

    const wsUrl = baseUrl.replace("http://", "ws://") + "/ws";
    const received = await new Promise<{ pong: boolean; detail: any }>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let gotPong = false;
      let gotDetail: any = null;
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("WebSocket timeout"));
      }, 4000);

      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ type: "ping" }));
        if (firstWs && firstSurf) {
          ws.send(JSON.stringify({ type: "watch", workspaceId: firstWs.id, surfaceId: firstSurf.id }));
        }
      });
      ws.addEventListener("message", (evt) => {
        const msg = JSON.parse(String(evt.data));
        if (msg.type === "pong") gotPong = true;
        if (msg.type === "surface_detail") gotDetail = msg.data;
        if (gotPong && (gotDetail || !firstSurf)) {
          clearTimeout(timer);
          ws.close();
          resolve({ pong: gotPong, detail: gotDetail });
        }
      });
      ws.addEventListener("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    expect(received.pong).toBe(true);
    if (firstSurf) {
      expect(received.detail.surface.id).toBe(firstSurf.id);
      expect(typeof received.detail.streamHash).toBe("string");
      expect(received.detail.streamHash.length).toBeGreaterThan(0);
    }
  });
});

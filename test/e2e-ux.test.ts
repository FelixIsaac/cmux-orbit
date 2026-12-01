import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getOrCreateOrbitAuthToken, mintPairingCode, startOrbitServer } from "../src/server/index";
import { resetStateCachesForTests } from "../src/server/stateAggregator";
import { clearTranscriptCacheForTests } from "../src/server/transcriptEngine";
import { createMockCmuxServer } from "./helpers/mockCmux";
import { findChromiumExecutable, launchCdpBrowser, type CdpBrowser } from "./helpers/cdpBrowser";

setDefaultTimeout(30_000);

const chromiumPath = findChromiumExecutable();

describe("cmux-orbit E2E application workflows & UX", () => {
  let prevSocketEnv: string | undefined;
  let prevRequireAuth: string | undefined;
  let prevTelemetryEnv: string | undefined;
  let telemetryTempDir = "";
  let telemetryFile = "";
  let mockCmux: ReturnType<typeof createMockCmuxServer>;
  let orbit: ReturnType<typeof startOrbitServer>;
  let baseUrl = "";
  let authToken = "";
  let browser: CdpBrowser | null = null;

  beforeAll(async () => {
    prevSocketEnv = process.env.CMUX_SOCKET_PATH;
    prevRequireAuth = process.env.ORBIT_REQUIRE_AUTH;
    prevTelemetryEnv = process.env.ORBIT_TELEMETRY_FILE;

    telemetryTempDir = mkdtempSync(join(tmpdir(), "orbit-e2e-telem-"));
    telemetryFile = join(telemetryTempDir, "telemetry.jsonl");
    process.env.ORBIT_TELEMETRY_FILE = telemetryFile;

    resetStateCachesForTests();
    clearTranscriptCacheForTests();

    mockCmux = createMockCmuxServer();
    process.env.CMUX_SOCKET_PATH = mockCmux.socketPath;

    orbit = startOrbitServer(0);
    baseUrl = `http://127.0.0.1:${orbit.server.port}`;
    authToken = getOrCreateOrbitAuthToken();

    // Wait briefly for CmuxEventStream to connect and warm vault session paths
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${baseUrl}/api/vault`, { headers: { "X-Orbit-Token": authToken } });

    if (chromiumPath) {
      browser = await launchCdpBrowser(chromiumPath);
    }
  });

  afterAll(async () => {
    if (browser) {
      await browser.close();
      browser = null;
    }
    orbit?.stop();
    mockCmux?.close();

    if (prevSocketEnv === undefined) delete process.env.CMUX_SOCKET_PATH;
    else process.env.CMUX_SOCKET_PATH = prevSocketEnv;

    if (prevRequireAuth === undefined) delete process.env.ORBIT_REQUIRE_AUTH;
    else process.env.ORBIT_REQUIRE_AUTH = prevRequireAuth;

    if (prevTelemetryEnv === undefined) delete process.env.ORBIT_TELEMETRY_FILE;
    else process.env.ORBIT_TELEMETRY_FILE = prevTelemetryEnv;

    try {
      rmSync(telemetryTempDir, { recursive: true, force: true });
    } catch {}

    resetStateCachesForTests();
    clearTranscriptCacheForTests();
  });

  test("WebSocket automatically pushes live surface_detail and dashboard updates without manual refresh", async () => {
    const wsUrl = baseUrl.replace("http://", "ws://") + "/ws";
    const receivedDetails: any[] = [];
    const receivedDashboards: any[] = [];

    const ws = new WebSocket(wsUrl, {
      headers: { Cookie: `orbit_auth=${authToken}` },
    } as any);

    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("WS open timeout")), 4000);
      ws.addEventListener("open", () => {
        clearTimeout(t);
        ws.send(
          JSON.stringify({
            type: "watch",
            workspaceId: mockCmux.workspaceId,
            surfaceId: mockCmux.surfSecondId,
            limit: 40,
          })
        );
        resolve();
      });
      ws.addEventListener("message", (evt) => {
        const msg = JSON.parse(String(evt.data));
        if (msg.type === "surface_detail") receivedDetails.push(msg.data);
        if (msg.type === "dashboard") receivedDashboards.push(msg.data);
      });
    });

    // Wait for initial surface_detail
    const waitStart = Date.now();
    while (receivedDetails.length < 1 && Date.now() - waitStart < 4000) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(receivedDetails.length).toBeGreaterThanOrEqual(1);
    const initialMsgCount = receivedDetails[receivedDetails.length - 1].messages.length;

    // Now simulate an agent streaming & finishing a reply WITHOUT calling ws.send({type: "refresh"})
    const dashCountBefore = receivedDashboards.length;
    mockCmux.setSurfaceState(mockCmux.surfSecondId, "running");
    mockCmux.appendTranscriptMessage(mockCmux.surfSecondId, {
      role: "user",
      text: "Auto-push test prompt",
    });
    mockCmux.appendTranscriptMessage(mockCmux.surfSecondId, {
      role: "assistant",
      thinking: "Reasoning over auto-push",
      text: "Auto-pushed live assistant response!",
    });
    mockCmux.setSurfaceState(mockCmux.surfSecondId, "idle");

    const pushDeadline = Date.now() + 5000;
    while (Date.now() < pushDeadline) {
      const latest = receivedDetails[receivedDetails.length - 1];
      const hasAutoReply = (latest?.messages || []).some((m: any) =>
        (m.text || "").includes("Auto-pushed live assistant response!")
      );
      if (hasAutoReply && receivedDashboards.length > dashCountBefore) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    ws.close();

    const finalDetail = receivedDetails[receivedDetails.length - 1];
    expect(finalDetail.messages.length).toBeGreaterThan(initialMsgCount);
    expect(
      finalDetail.messages.some((m: any) =>
        (m.text || "").includes("Auto-pushed live assistant response!")
      )
    ).toBe(true);
    expect(receivedDashboards.length).toBeGreaterThan(dashCountBefore);
  });

  if (chromiumPath) {
    test("Desktop boots with zero console/page errors, connects WS, and lands at newest message", async () => {
      const page = await browser!.newPage({
        width: 1280,
        height: 800,
        cookies: [{ name: "orbit_auth", value: authToken, url: baseUrl }],
      });
      try {
        await page.goto(baseUrl + "/");
        await page.waitFor(`Boolean(document.querySelector(".conn-dot.live"))`);
        await page.waitFor(`document.querySelectorAll(".turn").length >= 10`);
        await page.waitForTimeout(120);

        const metrics = await page.evaluate(`(() => {
          const b = document.getElementById("stage-body");
          const turns = Array.from(document.querySelectorAll(".turn"));
          return {
            turns: turns.length,
            lastTurnText: turns[turns.length - 1]?.textContent || "",
            scrollTop: b.scrollTop,
            scrollHeight: b.scrollHeight,
            clientHeight: b.clientHeight,
            distFromBottom: b.scrollHeight - b.scrollTop - b.clientHeight,
          };
        })()`);

        expect(page.consoleErrors).toEqual([]);
        expect(page.pageErrors).toEqual([]);
        expect(metrics.lastTurnText).toContain("Response 30");
        expect(metrics.scrollHeight).toBeGreaterThan(1000);
        expect(metrics.distFromBottom).toBeLessThanOrEqual(8);
      } finally {
        await page.close();
      }
    }, 15_000);

    test("Mobile tapping already-preselected surface opens detail scrolled to newest message", async () => {
      const page = await browser!.newPage({
        width: 390,
        height: 844,
        cookies: [{ name: "orbit_auth", value: authToken, url: baseUrl }],
      });
      try {
        await page.goto(baseUrl + "/");
        await page.waitFor(`document.querySelectorAll(".surface-row").length >= 2`);
        await page.waitForTimeout(150);

        const initialView = await page.evaluate(`document.getElementById("app").dataset.mobileView`);
        expect(initialView).toBe("list");

        // Tap the FIRST surface row (which applyDashboard already pre-selected in the background!)
        await page.click(`.surface-row[data-select-surface="${mockCmux.surfLongId}"]`);
        await page.waitFor(`document.getElementById("app").dataset.mobileView === "detail"`);
        await page.waitFor(
          `(() => {
            const b = document.getElementById("stage-body");
            return b && b.clientHeight > 0 && (b.scrollHeight - b.scrollTop - b.clientHeight) <= 10;
          })()`
        );

        const metrics = await page.evaluate(`(() => {
          const b = document.getElementById("stage-body");
          return {
            scrollTop: b.scrollTop,
            scrollHeight: b.scrollHeight,
            clientHeight: b.clientHeight,
            distFromBottom: b.scrollHeight - b.scrollTop - b.clientHeight,
          };
        })()`);

        expect(page.consoleErrors).toEqual([]);
        expect(page.pageErrors).toEqual([]);
        expect(metrics.scrollTop).toBeGreaterThan(500);
        expect(metrics.distFromBottom).toBeLessThanOrEqual(8);
      } finally {
        await page.close();
      }
    }, 15_000);

    test("Multi-turn live streaming UX updates without refresh and reconciles optimistic turns", async () => {
      const page = await browser!.newPage({
        width: 1280,
        height: 800,
        cookies: [{ name: "orbit_auth", value: authToken, url: baseUrl }],
      });
      try {
        await page.goto(baseUrl + "/");
        await page.waitFor(`Boolean(document.querySelector(".conn-dot.live"))`);
        await page.waitFor(`document.querySelectorAll(".turn").length >= 10`);

        // Turn 1: User sends a prompt
        const prompt1 = "Live E2E prompt one: summarize status";
        await page.type("#composer-input", prompt1);
        await page.pressEnter("#composer-input");

        // Optimistic user turn + live footer must appear immediately
        await page.waitFor(
          `Array.from(document.querySelectorAll(".turn-user")).some(el => el.textContent.includes(${JSON.stringify(prompt1)}))`
        );
        const composerCleared = await page.evaluate(`document.getElementById("composer-input").value`);
        expect(composerCleared).toBe("");

        // Wait for send_prompt RPC to land at mock cmux before simulating agent streaming
        const waitPrompt1 = Date.now() + 4000;
        while (!mockCmux.getSentInputs().some((i) => (i.text || "").includes(prompt1)) && Date.now() < waitPrompt1) {
          await new Promise((r) => setTimeout(r, 25));
        }

        // Simulate agent running + streaming live thinking & prose on PTY before JSONL settles
        mockCmux.setTerminalText(
          mockCmux.surfLongId,
          `❯ ${prompt1}\n○ Thought for 2s (Checking workspace files)\n✦ Streaming partial answer one...\n✻ Thinking… (esc to interrupt)\n`
        );
        mockCmux.setSurfaceState(mockCmux.surfLongId, "running");

        await page.waitFor(
          `document.body.innerText.includes("Streaming partial answer one...")`
        );

        // Now write canonical user + assistant turns into transcript JSONL and settle idle
        mockCmux.appendTranscriptMessage(mockCmux.surfLongId, { role: "user", text: prompt1 });
        mockCmux.appendTranscriptMessage(mockCmux.surfLongId, {
          role: "assistant",
          thinking: "Checked workspace files",
          text: "Final answer one delivered live!",
        });
        mockCmux.setTerminalText(mockCmux.surfLongId, `❯ \n`);
        mockCmux.setSurfaceState(mockCmux.surfLongId, "idle");

        // Must appear automatically WITHOUT any page reload, and without duplicate user bubbles
        await page.waitFor(
          `document.body.innerText.includes("Final answer one delivered live!")`
        );
        await page.waitFor(
          `!document.querySelector('[data-turn-key="pending-user"]')`
        );

        const turn1State = await page.evaluate(`(() => {
          const b = document.getElementById("stage-body");
          const matchingUsers = Array.from(document.querySelectorAll(".turn-user")).filter(el => el.textContent.includes(${JSON.stringify(prompt1)}));
          return {
            matchingUserCount: matchingUsers.length,
            distFromBottom: b.scrollHeight - b.scrollTop - b.clientHeight,
            composerDisabled: document.getElementById("composer-input").disabled,
          };
        })()`);
        expect(turn1State.matchingUserCount).toBe(1);
        expect(turn1State.distFromBottom).toBeLessThanOrEqual(8);
        expect(turn1State.composerDisabled).toBe(false);

        // Turn 2: User immediately types and sends a follow-up prompt without refreshing
        const prompt2 = "Follow-up prompt two: confirm";
        await page.type("#composer-input", prompt2);
        await page.pressEnter("#composer-input");

        await page.waitFor(
          `Array.from(document.querySelectorAll(".turn-user")).some(el => el.textContent.includes(${JSON.stringify(prompt2)}))`
        );
        const waitPrompt2 = Date.now() + 4000;
        while (!mockCmux.getSentInputs().some((i) => (i.text || "").includes(prompt2)) && Date.now() < waitPrompt2) {
          await new Promise((r) => setTimeout(r, 25));
        }

        mockCmux.setSurfaceState(mockCmux.surfLongId, "running");
        mockCmux.appendTranscriptMessage(mockCmux.surfLongId, { role: "user", text: prompt2 });
        mockCmux.appendTranscriptMessage(mockCmux.surfLongId, {
          role: "assistant",
          text: "Follow-up answer two delivered live!",
        });
        mockCmux.setSurfaceState(mockCmux.surfLongId, "idle");

        await page.waitFor(
          `document.body.innerText.includes("Follow-up answer two delivered live!")`
        );
        await page.waitFor(
          `(() => {
            const b = document.getElementById("stage-body");
            return (b.scrollHeight - b.scrollTop - b.clientHeight) <= 10;
          })()`
        );

        expect(page.consoleErrors).toEqual([]);
        expect(page.pageErrors).toEqual([]);
      } finally {
        await page.close();
      }
    }, 15_000);

    test("Scroll-up preserves reading position, shows Jump-to-latest pill, and Feed approval keeps bottom pin", async () => {
      const page = await browser!.newPage({
        width: 1280,
        height: 800,
        cookies: [{ name: "orbit_auth", value: authToken, url: baseUrl }],
      });
      try {
        await page.goto(baseUrl + "/");
        await page.waitFor(`Boolean(document.querySelector(".conn-dot.live"))`);
        await page.waitFor(`document.querySelectorAll(".turn").length >= 10`);
        await page.waitForTimeout(120);

        // User scrolls up to read earlier history
        await page.evaluate(`(() => {
          const b = document.getElementById("stage-body");
          b.scrollTop = 120;
          b.dispatchEvent(new Event("scroll"));
        })()`);

        await page.waitFor(
          `Boolean(document.querySelector("#scroll-to-bottom-btn.visible"))`
        );

        // New assistant message arrives while user is scrolled up -> must NOT hijack scrollTop
        mockCmux.appendTranscriptMessage(mockCmux.surfLongId, {
          role: "assistant",
          text: "Background update while scrolled up.",
        });
        await page.waitFor(
          `document.body.innerText.includes("Background update while scrolled up.")`
        );
        await page.waitForTimeout(100);

        const scrollWhileReading = await page.evaluate(`document.getElementById("stage-body").scrollTop`);
        expect(scrollWhileReading).toBeLessThan(300);

        // Click Jump-to-latest button -> snaps to bottom and hides pill
        await page.click("#scroll-to-bottom-btn");
        await page.waitFor(
          `(() => {
            const b = document.getElementById("stage-body");
            const btn = document.getElementById("scroll-to-bottom-btn");
            return (b.scrollHeight - b.scrollTop - b.clientHeight) <= 12 && !btn.classList.contains("visible");
          })()`
        );

        // Pending permission card appears in #stage-feed, shrinking #stage-body -> ResizeObserver keeps stream pinned
        mockCmux.addFeedPermission(mockCmux.surfLongId, {
          requestId: "req-e2e-1",
          title: "Run echo hello?",
          toolName: "Bash",
          toolInput: "echo hello",
        });

        await page.waitFor(`Boolean(document.querySelector('[data-feed-perm="once"]'))`);
        await page.waitForTimeout(150);

        const distWithFeed = await page.evaluate(`(() => {
          const b = document.getElementById("stage-body");
          return b.scrollHeight - b.scrollTop - b.clientHeight;
        })()`);
        expect(distWithFeed).toBeLessThanOrEqual(12);

        // Approve the permission -> feed card disappears live
        await page.click('[data-feed-perm="once"]');
        await page.waitFor(`!document.querySelector('[data-feed-perm="once"]')`);
        mockCmux.setSurfaceState(mockCmux.surfLongId, "idle");
        await page.waitForTimeout(100);

        expect(page.consoleErrors).toEqual([]);
        expect(page.pageErrors).toEqual([]);
      } finally {
        await page.close();
      }
    }, 15_000);

    test("Surface switching preserves per-surface drafts, Load Earlier preserves anchor, and Spawn auto-opens", async () => {
      const page = await browser!.newPage({
        width: 1280,
        height: 800,
        cookies: [{ name: "orbit_auth", value: authToken, url: baseUrl }],
      });
      try {
        await page.goto(baseUrl + "/");
        await page.waitFor(`Boolean(document.querySelector(".conn-dot.live"))`);
        await page.waitFor(`document.querySelectorAll(".turn").length >= 10`);

        // Type draft in Surface 1
        await page.type("#composer-input", "Draft for main surface");

        // Switch to Surface 2
        await page.click(`.surface-row[data-select-surface="${mockCmux.surfSecondId}"]`);
        await page.waitFor(
          `document.body.innerText.includes("Second surface reply 3.") && !document.body.innerText.includes("Response 30")`
        );
        const draftOnSecond = await page.evaluate(`document.getElementById("composer-input").value`);
        expect(draftOnSecond).toBe("");

        // Switch back to Surface 1 -> draft restored
        await page.click(`.surface-row[data-select-surface="${mockCmux.surfLongId}"]`);
        await page.waitFor(`document.body.innerText.includes("Response 30")`);
        const restoredDraft = await page.evaluate(`document.getElementById("composer-input").value`);
        expect(restoredDraft).toBe("Draft for main surface");

        // Scroll to top and click Load earlier turns -> scroll anchor preserved (not jumped to bottom)
        await page.evaluate(`(() => {
          const b = document.getElementById("stage-body");
          b.scrollTop = 0;
          b.dispatchEvent(new Event("scroll"));
        })()`);
        await page.waitFor(`Boolean(document.querySelector("[data-load-earlier]"))`);
        await page.click("[data-load-earlier]");
        await page.waitFor(`document.body.innerText.includes("Prompt number 1:")`);
        await page.waitForTimeout(150);

        const afterLoadEarlier = await page.evaluate(`(() => {
          const b = document.getElementById("stage-body");
          return {
            scrollTop: b.scrollTop,
            distFromBottom: b.scrollHeight - b.scrollTop - b.clientHeight,
          };
        })()`);
        expect(afterLoadEarlier.scrollTop).toBeGreaterThan(200);
        expect(afterLoadEarlier.distFromBottom).toBeGreaterThan(500);

        // Open Spawn modal, spawn a new tab in current workspace, and verify it auto-selects!
        await page.click('[data-open-modal="spawn"]');
        await page.waitFor(`Boolean(document.querySelector("#spawn-form"))`);
        await page.click('[data-spawn-target="surface"]');
        await page.evaluate(`(() => {
          const inp = document.querySelector('#spawn-form [data-spawn-field="title"]');
          if (inp) {
            inp.value = "Auto-Selected New Tab";
            inp.dispatchEvent(new Event("input", { bubbles: true }));
          }
        })()`);
        await page.evaluate(`document.getElementById("spawn-form").requestSubmit()`);

        await page.waitFor(
          `document.querySelector(".stage-title")?.textContent?.includes("Auto-Selected New Tab")`
        );

        expect(page.consoleErrors).toEqual([]);
        expect(page.pageErrors).toEqual([]);
      } finally {
        await page.close();
      }
    }, 15_000);

    test("Auth login form & /pair?code= flow set HttpOnly cookie and connect live WebSocket", async () => {
      const savedRequireAuth = process.env.ORBIT_REQUIRE_AUTH;
      process.env.ORBIT_REQUIRE_AUTH = "1";
      const page1 = await browser!.newPage({ width: 1280, height: 800 });
      try {
        await page1.goto(`${baseUrl}/`);
        await page1.waitFor(`Boolean(document.querySelector('form[action="/api/auth/login"] input[name="token"]'))`);
        await page1.type('input[name="token"]', authToken);
        await page1.evaluate(`document.querySelector('form[action="/api/auth/login"]').submit()`);
        await page1.waitFor(`Boolean(document.querySelector(".conn-dot.live"))`, 8000);
        await page1.waitFor(`document.querySelectorAll(".surface-row").length >= 2`, 8000);

        expect(page1.consoleErrors).toEqual([]);
        expect(page1.pageErrors).toEqual([]);
      } finally {
        await page1.close();
      }

      const page2 = await browser!.newPage({ width: 1280, height: 800 });
      try {
        const pairCode = mintPairingCode();
        await page2.goto(`${baseUrl}/pair?code=${encodeURIComponent(pairCode)}`);
        await page2.waitFor(`Boolean(document.querySelector(".conn-dot.live"))`, 8000);
        await page2.waitFor(`document.querySelectorAll(".surface-row").length >= 2`, 8000);

        expect(page2.consoleErrors).toEqual([]);
        expect(page2.pageErrors).toEqual([]);
      } finally {
        if (savedRequireAuth === undefined) delete process.env.ORBIT_REQUIRE_AUTH;
        else process.env.ORBIT_REQUIRE_AUTH = savedRequireAuth;
        await page2.close();
      }
    }, 15_000);

    test("Session reload persistence, popover click-outside dismissal, Ctrl+K search, and shell CLI default", async () => {
      const page = await browser!.newPage({
        width: 1280,
        height: 800,
        cookies: [{ name: "orbit_auth", value: authToken, url: baseUrl }],
      });
      try {
        await page.goto(baseUrl + "/");
        await page.waitFor(`Boolean(document.querySelector(".conn-dot.live"))`);

        // 1. Click-outside dismissal of model popover
        await page.click("[data-toggle-model-pop]");
        await page.waitFor(`Boolean(document.querySelector("#composer-popover .popover-panel"))`);
        await page.click("#stage-body");
        await page.waitFor(`!document.querySelector("#composer-popover .popover-panel")`);

        // 2. Ctrl+K focuses #sidebar-search
        await page.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }))`);
        const activeId = await page.evaluate(`document.activeElement?.id`);
        expect(activeId).toBe("sidebar-search");

        // 3. Switch to secondary surface and reload -> restored automatically
        await page.click(`.surface-row[data-select-surface="${mockCmux.surfSecondId}"]`);
        await page.waitFor(`document.body.innerText.includes("Second surface reply 3.")`);
        await page.goto(baseUrl + "/");
        await page.waitFor(`document.body.innerText.includes("Second surface reply 3.")`);

        // 4. Shell surface defaults to CLI mode (mounts xterm shell)
        await page.click(`.surface-row[data-select-surface="${mockCmux.surfShellId}"]`);
        await page.waitFor(`Boolean(document.querySelector(".cli-shell #cli-term-host"))`);

        expect(page.consoleErrors).toEqual([]);
        expect(page.pageErrors).toEqual([]);
      } finally {
        await page.close();
      }
    }, 15_000);

    test("Crash breadcrumb detection, lazy turn diffing telemetry, prompt privacy, and Analytics modal", async () => {
      await fetch(`${baseUrl}/api/telemetry/clear`, {
        method: "POST",
        headers: { "X-Orbit-Token": authToken, Origin: baseUrl },
      });

      const page = await browser!.newPage({
        width: 1280,
        height: 800,
        cookies: [{ name: "orbit_auth", value: authToken, url: baseUrl }],
      });
      try {
        // Seed an unclean previous session in localStorage on a non-app static URL so navigation does not flip cleanExit
        await page.goto(`${baseUrl}/manifest.json`);
        await page.evaluate(`localStorage.setItem("orbit_telemetry_session", JSON.stringify({
          sessionId: "prior-crashed-sess",
          device: "ios-safari",
          viewport: "390x844",
          lastAliveAt: Date.now() - 12000,
          lastAction: "streaming_first_update",
          lastTurnCount: 34,
          lastPayloadKB: 188,
          lastRenderMs: 22,
          cleanExit: false
        }))`);

        await page.goto(baseUrl + "/");
        await page.waitFor(`Boolean(document.querySelector(".conn-dot.live"))`);
        await page.waitFor(`document.querySelectorAll(".turn").length >= 10`);

        // Send a prompt with a distinct sentinel that MUST NOT appear in telemetry.jsonl
        const secretPrompt = "PRIVATE_E2E_PROMPT_SENTINEL_991";
        await page.type("#composer-input", secretPrompt);
        await page.pressEnter("#composer-input");
        // Wait for send_prompt RPC ack before flushing batched telemetry
        const waitAck = Date.now() + 4000;
        while (!mockCmux.getSentInputs().some((i) => (i.text || "").includes(secretPrompt)) && Date.now() < waitAck) {
          await page.waitForTimeout(25);
        }
        mockCmux.appendTranscriptMessage(mockCmux.surfLongId, { role: "user", text: secretPrompt });
        mockCmux.appendTranscriptMessage(mockCmux.surfLongId, {
          role: "assistant",
          text: "E2E verified live telemetry reply.",
        });
        mockCmux.setSurfaceState(mockCmux.surfLongId, "idle");

        await page.waitFor(`document.body.innerText.includes("E2E verified live telemetry reply.")`, 8000);

        // Flush telemetry (poll briefly so Linux CI slow timers/sendBeacon settle reliably)
        let summary: any = null;
        const sumDeadline = Date.now() + 4000;
        while (Date.now() < sumDeadline) {
          await page.evaluate(`window.dispatchEvent(new Event("pagehide"))`);
          await page.waitForTimeout(150);
          const sumRes = await fetch(`${baseUrl}/api/telemetry/summary?hours=24`, {
            headers: { "X-Orbit-Token": authToken },
          });
          expect(sumRes.status).toBe(200);
          summary = ((await sumRes.json()) as any).data;
          if (
            summary.crashes.count >= 1 &&
            summary.workflows.promptsSent >= 1 &&
            summary.latencies.streamRenderMs.count >= 1
          ) {
            break;
          }
        }
        expect(summary.crashes.count).toBeGreaterThanOrEqual(1);
        expect(summary.workflows.promptsSent).toBeGreaterThanOrEqual(1);
        expect(summary.latencies.streamRenderMs.count).toBeGreaterThanOrEqual(1);

        const rawLog = readFileSync(telemetryFile, "utf8");
        expect(rawLog).not.toContain(secretPrompt);
        const renderEvents = rawLog
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .filter((e) => e.type === "stream_render");
        expect(renderEvents.some((e) => (e.data?.skippedTurns || 0) > 0)).toBe(true);

        // Open App Health & Analytics modal in the UI
        await page.click('[data-open-modal="analytics"]');
        await page.waitFor(`document.body.innerText.includes("App Health & Analytics")`, 8000);
        await page.waitFor(`document.body.innerText.includes("Possible Crashes")`, 8000);

        expect(page.consoleErrors).toEqual([]);
        expect(page.pageErrors).toEqual([]);
      } finally {
        await page.close();
      }
    }, 20_000);

    test("Mobile (390x844) keeps multi-column tables readable (>=50px cells) and prevents dynamic content overflow", async () => {
      const longPath = "/Users/example/Projects/super_long_nested_directory_name/components/SubmoduleControllerImplementationFile.ts";
      const longUrl = "https://example.com/api/v1/workspaces/extremely_long_identifier_segment_without_spaces/resources/items?filter=active&sort=desc";
      const wideCodeLine = "const verificationPayloadChecksumIdentifierValue = computeDeterministicSha256DigestAcrossConsolidatedSessionFrames(workspaceSnapshotBuffer, 1024);";

      const mobileMd = [
        "### Wide Benchmark Table",
        "",
        "| Provider | Model Name | Latency p50 | Latency p95 | Status | Notes |",
        "| --- | --- | --- | --- | --- | --- |",
        "| Claude | claude-sonnet-4 | 18ms | 44ms | Active | Works smoothly on mobile viewports |",
        "| Codex | gpt-5-codex | 21ms | 52ms | Active | `" + longPath + "` |",
        "",
        "### Compact 2-Column Summary",
        "",
        "| Metric | Value |",
        "| --- | --- |",
        "| Build | Green |",
        "| Coverage | Full |",
        "",
        "Inline file ref `" + longPath + "` and link [endpoint](" + longUrl + ").",
        "",
        "```ts",
        wideCodeLine,
        "```",
      ].join("\n");

      mockCmux.appendTranscriptMessage(mockCmux.surfSecondId, {
        role: "user",
        text: "Render wide tables and dynamic mobile content",
      });
      mockCmux.appendTranscriptMessage(mockCmux.surfSecondId, {
        role: "assistant",
        thinking: "Checking multi-column responsive layout and table wrapping across narrow viewports without collapsing columns to one character: " + longPath,
        text: mobileMd,
      });
      mockCmux.setSurfaceState(mockCmux.surfSecondId, "idle");

      const page = await browser!.newPage({
        width: 390,
        height: 844,
        cookies: [{ name: "orbit_auth", value: authToken, url: baseUrl }],
      });
      try {
        await page.goto(baseUrl + "/");
        await page.waitFor(`Boolean(document.querySelector(".conn-dot.live"))`);
        await page.click(`.surface-row[data-select-surface="${mockCmux.surfSecondId}"]`);
        await page.waitFor(`document.querySelectorAll(".prose table").length >= 2`, 8000);
        await page.waitForTimeout(150);

        const layout = await page.evaluate(`(() => {
          const docW = document.documentElement.scrollWidth;
          const winW = window.innerWidth;
          const stageBody = document.getElementById("stage-body");
          const stageRect = stageBody.getBoundingClientRect();
          const wraps = Array.from(document.querySelectorAll(".md-table-wrap"));
          const tables = wraps.map((w) => {
            const tbl = w.querySelector("table");
            const cells = Array.from(tbl.querySelectorAll("th, td")).map((c) => Math.round(c.getBoundingClientRect().width));
            const firstRow = tbl.querySelector("tr");
            return {
              wrapClientW: Math.round(w.clientWidth),
              wrapRight: Math.round(w.getBoundingClientRect().right),
              tableScrollW: Math.round(tbl.scrollWidth),
              tableRectW: Math.round(tbl.getBoundingClientRect().width),
              minCellW: Math.min(...cells),
              colCount: firstRow ? firstRow.children.length : 0,
            };
          });

          const codeBlock = document.querySelector(".md-code-block");
          const pre = codeBlock ? codeBlock.querySelector("pre") : null;
          const inlineCodeRight = Array.from(document.querySelectorAll(".prose p code"))
            .reduce((max, el) => Math.max(max, Math.round(el.getBoundingClientRect().right)), 0);
          const linkRight = Array.from(document.querySelectorAll(".prose p a"))
            .reduce((max, el) => Math.max(max, Math.round(el.getBoundingClientRect().right)), 0);

          return {
            docW,
            winW,
            stageScrollW: Math.round(stageBody.scrollWidth),
            stageClientW: Math.round(stageBody.clientWidth),
            stageRight: Math.round(stageRect.right),
            tableCount: wraps.length,
            tables,
            codeBlockW: codeBlock ? Math.round(codeBlock.getBoundingClientRect().width) : 0,
            preClientW: pre ? Math.round(pre.clientWidth) : 0,
            preScrollW: pre ? Math.round(pre.scrollWidth) : 0,
            inlineCodeRight,
            linkRight,
          };
        })()`);

        expect(layout.docW).toBeLessThanOrEqual(layout.winW);
        expect(layout.stageScrollW).toBeLessThanOrEqual(layout.stageClientW + 1);
        expect(layout.tableCount).toBeGreaterThanOrEqual(2);

        const wideTbl = layout.tables.find((t: any) => t.colCount === 6);
        const narrowTbl = layout.tables.find((t: any) => t.colCount === 2);
        expect(wideTbl).toBeTruthy();
        expect(narrowTbl).toBeTruthy();

        // Wide 6-column table scrolls cleanly inside .md-table-wrap with NO 1-char collapsed cells
        expect(wideTbl.wrapClientW).toBeLessThanOrEqual(390);
        expect(wideTbl.tableScrollW).toBeGreaterThan(wideTbl.wrapClientW);
        expect(wideTbl.minCellW).toBeGreaterThanOrEqual(50);

        // Narrow 2-column table expands to fill wrapper width cleanly
        expect(narrowTbl.tableRectW).toBeGreaterThanOrEqual(narrowTbl.wrapClientW - 2);
        expect(narrowTbl.minCellW).toBeGreaterThanOrEqual(50);

        // Long inline code paths, URLs, and code blocks never push page wider than viewport
        expect(layout.inlineCodeRight).toBeLessThanOrEqual(layout.stageRight + 1);
        expect(layout.linkRight).toBeLessThanOrEqual(layout.stageRight + 1);
        expect(layout.codeBlockW).toBeLessThanOrEqual(layout.stageClientW + 1);
        expect(layout.preScrollW).toBeGreaterThan(layout.preClientW);

        expect(page.consoleErrors).toEqual([]);
        expect(page.pageErrors).toEqual([]);
      } finally {
        await page.close();
      }
    }, 20_000);
  }
});

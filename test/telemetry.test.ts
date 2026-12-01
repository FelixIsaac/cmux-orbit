import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getOrCreateOrbitAuthToken, startOrbitServer } from "../src/server/index";
import {
  clearTelemetry,
  getTelemetrySummary,
  ingestTelemetryBatch,
  percentile,
} from "../src/server/telemetryStore";
import { clearTranscriptCacheForTests, parseTranscriptFile } from "../src/server/transcriptEngine";
import { createMockCmuxServer } from "./helpers/mockCmux";

describe("Telemetry Store, Privacy Guards, API Routes & Tool Truncation", () => {
  let prevTelemetryEnv: string | undefined;
  let prevSocketEnv: string | undefined;
  let tempDir = "";
  let telemetryFile = "";

  beforeAll(() => {
    prevTelemetryEnv = process.env.ORBIT_TELEMETRY_FILE;
    prevSocketEnv = process.env.CMUX_SOCKET_PATH;
    tempDir = mkdtempSync(join(tmpdir(), "orbit-telemetry-test-"));
    telemetryFile = join(tempDir, "telemetry.jsonl");
    process.env.ORBIT_TELEMETRY_FILE = telemetryFile;
    clearTelemetry();
  });

  afterEach(() => {
    clearTelemetry();
  });

  afterAll(() => {
    if (prevTelemetryEnv === undefined) delete process.env.ORBIT_TELEMETRY_FILE;
    else process.env.ORBIT_TELEMETRY_FILE = prevTelemetryEnv;

    if (prevSocketEnv === undefined) delete process.env.CMUX_SOCKET_PATH;
    else process.env.CMUX_SOCKET_PATH = prevSocketEnv;

    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  test("ingestTelemetryBatch enforces allowlist, strips prompt/token keys, redacts secrets, and caps batch size", () => {
    const fakeQuerySecret = "?token=" + "a".repeat(32);
    const events: any[] = [
      { type: "bogus_untrusted_event", data: { foo: 1 } },
      {
        type: "prompt_send",
        data: {
          ok: true,
          ackMs: 42,
          prompt: "TOP SECRET PROMPT MUST NOT BE STORED",
          text: "SHOULD ALSO BE STRIPPED",
          content: "STRIP THIS TOO",
          token: "STRIP_TOKEN",
          nested: { bad: true },
          longUrl: `https://example.com/${fakeQuerySecret}`,
        },
      },
      {
        type: "js_error",
        data: {
          message: `Crash near ${fakeQuerySecret}`,
          action: "stream_render",
        },
      },
    ];

    for (let i = 0; i < 70; i++) {
      events.push({ type: "stream_render", data: { renderMs: 5 + i } });
    }

    const res = ingestTelemetryBatch({
      sessionId: "sess-privacy-1",
      device: "ios-safari",
      viewport: "390x844",
      events,
    });

    // Max 60 accepted from total 73 events (1 bogus rejected -> 59 accepted in first 60, remaining 13 dropped)
    expect(res.accepted).toBe(59);
    expect(res.dropped).toBe(14);

    const raw = readFileSync(telemetryFile, "utf8");
    expect(raw).not.toContain("TOP SECRET PROMPT MUST NOT BE STORED");
    expect(raw).not.toContain("SHOULD ALSO BE STRIPPED");
    expect(raw).not.toContain("STRIP THIS TOO");
    expect(raw).not.toContain("STRIP_TOKEN");
    expect(raw).not.toContain("bogus_untrusted_event");
    expect(raw).not.toContain("a".repeat(32));
    expect(raw).toContain("[REDACTED SECRET]");
  });

  test("getTelemetrySummary aggregates p50/p95 latencies, crash breadcrumbs, errors, and supports rotation + clear", () => {
    const now = Date.now();
    const ackValues = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    ingestTelemetryBatch({
      sessionId: "sess-ios-1",
      device: "ios-safari",
      viewport: "390x844",
      events: [
        { ts: now - 5000, type: "possible_crash", data: { lastAction: "stream_render", lastTurnCount: 38, lastPayloadKB: 420 } },
        { ts: now - 4000, type: "js_error", data: { message: "TypeError: undefined is not an object" } },
        { ts: now - 3000, type: "js_error", data: { message: "TypeError: undefined is not an object" } },
        ...ackValues.map((ackMs, i) => ({
          ts: now - 2000 + i,
          type: "prompt_send",
          data: { ok: true, ackMs },
        })),
        { ts: now - 1500, type: "prompt_lifecycle", data: { stage: "first_update", elapsedMs: 310 } },
        { ts: now - 1400, type: "prompt_lifecycle", data: { stage: "done", elapsedMs: 2450 } },
        { ts: now - 1200, type: "stream_render", data: { renderMs: 55, payloadKB: 84 } },
        { ts: now - 1100, type: "frame_stall", data: { stallMs: 145 } },
        { ts: now - 1000, type: "ws_lifecycle", data: { state: "close" } },
        { ts: now - 900, type: "ws_lifecycle", data: { state: "fallback_sync" } },
        { ts: now - 800, type: "scroll_ux", data: { action: "jump_to_latest" } },
      ],
    });

    const summary = getTelemetrySummary(24);
    expect(summary.uniqueSessions).toBe(1);
    expect(summary.devices["ios-safari"]).toBe(1);
    expect(summary.crashes.count).toBe(1);
    expect(summary.crashes.recent[0].data.lastAction).toBe("stream_render");
    expect(summary.errors.count).toBe(2);
    expect(summary.errors.top[0].count).toBe(2);
    expect(summary.latencies.sendToAckMs).toEqual({ count: 10, p50: 50, p95: 100, max: 100 });
    expect(summary.latencies.sendToFirstUpdateMs.p50).toBe(310);
    expect(summary.latencies.sendToDoneMs.p50).toBe(2450);
    expect(summary.slowRenders.length).toBe(1);
    expect(summary.ws.disconnects).toBe(1);
    expect(summary.ws.fallbackSyncs).toBe(1);
    expect(summary.workflows.jumpToLatest).toBe(1);
    expect(percentile([10, 20, 30, 40], 50)).toBe(20);

    // Rotation test (> 4 MiB prefill)
    const bigLine = JSON.stringify({ ts: now, type: "app_boot", sessionId: "pad", data: { note: "x".repeat(4000) } }) + "\n";
    writeFileSync(telemetryFile, bigLine.repeat(1100), { encoding: "utf8", mode: 0o600 });
    ingestTelemetryBatch({ sessionId: "after-rot", events: [{ type: "app_boot", data: { bootMs: 120 } }] });
    const afterSize = readFileSync(telemetryFile, "utf8").length;
    expect(afterSize).toBeLessThan(3 * 1024 * 1024);

    clearTelemetry();
    expect(getTelemetrySummary(24).totalEvents).toBe(0);
  });

  test("HTTP /api/telemetry, /api/telemetry/summary, and /api/telemetry/clear enforce auth and handle sendBeacon", async () => {
    const savedRequireAuth = process.env.ORBIT_REQUIRE_AUTH;
    process.env.ORBIT_REQUIRE_AUTH = "1";
    const mockCmux = createMockCmuxServer();
    process.env.CMUX_SOCKET_PATH = mockCmux.socketPath;
    const orbit = startOrbitServer(0);
    const baseUrl = `http://127.0.0.1:${orbit.server.port}`;
    const tok = getOrCreateOrbitAuthToken();

    try {
      const unauth = await fetch(`${baseUrl}/api/telemetry/summary`);
      expect(unauth.status).toBe(401);

      // Simulate navigator.sendBeacon with text/plain Content-Type and Orbit cookie
      const beaconRes = await fetch(`${baseUrl}/api/telemetry`, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          Origin: baseUrl,
          Cookie: `orbit_auth=${tok}`,
        },
        body: JSON.stringify({
          sessionId: "beacon-sess",
          device: "ios-pwa",
          events: [{ type: "app_boot", data: { bootMs: 210 } }],
        }),
      });
      expect(beaconRes.status).toBe(200);
      const beaconJson = (await beaconRes.json()) as any;
      expect(beaconJson.data.accepted).toBe(1);

      const summaryRes = await fetch(`${baseUrl}/api/telemetry/summary?hours=24`, {
        headers: { "X-Orbit-Token": tok },
      });
      expect(summaryRes.status).toBe(200);
      const summaryJson = (await summaryRes.json()) as any;
      expect(summaryJson.data.uniqueSessions).toBe(1);
      expect(summaryJson.data.devices["ios-pwa"]).toBe(1);

      const clearRes = await fetch(`${baseUrl}/api/telemetry/clear`, {
        method: "POST",
        headers: { "X-Orbit-Token": tok, Origin: baseUrl },
      });
      expect(clearRes.status).toBe(200);

      const afterClear = (await (
        await fetch(`${baseUrl}/api/telemetry/summary?hours=24`, {
          headers: { "X-Orbit-Token": tok },
        })
      ).json()) as any;
      expect(afterClear.data.totalEvents).toBe(0);
    } finally {
      if (savedRequireAuth === undefined) delete process.env.ORBIT_REQUIRE_AUTH;
      else process.env.ORBIT_REQUIRE_AUTH = savedRequireAuth;
      orbit.stop();
      mockCmux.close();
    }
  });

  test("transcriptEngine truncates large object tool arguments for Grok, Codex, and Pi to <= 800 chars", () => {
    clearTranscriptCacheForTests();
    const hugeObj = { payload: "Z".repeat(4000) };
    const hugeStr = JSON.stringify(hugeObj);

    const grokFile = join(tempDir, "grok-trunc.jsonl");
    writeFileSync(
      grokFile,
      [
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-01T00:00:00Z",
          tool_calls: [{ id: "g1", name: "read_file", arguments: hugeObj }],
        }),
      ].join("\n") + "\n"
    );
    const grokParsed = parseTranscriptFile(grokFile);
    expect(grokParsed[0].toolCalls[0].input?.length || 0).toBeLessThanOrEqual(800);

    const codexFile = join(tempDir, "codex-trunc.jsonl");
    writeFileSync(
      codexFile,
      [
        JSON.stringify({
          type: "response_item",
          payload: { type: "function_call", call_id: "c1", name: "shell", arguments: hugeObj },
        }),
      ].join("\n") + "\n"
    );
    const codexParsed = parseTranscriptFile(codexFile);
    expect(codexParsed[0].toolCalls[0].input?.length || 0).toBeLessThanOrEqual(800);

    const piFile = join(tempDir, "pi-trunc.jsonl");
    writeFileSync(
      piFile,
      [
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "p1", name: "bash", arguments: hugeObj }],
          },
        }),
      ].join("\n") + "\n"
    );
    const piParsed = parseTranscriptFile(piFile);
    expect(piParsed[0].toolCalls[0].input?.length || 0).toBeLessThanOrEqual(800);
    expect(hugeStr.length).toBeGreaterThan(800);
    clearTranscriptCacheForTests();
  });
});

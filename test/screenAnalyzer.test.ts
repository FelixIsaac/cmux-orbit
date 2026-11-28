import { describe, expect, test } from "bun:test";
import {
  analyzeScreenText,
  detectTuiPrompt,
  extractLiveStreamFromScreen,
  extractTelemetry,
} from "../src/server/screenAnalyzer";

describe("screenAnalyzer", () => {
  test("detects Claude Code numbered permission prompt", () => {
    const screen = `
⏺ Bash(git push origin feat/orbit)
  Do you want to proceed?
❯ 1. Yes
  2. Yes, and don't ask again for git push commands in /Users/developer/Projects/cmux-orbit
  3. No, and tell Claude what to do differently (esc)
`;
    const prompt = detectTuiPrompt(screen);
    expect(prompt).not.toBeNull();
    expect(prompt?.kind).toBe("numbered");
    expect(prompt?.options.length).toBe(3);
    expect(prompt?.options[0].key).toBe("1");
    expect(prompt?.options[0].isSelected).toBe(true);
    expect(prompt?.options[0].style).toBe("primary");
    expect(prompt?.options[2].style).toBe("danger");
  });

  test("detects binary (y/n) confirmation prompt", () => {
    const screen = `
Are you sure you want to overwrite config.json? (y/n)
`;
    const prompt = detectTuiPrompt(screen);
    expect(prompt).not.toBeNull();
    expect(prompt?.kind).toBe("binary");
    expect(prompt?.options.map((o) => o.key)).toEqual(["y", "n"]);
  });

  test("detects active streaming busy state with esc to interrupt", () => {
    const screen = `
✻ Thinking… (14s · ↓ 420 tokens · esc to interrupt)
`;
    const prompt = detectTuiPrompt(screen);
    expect(prompt).not.toBeNull();
    expect(prompt?.kind).toBe("busy");
    expect(prompt?.options[0].key).toBe("escape");
  });

  test("extracts Claude Code custom statusline telemetry and subagent waves", () => {
    const lines = [
      "  Opus 5.5 (high) | 3.7k t/s | SID: a7e7b95a-ccdb-442e-997b-7bf2e772dbb4",
      "  ctx: ▓▓▓▓░░░░░░ 37.5% | cmpct: ↻ 10 | blk: 49m",
      "  cost: $48.70 │ burn:$0.404/m │ 76 lines/$ │ today: $380.78 ×3",
      "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents",
      "  ◯ W1    Indexer wave 8                                                         idle",
      "  ◯ W2    Eval suite v2.4 + worker pool 456                    12m 32s · ↓ 175.6k tokens",
    ];
    const telemetry = extractTelemetry(lines);
    expect(telemetry).not.toBeNull();
    expect(telemetry?.model).toBe("Opus 5.5 (high)");
    expect(telemetry?.sessionId).toBe("a7e7b95a-ccdb-442e-997b-7bf2e772dbb4");
    expect(telemetry?.contextPercent).toBe("37.5%");
    expect(telemetry?.costSession).toBe("$48.70");
    expect(telemetry?.costToday).toBe("$380.78");
    expect(telemetry?.subagents.length).toBe(2);
    expect(telemetry?.subagents[0].id).toBe("W1");
    expect(telemetry?.subagents[1].id).toBe("W2");
  });

  test("extracts detected file paths and filters noisy statusbar lines", () => {
    const raw = `
Updated /Users/developer/Projects/sample-app/docs/BUILD-PLAN.md and src/server/index.ts
Opus 5.5 (high) | 3.7k t/s | SID: a7e7b95a-ccdb-442e-997b-7bf2e772dbb4
ctx: ▓▓▓▓░░░░░░ 37.5% | cmpct: ↻ 10 | blk: 49m
`;
    const res = analyzeScreenText(raw);
    expect(res.detectedFiles).toContain(
      "/Users/developer/Projects/sample-app/docs/BUILD-PLAN.md"
    );
    expect(res.detectedFiles).toContain("src/server/index.ts");
    expect(res.liveProseSnippet).not.toContain("SID: a7e7b95a");
  });

  test("detects arrow-key menus without numbers", () => {
    const screen = `
Allow execution of git push?
❯ Allow once
  Allow always for this session
  Deny
`;
    const prompt = detectTuiPrompt(screen);
    expect(prompt).not.toBeNull();
    expect(prompt?.kind).toBe("numbered");
    expect(prompt?.options.length).toBe(3);
    expect(prompt?.options[0].label).toBe("Allow once");
    expect(prompt?.options[0].isSelected).toBe(true);
    expect(prompt?.options[2].label).toBe("Deny");
    expect(prompt?.options[2].style).toBe("danger");
  });

  test("detects multiline binary prompt with [y/N]", () => {
    const screen = `
Do you want to discard unsaved workspace changes?
[y/N]
`;
    const prompt = detectTuiPrompt(screen);
    expect(prompt).not.toBeNull();
    expect(prompt?.kind).toBe("binary");
    expect(prompt?.title).toBe("Do you want to discard unsaved workspace changes?");
    expect(prompt?.options[1].isSelected).toBe(true); // 'N' was capital, so default is No
  });

  test("does NOT trigger false-positive numbered prompt on markdown list above an idle prompt box", () => {
    const screen = `
⏺ Recommended next steps:
  1. Run the unit test suite
  2. Deploy the updated worker
  3. Verify the webhook logs

────────────────────────────────────────
❯ 
────────────────────────────────────────
  Opus 4.6 (1M context) | 2.1k t/s | SID: 44ce0f09-cd6a-45fb-a975-d414cf2d6657
  ⏵⏵ bypass permissions on (shift+tab to cycle)
`;
    const prompt = detectTuiPrompt(screen);
    expect(prompt).toBeNull();
  });

  test("extracts Gemini / Antigravity model and effort telemetry", () => {
    const lines = [
      "╭───────────────────────────────────────────────────╮",
      "│ ❯                                                 │",
      "╰───────────────────────────────────────────────────╯",
      "  Gemini 4 Argon · medium",
    ];
    const telemetry = extractTelemetry(lines);
    expect(telemetry).not.toBeNull();
    expect(telemetry?.model).toBe("Gemini 4 Argon · medium");
  });

  test("detects interactive TUI overlay dialog with esc to cancel", () => {
    const screen = `
  Settings: Status   Config   Usage   (tab to cycle)
  Version: 2.1.114
  Session ID: 38a994d5-c404-465c-bd3f-fc0815b8c80c
  Esc to cancel
`;
    const prompt = detectTuiPrompt(screen);
    expect(prompt).not.toBeNull();
    expect(prompt?.kind).toBe("tui_overlay");
    expect(prompt?.options.some((o) => o.key === "escape")).toBe(true);
  });

  test("ignores truncated SID in narrow Claude statusline so valid sessionId is never overwritten", () => {
    const lines = [
      "  Opus 5.5 (high) | 2.1k t/s | SID: c5952efb-5b64-418e-82",
      "  ctx: ▓▓░░░░░░░░ 16.2% | cmpct: ↻ 0",
    ];
    const telemetry = extractTelemetry(lines);
    expect(telemetry).not.toBeNull();
    expect(telemetry?.model).toBe("Opus 5.5 (high)");
    expect(telemetry?.sessionId).toBeUndefined();
  });

  test("detects Antigravity busy state and extracts live streamed thinking, tool, and prose", () => {
    const screen = `
> fix the streaming bug in cmux orbit
○ Thought for 18s (Inspecting server hash logic and frontend stream updates...)
○ Running (bun test) (ctrl+o to expand)
⡿  Running command...
────────────────────────────────────────────────────────────────────
esc to cancel                           auto · Gemini 4 Neon · high
`;
    const analysis = analyzeScreenText(screen);
    expect(analysis.prompt?.kind).toBe("busy");

    const live = extractLiveStreamFromScreen(analysis.cleanLines, analysis.prompt, "running", null);
    expect(live.isStreaming).toBe(true);
    expect(live.thinking).toContain("Inspecting server hash logic");
    expect(live.activeTool).toBe("bun test");
    expect(live.phase).toBe("thinking");
  });

  test("extracts live Claude streamed prose and deduplicates against transcript", () => {
    const screen = `
❯ explain the fix
⏺ Here is the streaming fix in progress:
  - Fast adaptive polling at 220ms
✻ Responding… (4s · esc to interrupt)
`;
    const analysis = analyzeScreenText(screen);
    const live = extractLiveStreamFromScreen(analysis.cleanLines, analysis.prompt, "running", null);
    expect(live.isStreaming).toBe(true);
    expect(live.phase).toBe("responding");
    expect(live.text).toContain("Here is the streaming fix in progress:");
    expect(live.text).toContain("Fast adaptive polling at 220ms");

    // When transcript already contains the prose, live.text is deduplicated
    const deduped = extractLiveStreamFromScreen(analysis.cleanLines, analysis.prompt, "running", {
      text: "Here is the streaming fix in progress:\n- Fast adaptive polling at 220ms",
    });
    expect(deduped.text).toBeUndefined();
  });
});

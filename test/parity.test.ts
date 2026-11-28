import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildProviderLaunchCommand, parseFeedItem } from "../src/server/stateAggregator";
import { listWorkspaceMarkdownFiles } from "../src/server/workspaceInspector";

describe("cmux feature parity & cross-provider helpers", () => {
  test("parseFeedItem normalizes permissionRequest, question, and exitPlan schemas", () => {
    const perm = parseFeedItem({
      id: "feed-1",
      request_id: "req-1",
      workstream_id: "ws-1",
      source: "claude",
      kind: "permissionRequest",
      status: "pending",
      tool_name: "Bash",
      tool_input: { command: "git status" },
      surface_id: "surf-1",
    });
    expect(perm).not.toBeNull();
    expect(perm?.canResolve).toBe(true);
    expect(perm?.supportsBypass).toBe(true);
    expect(perm?.title).toContain("Bash");
    expect(perm?.detail).toContain("git status");

    const q = parseFeedItem({
      id: "feed-2",
      request_id: "req-2",
      workstream_id: "ws-2",
      source: "codex",
      kind: "question",
      status: "pending",
      question_prompt: "Pick deployment target",
      question_multi_select: true,
      question_options: [
        { id: "o1", label: "Cloudflare Workers" },
        { id: "o2", label: "Local Mac" },
      ],
    });
    expect(q?.canResolve).toBe(true);
    expect(q?.questionMultiSelect).toBe(true);
    expect(q?.questions[0].options.length).toBe(2);

    const plan = parseFeedItem({
      id: "feed-3",
      request_id: "req-3",
      workstream_id: "ws-3",
      source: "claude",
      kind: "exitPlan",
      status: "pending",
      plan_summary: "1. Refactor API\n2. Ship tests",
      default_mode: "auto",
    });
    expect(plan?.canResolve).toBe(true);
    expect(plan?.detail).toContain("Refactor API");

    const telemetryOnly = parseFeedItem({
      id: "feed-4",
      workstream_id: "ws-4",
      source: "antigravity",
      kind: "userPrompt",
      status: "telemetry",
    });
    expect(telemetryOnly?.canResolve).toBe(false);
  });

  test("buildProviderLaunchCommand builds safe CLI commands for Claude, Codex, Antigravity, Grok, and Pi", () => {
    expect(buildProviderLaunchCommand("claude", "opus")).toBe("claude --model opus");
    expect(buildProviderLaunchCommand("claude", "default")).toBe("claude");
    expect(buildProviderLaunchCommand("codex", "gpt-6.2-sol", "high")).toBe(
      "codex -m gpt-6.2-sol -c model_reasoning_effort=high"
    );
    expect(buildProviderLaunchCommand("antigravity", "Gemini 4 Neon (High)")).toBe("agy");
    expect(buildProviderLaunchCommand("grok", "grok-4")).toBe("grok --model grok-4");
    expect(buildProviderLaunchCommand("pi", "claude-sonnet-5")).toBe("pi --model claude-sonnet-5");
    expect(buildProviderLaunchCommand("shell", "", "", "ls -la")).toBe("ls -la");
    // Strips shell injection characters from model/effort
    expect(buildProviderLaunchCommand("claude", "opus; rm -rf /")).toBe("claude --model opus rm -rf /");
  });

  test("listWorkspaceMarkdownFiles discovers markdown files while skipping node_modules", () => {
    const base = mkdtempSync(join(homedir(), ".orbit-md-test-"));
    try {
      mkdirSync(join(base, "docs"), { recursive: true });
      mkdirSync(join(base, "node_modules/pkg"), { recursive: true });
      writeFileSync(join(base, "README.md"), "# Root");
      writeFileSync(join(base, "docs/SPEC.md"), "# Spec");
      writeFileSync(join(base, "node_modules/pkg/README.md"), "# Ignored");

      const files = listWorkspaceMarkdownFiles(base, 20);
      const rels = files.map((f) => f.relPath);
      expect(rels).toContain("README.md");
      expect(rels).toContain("docs/SPEC.md");
      expect(rels.some((r) => r.includes("node_modules"))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

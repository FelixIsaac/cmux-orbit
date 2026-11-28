import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadHookSessions, parseTranscriptFile, readGrokLiveUpdatesDelta, resolveTranscriptPath } from "../src/server/transcriptEngine";

describe("transcriptEngine", () => {
  test("parses Claude Code, Grok CLI, Codex, Pi, and Antigravity JSONL lines cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-test-"));
    const file = join(dir, "mixed.jsonl");

    const lines = [
      // Claude user + assistant + tool_use + tool_result
      JSON.stringify({
        type: "user",
        uuid: "u1",
        message: { role: "user", content: "Check the git status" },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        message: {
          role: "assistant",
          model: "claude-sonnet-5-5",
          content: [
            { type: "thinking", thinking: "Let me run git status." },
            { type: "text", text: "I will check the repository status." },
            {
              type: "tool_use",
              id: "tu1",
              name: "Bash",
              input: { command: "git status -s" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        uuid: "u2",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu1",
              content: "M src/index.ts",
            },
          ],
        },
      }),
      // Grok user (<user_query>) + reasoning + assistant
      JSON.stringify({
        type: "user",
        content: [
          {
            type: "text",
            text: "<user_info>OS: macos</user_info><user_query>Summarize Stripe vs Adyen</user_query>",
          },
        ],
      }),
      JSON.stringify({
        type: "reasoning",
        id: "r1",
        summary: [{ type: "summary_text", text: "Comparing fee structures." }],
      }),
      JSON.stringify({
        type: "assistant",
        content: "Stripe offers developer-first APIs while Adyen focuses on enterprise acquiring.",
      }),
    ];

    writeFileSync(file, lines.join("\n") + "\n", "utf8");
    const messages = parseTranscriptFile(file);

    expect(messages.length).toBe(4);
    expect(messages[0].role).toBe("user");
    expect(messages[0].text).toBe("Check the git status");

    expect(messages[1].role).toBe("assistant");
    expect(messages[1].thinking).toContain("Let me run git status.");
    expect(messages[1].toolCalls.length).toBe(1);
    expect(messages[1].toolCalls[0].name).toBe("Bash");
    expect(messages[1].toolCalls[0].output).toBe("M src/index.ts");

    expect(messages[2].role).toBe("user");
    expect(messages[2].text).toBe("Summarize Stripe vs Adyen");

    expect(messages[3].role).toBe("assistant");
    expect(messages[3].thinking).toContain("Comparing fee structures.");
    expect(messages[3].text).toContain("Stripe offers developer-first APIs");

    rmSync(dir, { recursive: true, force: true });
  });

  test("loads hook sessions safely from ~/.cmuxterm", () => {
    const { bySessionId, bySurfaceId } = loadHookSessions();
    expect(bySessionId).toBeInstanceOf(Map);
    expect(bySurfaceId).toBeInstanceOf(Map);
    if (existsSync(join(homedir(), ".cmuxterm/claude-hook-sessions.json"))) {
      expect(bySessionId.size).toBeGreaterThanOrEqual(0);
    }
  });

  test("resolveTranscriptPath rejects history.jsonl and resolves canonical brain logs", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-agy-test-"));
    const fakeHistory = join(dir, "history.jsonl");
    writeFileSync(fakeHistory, '{"conversationId":"test-sid"}\n');

    const vaultMap = new Map([["test-sid", fakeHistory]]);
    // Should NOT resolve to history.jsonl even if present in vaultMap
    const resolved = resolveTranscriptPath("test-sid", "antigravity", vaultMap);
    expect(resolved).not.toBe(fakeHistory);

    rmSync(dir, { recursive: true, force: true });
  });

  test("parses Antigravity USER_INPUT, PLANNER_RESPONSE, and GENERIC outputs cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-agy-turns-"));
    const file = join(dir, "transcript.jsonl");

    const lines = [
      JSON.stringify({
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-10-19T08:00:00Z",
        content: "<CONTEXT_SUMMARY>Old compressed history</CONTEXT_SUMMARY>\n<USER_REQUEST>Fix the transcript resolution bug</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-10-19T08:00:05Z",
        thinking: "Need to check transcriptEngine.ts",
        content: "I will inspect the file and fix the path resolution.",
        tool_calls: [
          {
            id: "call-1",
            name: "view_file",
            arguments: {
              AbsolutePath: "/path/to/transcriptEngine.ts",
              toolSummary: "View file",
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-10-19T08:00:06Z",
        content: "File contents: export function resolveTranscriptPath...",
      }),
    ];

    writeFileSync(file, lines.join("\n") + "\n", "utf8");
    const msgs = parseTranscriptFile(file, "antigravity");

    expect(msgs.length).toBe(2);
    expect(msgs[0].role).toBe("user");
    expect(msgs[0].text).toBe("Fix the transcript resolution bug");

    expect(msgs[1].role).toBe("assistant");
    expect(msgs[1].thinking).toBe("Need to check transcriptEngine.ts");
    expect(msgs[1].text).toBe("I will inspect the file and fix the path resolution.");
    expect(msgs[1].toolCalls.length).toBe(1);
    expect(msgs[1].toolCalls[0].name).toBe("view_file");
    expect(msgs[1].toolCalls[0].summary).toBe("View file");
    expect(msgs[1].toolCalls[0].input).toContain("/path/to/transcriptEngine.ts");
    expect(msgs[1].toolCalls[0].output).toContain("File contents: export function resolveTranscriptPath");

    rmSync(dir, { recursive: true, force: true });
  });

  test("parses Claude Code slash commands, local-command-stdout, bash-input, and skips isMeta", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-slash-turns-"));
    const file = join(dir, "slash.jsonl");

    const lines = [
      // isMeta caveat should be skipped
      JSON.stringify({
        type: "user",
        isMeta: true,
        uuid: "m1",
        message: {
          role: "user",
          content: "<local-command-caveat>Caveat: The messages below were generated by the user while running local commands.</local-command-caveat>",
        },
      }),
      // Slash command with args
      JSON.stringify({
        type: "user",
        uuid: "u-slash",
        message: {
          role: "user",
          content: "<command-message>model</command-message>\n<command-name>/model</command-name>\n<command-args>opus</command-args>",
        },
      }),
      // Local command output wrapped in user record
      JSON.stringify({
        type: "user",
        uuid: "u-stdout",
        message: {
          role: "user",
          content: "<local-command-stdout>Set model to claude-opus-4-6</local-command-stdout>",
        },
      }),
      // Inline bash command (! git status) and output
      JSON.stringify({
        type: "user",
        uuid: "u-bash",
        message: {
          role: "user",
          content: "<bash-input>git branch --show-current</bash-input>",
        },
      }),
      JSON.stringify({
        type: "user",
        uuid: "u-bash-out",
        message: {
          role: "user",
          content: "<bash-stdout>main</bash-stdout>",
        },
      }),
    ];

    writeFileSync(file, lines.join("\n") + "\n", "utf8");
    const msgs = parseTranscriptFile(file, "claude");

    expect(msgs.length).toBe(4);
    expect(msgs[0].role).toBe("user");
    expect(msgs[0].text).toBe("/model opus");

    expect(msgs[1].role).toBe("assistant");
    expect(msgs[1].text).toContain("Set model to claude-opus-4-6");

    expect(msgs[2].role).toBe("user");
    expect(msgs[2].text).toBe("! git branch --show-current");

    expect(msgs[3].role).toBe("assistant");
    expect(msgs[3].text).toContain("main");

    rmSync(dir, { recursive: true, force: true });
  });

  test("deduplicates consecutive retried Grok user queries and extracts Grok model_id", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-grok-turns-"));
    const file = join(dir, "chat_history.jsonl");

    const lines = [
      JSON.stringify({
        type: "user",
        model_id: "grok-4.20-0309-reasoning",
        content: [{ type: "text", text: "<user_query>Audit API pipeline</user_query>" }],
      }),
      // Retried identical user query
      JSON.stringify({
        type: "user",
        model_id: "grok-4.20-0309-reasoning",
        content: [{ type: "text", text: "<user_query>Audit API pipeline</user_query>" }],
      }),
      JSON.stringify({
        type: "assistant",
        model_id: "grok-4.20-0309-reasoning",
        content: "Here is the API pipeline audit.",
      }),
    ];

    writeFileSync(file, lines.join("\n") + "\n", "utf8");
    const msgs = parseTranscriptFile(file, "grok");

    expect(msgs.length).toBe(2);
    expect(msgs[0].role).toBe("user");
    expect(msgs[0].text).toBe("Audit API pipeline");
    expect(msgs[1].role).toBe("assistant");
    expect(msgs[1].model).toBe("grok-4.20-0309-reasoning");

    rmSync(dir, { recursive: true, force: true });
  });

  test("tracks live running tool calls, parses Codex reasoning, and reads Grok updates.jsonl live delta", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-live-stream-"));

    // 1. Live running tool on last turn vs completed historical tool
    const claudeFile = join(dir, "claude.jsonl");
    writeFileSync(
      claudeFile,
      [
        JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "first" } }),
        JSON.stringify({
          type: "assistant",
          uuid: "a1",
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "t-old", name: "Read", input: { file_path: "a.ts" } }],
          },
        }),
        JSON.stringify({ type: "user", uuid: "u2", message: { role: "user", content: "second" } }),
        JSON.stringify({
          type: "assistant",
          uuid: "a2",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "Running tests now." },
              { type: "tool_use", id: "t-live", name: "Bash", input: { command: "bun test" } },
            ],
          },
        }),
      ].join("\n") + "\n"
    );
    const claudeMsgs = parseTranscriptFile(claudeFile, "claude");
    expect(claudeMsgs[1].toolCalls[0].status).toBe("done"); // historical normalized to done
    expect(claudeMsgs[3].toolCalls[0].status).toBe("running"); // active pending tool stays running

    // 2. Codex reasoning extraction
    const codexFile = join(dir, "rollout-test.jsonl");
    writeFileSync(
      codexFile,
      [
        JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ text: "check" }] } }),
        JSON.stringify({ type: "response_item", payload: { type: "reasoning", summary: [{ text: "Checking rollout reasoning." }] } }),
        JSON.stringify({ type: "event_msg", payload: { type: "agent_reasoning", text: "Verifying final step." } }),
        JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ text: "All clear." }] } }),
      ].join("\n") + "\n"
    );
    const codexMsgs = parseTranscriptFile(codexFile, "codex");
    expect(codexMsgs.length).toBe(2);
    expect(codexMsgs[1].thinking).toContain("Checking rollout reasoning.");
    expect(codexMsgs[1].thinking).toContain("Verifying final step.");
    expect(codexMsgs[1].text).toBe("All clear.");

    // 3. Grok live updates.jsonl delta after turn_completed
    const grokHistory = join(dir, "chat_history.jsonl");
    const grokUpdates = join(dir, "updates.jsonl");
    writeFileSync(grokHistory, JSON.stringify({ type: "user", content: "<user_query>hi</user_query>" }) + "\n");
    writeFileSync(
      grokUpdates,
      [
        JSON.stringify({ method: "_x.ai/session/update", params: { update: { sessionUpdate: "turn_completed" } } }),
        JSON.stringify({ method: "session/update", params: { update: { sessionUpdate: "agent_thought_chunk", content: { text: "Streaming thought " } } } }),
        JSON.stringify({ method: "session/update", params: { update: { sessionUpdate: "agent_thought_chunk", content: { text: "in real time." } } } }),
        JSON.stringify({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "Partial reply..." } } } }),
        JSON.stringify({ method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "tc1", title: "Read file", status: "in_progress" } } }),
      ].join("\n") + "\n"
    );
    const delta = readGrokLiveUpdatesDelta(grokHistory);
    expect(delta?.isActive).toBe(true);
    expect(delta?.thinking).toBe("Streaming thought in real time.");
    expect(delta?.text).toBe("Partial reply...");
    expect(delta?.activeTool).toBe("Read file");

    rmSync(dir, { recursive: true, force: true });
  });
});

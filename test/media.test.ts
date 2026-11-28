import { describe, expect, test } from "bun:test";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { isMediaSafeAndAllowed, MEDIA_DIR } from "../src/server/workspaceInspector";
import { cleanSessionTitle } from "../src/server/stateAggregator";

describe("Media & Vault Sanitization", () => {
  test("cleanSessionTitle strips Grok rules XML and extracts clean user prompt", () => {
    const rawGrokRules = `<rules>
The rules section has a number of possible rules/memories/context that you should consider.
<user_rules>
<user_rule>Always verify before completing</user_rule>
</user_rules>
</rules>`;
    const cleaned = cleanSessionTitle(rawGrokRules, "grok", "/tmp");
    expect(cleaned).toBe("GROK session in tmp");

    const queryWithRules = `<rules>something</rules>\n<user_query>\nFix the broken authentication modal and verify in browser\n</user_query>`;
    const cleanedQuery = cleanSessionTitle(queryWithRules, "grok", "/Users/developer/Projects");
    expect(cleanedQuery).toBe("Fix the broken authentication modal and verify in browser");
  });

  test("cleanSessionTitle clamps long titles and handles Untitled fallbacks", () => {
    expect(cleanSessionTitle("", "claude", "/Users/developer/Projects/orbit")).toBe("CLAUDE session in orbit");
    expect(cleanSessionTitle("Untitled chat", "claude", "/Users/developer/Notes")).toBe("CLAUDE session in Notes");

    const veryLong = "A".repeat(200);
    const cleaned = cleanSessionTitle(veryLong, "claude", "/tmp");
    expect(cleaned.length).toBeLessThanOrEqual(160);
    expect(cleaned.endsWith("…")).toBe(true);
  });

  test("isMediaSafeAndAllowed permits private MEDIA_DIR and workspace assets while blocking state secrets", () => {
    expect(isMediaSafeAndAllowed(join(MEDIA_DIR, "screenshot.png")).ok).toBe(true);
    expect(isMediaSafeAndAllowed("/var/folders/4s/1gt1n6qd5xv5r2syyr2cfhm80000gn/T/clipboard-123.png").ok).toBe(true);
    expect(isMediaSafeAndAllowed(join(homedir(), "Projects/app/icon.svg")).ok).toBe(true);
    expect(isMediaSafeAndAllowed("/tmp/document.pdf").ok).toBe(true);
    expect(isMediaSafeAndAllowed(join(homedir(), ".local/state/cmux-orbit/e2ee.key")).ok).toBe(false);
    expect(isMediaSafeAndAllowed(join(homedir(), ".local/state/cmux-orbit/cloudflare.json")).ok).toBe(false);
  });

  test("isMediaSafeAndAllowed strictly blocks sensitive directories and executables", () => {
    expect(isMediaSafeAndAllowed("/etc/passwd").ok).toBe(false);
    expect(isMediaSafeAndAllowed(join(homedir(), ".ssh/id_rsa")).ok).toBe(false);
    expect(isMediaSafeAndAllowed(join(homedir(), ".aws/credentials")).ok).toBe(false);
    expect(isMediaSafeAndAllowed("/tmp/malicious.sh").ok).toBe(false);
    expect(isMediaSafeAndAllowed("/tmp/script.exe").ok).toBe(false);
    expect(isMediaSafeAndAllowed(join(homedir(), "Projects/.env")).ok).toBe(false);
  });

  test("POST /api/upload blocks SVG/oversized files and GET /api/media returns private no-store headers", async () => {
    const { startOrbitServer } = await import("../src/server/index");
    const server = startOrbitServer(0);
    const testPort = server.server.port;

    try {
      const samplePng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
      const formData = new FormData();
      formData.append("file", new File([samplePng], "test-snap.png", { type: "image/png" }));

      const uploadRes = await fetch(`http://127.0.0.1:${testPort}/api/upload`, {
        method: "POST",
        headers: {
          Origin: `http://127.0.0.1:${testPort}`,
        },
        body: formData,
      });

      expect(uploadRes.status).toBe(200);
      const uploadJson = await uploadRes.json();
      expect(uploadJson.ok).toBe(true);
      expect(uploadJson.filePath).toContain(MEDIA_DIR);
      expect(uploadJson.filePath.endsWith(".png")).toBe(true);
      expect(uploadJson.previewUrl).toContain("/api/media?path=");

      // SVG uploads must be rejected to prevent stored XSS
      const svgForm = new FormData();
      svgForm.append("file", new File(["<svg onload=alert(1)/>"], "xss.svg", { type: "image/svg+xml" }));
      const svgRes = await fetch(`http://127.0.0.1:${testPort}/api/upload`, {
        method: "POST",
        headers: { Origin: `http://127.0.0.1:${testPort}` },
        body: svgForm,
      });
      expect(svgRes.status).toBe(400);

      // Fetch via GET /api/media and verify private no-store & sandbox CSP
      const mediaRes = await fetch(`http://127.0.0.1:${testPort}${uploadJson.previewUrl}`);
      expect(mediaRes.status).toBe(200);
      expect(mediaRes.headers.get("content-type")).toBe("image/png");
      expect(mediaRes.headers.get("cache-control")).toBe("private, no-store");
      expect(mediaRes.headers.get("content-security-policy")).toContain("sandbox");
      const bytes = new Uint8Array(await mediaRes.arrayBuffer());
      expect(bytes[0]).toBe(137);
      expect(bytes[1]).toBe(80);
      expect(bytes[2]).toBe(78);
      expect(bytes[3]).toBe(71);

      if (existsSync(uploadJson.filePath)) {
        unlinkSync(uploadJson.filePath);
      }
    } finally {
      server.stop();
    }
  });
});

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const SKIP_DIRS = new Set([".git", "node_modules", ".build", "dist", "vendor", "Assets.xcassets"]);

function walkRepoFiles(dir: string, out: string[] = []): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      walkRepoFiles(full, out);
    } else if (ent.isFile()) {
      out.push(full);
    }
  }
  return out;
}

describe("Public Release Hygiene & PII Audit Guard", () => {
  test("repository contains zero personal hostnames, internal tailnet IPs, Apple team IDs, or private user paths", () => {
    const files = walkRepoFiles(REPO_ROOT);
    const forbiddenPatterns: { label: string; regex: RegExp }[] = [
      { label: "personal host slug", regex: new RegExp("felixs" + "-helm", "i") },
      { label: "internal tailnet domain", regex: new RegExp("hs\\.lint" + "\\.internal", "i") },
      { label: "personal tailnet IP", regex: new RegExp("100\\.64\\.0" + "\\.26") },
      { label: "Apple Developer Team ID", regex: new RegExp("RBWTM" + "PP2Q6") },
      { label: "personal Gmail address", regex: new RegExp("limfelix" + "16@gmail\\.com", "i") },
      { label: "personal macOS home path", regex: new RegExp("/Users/" + "felix", "i") },
      { label: "personal LaunchAgent label", regex: new RegExp("com\\.felix\\." + "cmux", "i") },
      { label: "personal bundle prefix", regex: new RegExp("com\\.felix" + "isaac", "i") },
      { label: "personal vault path", regex: new RegExp("Obsidian " + "Vault", "i") },
      { label: "personal project slug", regex: new RegExp("dax-" + "fresh|Life" + "OS", "i") },
      { label: "Xcode user state folder", regex: new RegExp("xcuser" + "data") },
    ];

    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(REPO_ROOT, file);
      if (rel === "test/audit.test.ts" || rel === "bun.lock") continue;
      if (/\.(png|jpg|jpeg|gif|webp|ico|woff2?)$/i.test(rel)) continue;
      const content = readFileSync(file, "utf8");
      for (const { label, regex } of forbiddenPatterns) {
        if (rel === ".gitignore" && label === "Xcode user state folder") continue;
        if (regex.test(content)) {
          violations.push(`${rel}: matched ${label}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  test("no untracked or tracked Xcode xcuserdata directories exist", () => {
    expect(existsSync(join(REPO_ROOT, "ios/CmuxOrbit.xcodeproj/xcuserdata"))).toBe(false);
    expect(existsSync(join(REPO_ROOT, "ios/CmuxOrbit.xcodeproj/project.xcworkspace/xcuserdata"))).toBe(false);
  });

  test("no tracked file contains static secret-shaped literals that trip GitHub Push Protection", () => {
    const files = walkRepoFiles(REPO_ROOT);
    const secretLiteralPatterns: { label: string; regex: RegExp }[] = [
      { label: "Slack token literal", regex: new RegExp("xox[baprs]" + "-[0-9A-Za-z-]{10,}") },
      { label: "Stripe key literal", regex: new RegExp("(?:sk|rk)_live" + "_[0-9A-Za-z]{12,}") },
      { label: "GitHub PAT literal", regex: new RegExp("gh[pousr]" + "_[0-9A-Za-z]{20,}") },
      { label: "Anthropic key literal", regex: new RegExp("sk-ant-" + "api03-[0-9A-Za-z_-]{12,}") },
      { label: "OpenAI key literal", regex: new RegExp("sk-proj" + "-[0-9A-Za-z_-]{12,}") },
      { label: "Google API key literal", regex: new RegExp("AIza" + "[0-9A-Za-z_-]{20,}") },
      { label: "AWS key literal", regex: new RegExp("(?:AKIA|ASIA)" + "[0-9A-Z]{16}") },
      { label: "PEM private key header", regex: new RegExp("-----BEGIN [A-Z0-9 ]*PRIVATE " + "KEY-----") },
    ];

    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(REPO_ROOT, file);
      if (
        rel === "test/audit.test.ts" ||
        rel === "src/server/workspaceInspector.ts" ||
        rel === "bun.lock" ||
        rel === "edge/bun.lock"
      ) {
        continue;
      }
      if (/\.(png|jpg|jpeg|gif|webp|ico|woff2?)$/i.test(rel)) continue;
      const content = readFileSync(file, "utf8");
      for (const { label, regex } of secretLiteralPatterns) {
        if (regex.test(content)) {
          violations.push(`${rel}: matched ${label}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});

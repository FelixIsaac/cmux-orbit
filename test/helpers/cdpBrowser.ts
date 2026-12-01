import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export function findChromiumExecutable(): string | null {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }

  const home = homedir();
  const pwRoots = [
    join(home, "Library/Caches/ms-playwright"),
    join(home, ".cache/ms-playwright"),
  ];

  for (const root of pwRoots) {
    if (!existsSync(root)) continue;
    try {
      const dirs = readdirSync(root).sort().reverse();
      // Prefer full chromium if present, otherwise chrome-headless-shell
      for (const d of dirs) {
        if (d.startsWith("chromium-")) {
          const candidates = [
            join(root, d, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
            join(root, d, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"),
            join(root, d, "chrome-linux/chrome"),
            join(root, d, "chrome-linux64/chrome"),
          ];
          for (const c of candidates) {
            if (existsSync(c)) return c;
          }
        }
      }
      for (const d of dirs) {
        if (d.startsWith("chromium_headless_shell-")) {
          const candidates = [
            join(root, d, "chrome-headless-shell-mac-arm64/chrome-headless-shell"),
            join(root, d, "chrome-headless-shell-mac-x64/chrome-headless-shell"),
            join(root, d, "chrome-headless-shell-linux/chrome-headless-shell"),
          ];
          for (const c of candidates) {
            if (existsSync(c)) return c;
          }
        }
      }
    } catch {}
  }

  const systemCandidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ];
  for (const c of systemCandidates) {
    if (existsSync(c)) return c;
  }

  for (const bin of ["chromium", "google-chrome", "chromium-browser"]) {
    const found = Bun.which(bin);
    if (found) return found;
  }

  return null;
}

export interface CdpWsFrame {
  dir: "in" | "out";
  payload: string;
}

export interface CdpPage {
  goto(url: string): Promise<void>;
  setCookie(cookie: { name: string; value: string; url: string }): Promise<void>;
  evaluate<T = any>(expression: string): Promise<T>;
  waitFor<T = any>(predicateExpr: string, timeoutMs?: number, pollMs?: number): Promise<T>;
  click(selector: string): Promise<void>;
  type(selector: string, text: string): Promise<void>;
  pressEnter(selector: string): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  consoleErrors: string[];
  pageErrors: string[];
  wsFrames: CdpWsFrame[];
  close(): Promise<void>;
}

export interface CdpBrowser {
  newPage(opts?: {
    width?: number;
    height?: number;
    cookies?: { name: string; value: string; url: string }[];
  }): Promise<CdpPage>;
  close(): Promise<void>;
}

export async function launchCdpBrowser(executablePath: string): Promise<CdpBrowser> {
  const userDataDir = mkdtempSync(join(tmpdir(), "orbit-cdp-"));
  const isHeadlessShell = executablePath.includes("chrome-headless-shell");
  const args = [
    ...(isHeadlessShell ? ["--headless"] : ["--headless=new"]),
    "--disable-gpu",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-default-apps",
    "--disable-component-update",
    "--mute-audio",
    "--disable-breakpad",
    "--disable-crash-reporter",
    "--metrics-recording-only",
    "--password-store=basic",
    "--use-mock-keychain",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ];

  const proc = Bun.spawn([executablePath, ...args], {
    stdout: "ignore",
    stderr: "pipe",
  });

  let ws: WebSocket;
  try {
    // Read stderr until DevTools WebSocket URL appears, then keep draining stderr so Chrome never blocks on a full pipe.
    const wsUrl = await new Promise<string>((resolve, reject) => {
      const reader = proc.stderr.getReader();
      const decoder = new TextDecoder();
      let acc = "";
      let resolved = false;
      const timer = setTimeout(() => {
        if (!resolved) {
          reject(new Error(`Timed out waiting for Chromium DevTools WS URL. Stderr:\n${acc}`));
        }
      }, 20_000);

      (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              clearTimeout(timer);
              if (!resolved) {
                reject(new Error(`Chromium exited before emitting DevTools URL. Stderr:\n${acc}`));
              }
              break;
            }
            if (!resolved) {
              acc += decoder.decode(value, { stream: true });
              const m = acc.match(/DevTools listening on (ws:\/\/[^\s]+)/);
              if (m?.[1]) {
                resolved = true;
                clearTimeout(timer);
                resolve(m[1]);
              }
            }
          }
        } catch (err) {
          clearTimeout(timer);
          if (!resolved) reject(err);
        } finally {
          try {
            reader.releaseLock();
          } catch {}
        }
      })();
    });

    ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", (e) => reject(new Error(`CDP WS failed: ${String(e)}`)));
    });
  } catch (err) {
    try {
      proc.kill();
    } catch {}
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {}
    throw err;
  }

  let nextId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  const eventListeners = new Set<(msg: { method: string; params: any; sessionId?: string }) => void>();

  ws.addEventListener("message", (evt) => {
    try {
      const msg = JSON.parse(String(evt.data));
      if (typeof msg.id === "number") {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`CDP error (${msg.error.code}): ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      } else if (msg.method) {
        for (const cb of eventListeners) {
          cb(msg);
        }
      }
    } catch {}
  });

  function sendCdp<T = any>(method: string, params: Record<string, any> = {}, sessionId?: string): Promise<T> {
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP command timeout: ${method}`));
      }, 10_000);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      const payload: Record<string, any> = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      ws.send(JSON.stringify(payload));
    });
  }

  return {
    async newPage(opts = {}) {
      const { browserContextId } = await sendCdp<{ browserContextId: string }>("Target.createBrowserContext");
      const { targetId } = await sendCdp<{ targetId: string }>("Target.createTarget", {
        url: "about:blank",
        browserContextId,
      });
      const { sessionId } = await sendCdp<{ sessionId: string }>("Target.attachToTarget", {
        targetId,
        flatten: true,
      });

      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      const wsFrames: CdpWsFrame[] = [];
      let loadResolvers: (() => void)[] = [];

      const onEvent = (msg: { method: string; params: any; sessionId?: string }) => {
        if (msg.sessionId !== sessionId) return;
        if (msg.method === "Page.loadEventFired") {
          const copy = loadResolvers;
          loadResolvers = [];
          for (const fn of copy) fn();
        } else if (msg.method === "Runtime.consoleAPICalled") {
          if (msg.params?.type === "error") {
            const text = (msg.params.args || []).map((a: any) => a.value ?? a.description ?? "").join(" ");
            consoleErrors.push(text);
          }
        } else if (msg.method === "Runtime.exceptionThrown") {
          const det = msg.params?.exceptionDetails;
          const text = det?.exception?.description || det?.text || "Uncaught exception";
          pageErrors.push(text);
        } else if (msg.method === "Network.webSocketFrameReceived") {
          const data = msg.params?.response?.payloadData;
          if (typeof data === "string") wsFrames.push({ dir: "in", payload: data });
        } else if (msg.method === "Network.webSocketFrameSent") {
          const data = msg.params?.response?.payloadData;
          if (typeof data === "string") wsFrames.push({ dir: "out", payload: data });
        }
      };
      eventListeners.add(onEvent);

      await sendCdp("Page.enable", {}, sessionId);
      await sendCdp("Runtime.enable", {}, sessionId);
      await sendCdp("Network.enable", {}, sessionId);
      await sendCdp(
        "Emulation.setDeviceMetricsOverride",
        {
          width: opts.width || 1280,
          height: opts.height || 800,
          deviceScaleFactor: 1,
          mobile: (opts.width || 1280) < 920,
        },
        sessionId
      );

      if (opts.cookies?.length) {
        for (const c of opts.cookies) {
          await sendCdp(
            "Network.setCookie",
            {
              name: c.name,
              value: c.value,
              url: c.url,
              path: "/",
            },
            sessionId
          );
        }
      }

      const evaluate = async <T = any>(expression: string): Promise<T> => {
        const res = await sendCdp<any>(
          "Runtime.evaluate",
          {
            expression,
            awaitPromise: true,
            returnByValue: true,
          },
          sessionId
        );
        if (res.exceptionDetails) {
          throw new Error(
            res.exceptionDetails.exception?.description ||
              res.exceptionDetails.text ||
              "Runtime.evaluate failed"
          );
        }
        return res.result?.value as T;
      };

      const waitFor = async <T = any>(predicateExpr: string, timeoutMs = 8000, pollMs = 50): Promise<T> => {
        const deadline = Date.now() + timeoutMs;
        let lastErr: any = null;
        while (Date.now() < deadline) {
          try {
            const val = await evaluate<T>(predicateExpr);
            if (val) return val;
          } catch (err) {
            lastErr = err;
          }
          await new Promise((r) => setTimeout(r, pollMs));
        }
        throw new Error(
          `waitFor timed out after ${timeoutMs}ms for: ${predicateExpr}${lastErr ? ` (${lastErr.message})` : ""}`
        );
      };

      return {
        consoleErrors,
        pageErrors,
        wsFrames,
        async setCookie(cookie) {
          await sendCdp(
            "Network.setCookie",
            { name: cookie.name, value: cookie.value, url: cookie.url, path: "/" },
            sessionId
          );
        },
        async goto(url: string) {
          const loaded = new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 6000);
            loadResolvers.push(() => {
              clearTimeout(t);
              resolve();
            });
          });
          await sendCdp("Page.navigate", { url }, sessionId);
          await loaded;
        },
        evaluate,
        waitFor,
        async click(selector: string) {
          const ok = await evaluate<boolean>(
            `(() => {
              const el = document.querySelector(${JSON.stringify(selector)});
              if (!el) return false;
              el.click();
              return true;
            })()`
          );
          if (!ok) throw new Error(`click failed: selector not found: ${selector}`);
        },
        async type(selector: string, text: string) {
          const ok = await evaluate<boolean>(
            `(() => {
              const el = document.querySelector(${JSON.stringify(selector)});
              if (!el) return false;
              el.focus();
              el.value = ${JSON.stringify(text)};
              el.dispatchEvent(new Event("input", { bubbles: true }));
              return true;
            })()`
          );
          if (!ok) throw new Error(`type failed: selector not found: ${selector}`);
        },
        async pressEnter(selector: string) {
          const ok = await evaluate<boolean>(
            `(() => {
              const el = document.querySelector(${JSON.stringify(selector)});
              if (!el) return false;
              el.focus();
              el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
              return true;
            })()`
          );
          if (!ok) throw new Error(`pressEnter failed: selector not found: ${selector}`);
        },
        async waitForTimeout(ms: number) {
          await new Promise((r) => setTimeout(r, ms));
        },
        async close() {
          eventListeners.delete(onEvent);
          await sendCdp("Target.closeTarget", { targetId }).catch(() => null);
          await sendCdp("Target.disposeBrowserContext", { browserContextId }).catch(() => null);
        },
      };
    },
    async close() {
      try {
        ws.close();
      } catch {}
      try {
        proc.kill("SIGTERM");
        await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 1500))]);
        if (proc.exitCode === null) proc.kill("SIGKILL");
      } catch {}
      try {
        rmSync(userDataDir, { recursive: true, force: true });
      } catch {}
    },
  };
}

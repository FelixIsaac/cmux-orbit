// Clean xterm.js manager with light/dark theme alignment and resize sync
import { apiAction } from "./api.js";

const DARK_THEME = {
  background: "#111113",
  foreground: "#E6E6EA",
  cursor: "#DE6E46",
  cursorAccent: "#111113",
  selectionBackground: "rgba(222, 110, 70, 0.28)",
  black: "#1C1C20",
  red: "#F87171",
  green: "#4ADE80",
  yellow: "#FBBF24",
  blue: "#60A5FA",
  magenta: "#C084FC",
  cyan: "#22D3EE",
  white: "#E6E6EA",
  brightBlack: "#6E6E78",
  brightRed: "#FCA5A5",
  brightGreen: "#86EFAC",
  brightYellow: "#FDE68A",
  brightBlue: "#93C5FD",
  brightMagenta: "#D8B4FE",
  brightCyan: "#67E8F9",
  brightWhite: "#FFFFFF",
};

const LIGHT_THEME = {
  background: "#FFFFFF",
  foreground: "#18181B",
  cursor: "#C85A32",
  cursorAccent: "#FFFFFF",
  selectionBackground: "rgba(200, 90, 50, 0.18)",
  black: "#18181B",
  red: "#C53030",
  green: "#2F855A",
  yellow: "#B7791F",
  blue: "#2B6CB0",
  magenta: "#805AD5",
  cyan: "#0E7490",
  white: "#E4E4E7",
  brightBlack: "#71717A",
  brightRed: "#E53E3E",
  brightGreen: "#38A169",
  brightYellow: "#D69E2E",
  brightBlue: "#3182CE",
  brightMagenta: "#9F7AEA",
  brightCyan: "#0891B2",
  brightWhite: "#FAFAFA",
};

export class TerminalController {
  constructor() {
    this.term = null;
    this.fitAddon = null;
    this.container = null;
    this.surfaceId = null;
    this.workspaceId = null;
    this.lastRendered = "";
    this.resizeObserver = null;
    this.resizeDebounce = null;
  }

  getTheme() {
    return document.documentElement.dataset.theme === "light" ? LIGHT_THEME : DARK_THEME;
  }

  mount(container, workspaceId, surfaceId) {
    if (!container || typeof window.Terminal === "undefined") return;
    if (this.container === container && this.term) {
      this.workspaceId = workspaceId;
      this.surfaceId = surfaceId;
      this.applyTheme();
      this.fit();
      return;
    }

    this.dispose();
    this.container = container;
    this.workspaceId = workspaceId;
    this.surfaceId = surfaceId;
    this.lastRendered = "";

    const isMobile = window.innerWidth < 760;
    this.term = new window.Terminal({
      theme: this.getTheme(),
      fontFamily: '"SF Mono", ui-monospace, "JetBrains Mono", Menlo, monospace',
      fontSize: isMobile ? 12 : 13,
      lineHeight: 1.35,
      cursorBlink: false,
      convertEol: true,
      scrollback: 3000,
      disableStdin: false,
      allowProposedApi: true,
    });

    if (typeof window.FitAddon?.FitAddon === "function") {
      this.fitAddon = new window.FitAddon.FitAddon();
      this.term.loadAddon(this.fitAddon);
    }

    this.term.open(container);
    this.fit();

    this.term.onData((data) => {
      if (!this.workspaceId || !this.surfaceId) return;
      if (data === "\r") {
        apiAction("send_key", { workspaceId: this.workspaceId, surfaceId: this.surfaceId, key: "enter" }).catch(() => {});
      } else if (data === "\x03") {
        apiAction("send_key", { workspaceId: this.workspaceId, surfaceId: this.surfaceId, key: "ctrl+c" }).catch(() => {});
      } else if (data === "\x1b") {
        apiAction("send_key", { workspaceId: this.workspaceId, surfaceId: this.surfaceId, key: "escape" }).catch(() => {});
      } else if (data === "\t") {
        apiAction("send_key", { workspaceId: this.workspaceId, surfaceId: this.surfaceId, key: "tab" }).catch(() => {});
      } else if (data === "\x7f") {
        apiAction("send_key", { workspaceId: this.workspaceId, surfaceId: this.surfaceId, key: "backspace" }).catch(() => {});
      } else if (data === "\x1b[A") {
        apiAction("send_key", { workspaceId: this.workspaceId, surfaceId: this.surfaceId, key: "up" }).catch(() => {});
      } else if (data === "\x1b[B") {
        apiAction("send_key", { workspaceId: this.workspaceId, surfaceId: this.surfaceId, key: "down" }).catch(() => {});
      } else if (data.length > 0) {
        apiAction("send_prompt", {
          workspaceId: this.workspaceId,
          surfaceId: this.surfaceId,
          text: data,
          submit: false,
        }).catch(() => {});
      }
    });

    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => this.fit());
      this.resizeObserver.observe(container);
    }
  }

  applyTheme() {
    if (this.term) {
      this.term.options.theme = this.getTheme();
    }
  }

  fit() {
    if (!this.fitAddon || !this.term) return;
    try {
      this.fitAddon.fit();
      const { cols, rows } = this.term;
      if (cols >= 30 && rows >= 10 && this.surfaceId) {
        clearTimeout(this.resizeDebounce);
        this.resizeDebounce = setTimeout(() => {
          apiAction("resize_terminal", { surfaceId: this.surfaceId, cols, rows }).catch(() => {});
        }, 350);
      }
    } catch {}
  }

  update(content) {
    if (!this.term) return;
    const text = String(content || "");
    if (text === this.lastRendered) return;
    this.lastRendered = text;
    const buf = this.term.buffer?.active;
    const wasAtBottom = !buf || buf.viewportY >= buf.baseY;
    const prevY = buf ? buf.viewportY : 0;
    this.term.reset();
    this.term.write(text.replace(/\r?\n/g, "\r\n"), () => {
      if (!wasAtBottom && this.term) {
        this.term.scrollToLine(prevY);
      }
    });
  }

  dispose() {
    clearTimeout(this.resizeDebounce);
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.term) {
      try {
        this.term.dispose();
      } catch {}
      this.term = null;
    }
    this.fitAddon = null;
    this.container = null;
    this.lastRendered = "";
  }
}

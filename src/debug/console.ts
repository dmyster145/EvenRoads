/**
 * In-browser debug console.
 *
 * This mirrors the app's own logs into an on-page panel so we can diagnose
 * bridge behavior while testing on glasses where devtools are limited.
 *
 * Only lines that start with LOG_PREFIX are taken: the SDK logs too, and prints
 * whole device statuses with their serial numbers.
 */
import { isPerfDomConsoleEnabled } from "../perf/log";

type ConsoleMethod = "log" | "info" | "warn" | "error" | "debug";

const LOG_PREFIX = "[HoppyRoads]";
// Enough for well over five minutes of steady tapping.
const MAX_LINES = 4000;
// The page shows only the end of the log, so that a line costs little during play.
const DOM_MAX_LINES = 200;
const CLIPBOARD_TIMEOUT_MS = 1000;
const METHODS: ConsoleMethod[] = ["log", "info", "warn", "error", "debug"];

let initialized = false;
let recordingPaused = false;
let patched = false;
let lines: string[] = [];
let flushScheduled = false;
const secrets = new Set<string>();

/** Text (a serial number) that must never show up in the log, wherever it comes from. */
export function keepOutOfLog(secret: string): void {
  if (secret) secrets.add(secret);
}

function redact(line: string): string {
  let result = line;
  for (const secret of secrets) result = result.split(secret).join("***");
  return result;
}

function timestampIso(): string {
  return new Date().toISOString();
}

function stringifyArg(value: unknown): string {
  if (value instanceof Error) {
    return value.stack || value.message;
  }
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || value == null) {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function toLogLine(level: ConsoleMethod, args: unknown[]): string {
  const msg = args.map(stringifyArg).join(" ");
  return `${timestampIso()} [${level.toUpperCase()}] ${msg}`;
}

function getPanel(): HTMLElement | null {
  return document.getElementById("perf-console-panel");
}

function getOutput(): HTMLPreElement | null {
  const el = document.getElementById("perf-console-output");
  if (typeof HTMLPreElement === "undefined") return null;
  return el instanceof HTMLPreElement ? el : null;
}

function getButton(id: string): HTMLButtonElement | null {
  const el = document.getElementById(id);
  if (typeof HTMLButtonElement === "undefined") return null;
  return el instanceof HTMLButtonElement ? el : null;
}

function flushOutput(): void {
  flushScheduled = false;
  if (typeof document === "undefined") return;
  const output = getOutput();
  if (!output) return;

  // Avoid rebuilding large text blobs while panel is collapsed.
  const panel = getPanel();
  if (panel?.getAttribute("data-collapsed") === "true") return;

  output.textContent = lines.slice(-DOM_MAX_LINES).join("\n");
  output.scrollTop = output.scrollHeight;
}

function scheduleFlush(): void {
  if (flushScheduled) return;
  flushScheduled = true;
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(() => {
      flushOutput();
    });
    return;
  }
  setTimeout(() => {
    flushOutput();
  }, 16);
}

function appendLine(line: string): void {
  if (recordingPaused) return;
  lines.push(redact(line));
  if (lines.length > MAX_LINES) {
    lines.splice(0, lines.length - MAX_LINES);
  }
  scheduleFlush();
}

function copyBySelection(text: string): boolean {
  let textarea: HTMLTextAreaElement | null = null;
  try {
    textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    // Invisible but on screen: some webviews refuse to copy from outside the viewport.
    textarea.style.position = "fixed";
    textarea.style.top = "0";
    textarea.style.left = "0";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length); // select() alone does nothing on iOS
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea?.remove();
  }
}

/**
 * Both ways run on purpose, and the second without waiting for the first: in the
 * phone app's webview the clipboard API can reject or never settle, and
 * execCommand only works while the tap is being handled. (Same as in EvenChess.)
 */
async function copyText(text: string): Promise<boolean> {
  if (!text) return true;
  let written: Promise<boolean> = Promise.resolve(false);
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      written = navigator.clipboard.writeText(text).then(
        () => true,
        () => false,
      );
    }
  } catch {
    // Not available here.
  }
  if (copyBySelection(text)) return true;
  const timeout = new Promise<boolean>((resolve) => {
    setTimeout(() => resolve(false), CLIPBOARD_TIMEOUT_MS);
  });
  return Promise.race([written, timeout]);
}

function patchConsole(): void {
  if (patched) return;
  patched = true;

  for (const method of METHODS) {
    const base = console[method].bind(console);

    console[method] = (...args: unknown[]): void => {
      base(...args);
      if (typeof args[0] !== "string" || !args[0].startsWith(LOG_PREFIX)) return;
      appendLine(toLogLine(method, args));
    };
  }
}

function wireControls(): void {
  const panel = getPanel();
  if (!panel) return;

  const toggleBtn = getButton("perf-console-toggle");
  const clearBtn = getButton("perf-console-clear");
  const copyBtn = getButton("perf-console-copy");
  const recordBtn = getButton("perf-console-record");

  if (toggleBtn) {
    toggleBtn.addEventListener("click", () => {
      const collapsed = panel.getAttribute("data-collapsed") === "true";
      panel.setAttribute("data-collapsed", collapsed ? "false" : "true");
      toggleBtn.textContent = collapsed ? "Hide" : "Show";
      if (collapsed) {
        // Refresh when expanded so users always see the latest buffered logs.
        flushOutput();
      }
    });
  }

  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      lines = [];
      scheduleFlush();
    });
  }

  if (copyBtn) {
    copyBtn.addEventListener("click", () => {
      void copyText(lines.join("\n")).then((ok) => {
        copyBtn.textContent = ok ? "Copied" : "Copy failed";
        if (ok) {
          appendLine(`${timestampIso()} [DEBUG] copied ${lines.length} line(s)`);
        } else {
          appendLine(`${timestampIso()} [DEBUG] copy failed`);
        }
      });
    });
  }

  if (recordBtn) {
    recordBtn.addEventListener("click", () => {
      recordingPaused = !recordingPaused;
      recordBtn.textContent = recordingPaused ? "Start" : "Stop";
      if (!recordingPaused) {
        appendLine(`${timestampIso()} [DEBUG] recording resumed`);
      }
    });
  }
}

function attachApi(): void {
  window.__evenRoadsDebug = {
    clear: () => {
      lines = [];
      scheduleFlush();
    },
    copyAll: async () => copyText(lines.join("\n")),
    setPaused: (paused: boolean) => {
      recordingPaused = paused;
      const recordBtn = getButton("perf-console-record");
      if (recordBtn) recordBtn.textContent = paused ? "Start" : "Stop";
    },
    getText: () => lines.join("\n"),
  };
}

export function initDebugConsole(): void {
  if (initialized) return;
  if (typeof window === "undefined" || typeof document === "undefined") return;

  initialized = true;
  const panel = getPanel();
  if (!panel) return;
  if (!isPerfDomConsoleEnabled()) {
    panel.style.display = "none";
    panel.setAttribute("data-collapsed", "true");
    return;
  }

  panel.style.display = "flex";
  panel.setAttribute("data-collapsed", "false");

  patchConsole();
  wireControls();
  attachApi();
  appendLine(`${timestampIso()} [DEBUG] debug console initialized`);
}

declare global {
  interface Window {
    __evenRoadsDebug?: {
      clear: () => void;
      copyAll: () => Promise<boolean>;
      setPaused: (paused: boolean) => void;
      getText: () => string;
    };
  }
}

export {};

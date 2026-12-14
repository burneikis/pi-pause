import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";

const DEFAULT_SHORTCUT: KeyId = "ctrl+shift+s";
const STATUS_KEY = "pause";

function configuredShortcut(): KeyId {
  try {
    const config = JSON.parse(readFileSync(join(getAgentDir(), "pause.json"), "utf8"));
    if (typeof config.shortcut === "string" && config.shortcut.trim()) return config.shortcut.trim() as KeyId;
  } catch {}
  return DEFAULT_SHORTCUT;
}

function descendantPids(rootPid: number): number[] {
  let table: string;
  try {
    table = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
  } catch {
    return [];
  }
  const childrenByParent = new Map<number, number[]>();
  for (const line of table.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!pid || !ppid) continue;
    childrenByParent.set(ppid, [...(childrenByParent.get(ppid) ?? []), pid]);
  }
  const found: number[] = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    for (const child of childrenByParent.get(queue.shift()!) ?? []) {
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

function signalAll(pids: number[], signal: NodeJS.Signals): number[] {
  return pids.filter((pid) => {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  });
}

export default function (pi: ExtensionAPI) {
  const shortcut = configuredShortcut();
  let resumeWaiters: Array<() => void> = [];
  let paused = false;
  let frozenPids: number[] = [];
  let runningTools = 0;

  const showPaused = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    const theme = ctx.ui.theme;
    ctx.ui.setStatus(STATUS_KEY, theme.fg("warning", "PAUSED"));
    ctx.ui.setWorkingIndicator({ frames: [theme.fg("warning", "||")] });
    ctx.ui.setWorkingMessage(`Paused (${shortcut} or /pause to resume)`);
  };

  const clearPaused = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    ctx.ui.setStatus(STATUS_KEY, undefined);
    ctx.ui.setWorkingIndicator();
    ctx.ui.setWorkingMessage();
  };

  // Escape must thaw frozen tool processes first: a stopped process does not act on the SIGTERM pi sends on abort.
  const resumeOnAbort = (ctx: ExtensionContext) => {
    ctx.signal?.addEventListener("abort", () => resume(ctx), { once: true });
  };

  const resume = (ctx: ExtensionContext) => {
    if (!paused) return;
    paused = false;
    signalAll(frozenPids, "SIGCONT");
    frozenPids = [];
    for (const wake of resumeWaiters) wake();
    resumeWaiters = [];
    clearPaused(ctx);
  };

  const pause = (ctx: ExtensionContext) => {
    if (paused) return;
    paused = true;
    resumeOnAbort(ctx);
    if (runningTools > 0) frozenPids = signalAll(descendantPids(process.pid), "SIGSTOP");
    showPaused(ctx);
  };

  const toggle = (ctx: ExtensionContext) => {
    if (paused) {
      resume(ctx);
      return;
    }
    if (ctx.isIdle()) {
      ctx.ui.notify("pause: nothing is running", "info");
      return;
    }
    pause(ctx);
  };

  const waitWhilePaused = (ctx: ExtensionContext): Promise<void> | undefined => {
    if (!paused || ctx.signal?.aborted) return undefined;
    resumeOnAbort(ctx);
    return new Promise((resolve) => resumeWaiters.push(resolve));
  };

  pi.on("provider_stream_event", async (_event, ctx) => waitWhilePaused(ctx));
  pi.on("context", async (_event, ctx) => {
    await waitWhilePaused(ctx);
  });
  pi.on("tool_call", async (_event, ctx) => {
    await waitWhilePaused(ctx);
  });
  pi.on("tool_result", async (_event, ctx) => {
    await waitWhilePaused(ctx);
  });

  pi.on("tool_execution_start", async () => {
    runningTools++;
  });
  pi.on("tool_execution_end", async () => {
    runningTools = Math.max(0, runningTools - 1);
  });

  pi.on("agent_settled", async (_event, ctx) => {
    runningTools = 0;
    resume(ctx);
  });
  pi.on("session_shutdown", async (_event, ctx) => resume(ctx));

  pi.registerShortcut(shortcut, {
    description: "Pause or resume the running agent",
    handler: async (ctx) => toggle(ctx),
  });

  pi.registerCommand("pause", {
    description: "Pause or resume the running agent without aborting it",
    handler: async (_args, ctx) => toggle(ctx),
  });
}

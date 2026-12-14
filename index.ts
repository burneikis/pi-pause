import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createBashToolDefinition,
  createLocalBashOperations,
  getAgentDir,
  type BashOperations,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";

const DEFAULT_SHORTCUT: KeyId = "ctrl+shift+s";
const MAX_TIMEOUT_SECONDS = 2_147_483_647 / 1000;
const REAL_STARTED_AT = Symbol("pauseRealStartedAt");
const PAUSED_MS = Symbol("pausedMs");

interface PauseInterval {
  start: number;
  end?: number;
}

class PausableTimeout {
  private handle?: NodeJS.Timeout;
  private runningSince = 0;

  constructor(
    private remainingMs: number,
    private readonly onExpire: () => void,
  ) {}

  run() {
    if (this.handle) return;
    this.runningSince = performance.now();
    this.handle = setTimeout(this.onExpire, Math.max(0, this.remainingMs));
  }

  hold() {
    if (!this.handle) return;
    this.cancel();
    this.remainingMs -= performance.now() - this.runningSince;
  }

  cancel() {
    clearTimeout(this.handle);
    this.handle = undefined;
  }
}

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
  const pauseIntervals: PauseInterval[] = [];
  const bashTimeouts = new Set<PausableTimeout>();

  const pausedMsBetween = (from: number, to: number) =>
    pauseIntervals.reduce(
      (total, { start, end }) => total + Math.max(0, Math.min(end ?? to, to) - Math.max(start, from)),
      0,
    );

  const showPaused = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    const theme = ctx.ui.theme;
    ctx.ui.setWorkingIndicator({ frames: [theme.fg("warning", "||")] });
    ctx.ui.setWorkingMessage(`Paused (${shortcut} or /pause to resume)`);
  };

  const clearPaused = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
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
    pauseIntervals[pauseIntervals.length - 1].end = Date.now();
    for (const timeout of bashTimeouts) timeout.run();
    for (const wake of resumeWaiters) wake();
    resumeWaiters = [];
    clearPaused(ctx);
  };

  const pause = (ctx: ExtensionContext) => {
    if (paused) return;
    paused = true;
    pauseIntervals.push({ start: Date.now() });
    for (const timeout of bashTimeouts) timeout.hold();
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

  const localBash = createLocalBashOperations();
  const pausableBash: BashOperations = {
    exec: async (command, cwd, options) => {
      const { timeout, signal } = options;
      if (timeout === undefined || !(timeout > 0 && timeout <= MAX_TIMEOUT_SECONDS) || signal?.aborted) {
        return localBash.exec(command, cwd, options);
      }
      const controller = new AbortController();
      const abort = () => controller.abort();
      let timedOut = false;
      const deadline = new PausableTimeout(timeout * 1000, () => {
        timedOut = true;
        abort();
      });
      signal?.addEventListener("abort", abort, { once: true });
      bashTimeouts.add(deadline);
      if (!paused) deadline.run();
      try {
        return await localBash.exec(command, cwd, { ...options, signal: controller.signal, timeout: undefined });
      } catch (err) {
        if (timedOut) throw new Error(`timeout:${timeout}`);
        throw err;
      } finally {
        deadline.cancel();
        bashTimeouts.delete(deadline);
        signal?.removeEventListener("abort", abort);
      }
    },
  };
  const bash = createBashToolDefinition(process.cwd(), { operations: pausableBash });
  pi.registerTool({ ...bash, promptSnippet: bash.promptSnippet, promptGuidelines: bash.promptGuidelines });

  // The built-in timer shows `now - state.startedAt`, so moving startedAt forward by the paused time keeps it still.
  pi.registerToolRenderer((_toolName, next) => {
    const renderers = next();
    if (!renderers?.renderResult) return renderers;
    const renderResult = renderers.renderResult;
    return {
      ...renderers,
      renderResult: (result, options, theme, context) => {
        const state = context.state;
        if (state?.startedAt !== undefined && state.endedAt === undefined) {
          state[REAL_STARTED_AT] ??= state.startedAt;
          state[PAUSED_MS] = pausedMsBetween(state[REAL_STARTED_AT], Date.now());
          state.startedAt = state[REAL_STARTED_AT] + state[PAUSED_MS];
        }
        const durationMs = state?.[PAUSED_MS] ? undefined : context.durationMs;
        return renderResult(result, options, theme, { ...context, durationMs });
      },
    };
  });

  pi.registerShortcut(shortcut, {
    description: "Pause or resume the running agent",
    handler: async (ctx) => toggle(ctx),
  });

  pi.registerCommand("pause", {
    description: "Pause or resume the running agent without aborting it",
    handler: async (_args, ctx) => toggle(ctx),
  });
}

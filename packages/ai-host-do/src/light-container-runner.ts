// The light container executor (statewalker/statewalker-root#418, decided in #400): one `python`
// run in a Worker Loader isolate of its own, whose only files are the session's gated view, called
// back per operation over RPC (`@statewalker/webrun-light-container`). The engine is the runtime
// host's (CellB: CPython for WASI, `installLightContainerEngines`), else the runtime's own Python
// (workerd and Cloudflare: Python Workers, `PYTHON_WORKERS`). Nothing else reaches the
// isolate: no bindings, no network (`globalOutbound: null`). The run is metered as any executor's
// (`runMetered`), its time charged as `executor_cpu_ms:light-container`.
import { lightContainerEngines, runMetered } from "@statewalker/ai-environment";
import {
  createLightContainer,
  type FilesCapability,
  PYTHON_WORKERS,
  type WorkerLoader,
} from "@statewalker/webrun-light-container";

/**
 * The Python a light container runs: the one the runtime's host installed, else the runtime's own
 * where it has one (workerd and Cloudflare, whose user agent is `Cloudflare-Workers`).
 */
function pythonEngine(): WebAssembly.Module | typeof PYTHON_WORKERS | undefined {
  const installed = lightContainerEngines().python;
  if (installed !== undefined) return installed as WebAssembly.Module;
  const ua = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent ?? "";
  return ua === "Cloudflare-Workers" ? PYTHON_WORKERS : undefined;
}

/** Whether this runtime offers the light container: a Worker Loader and a Python for it. */
export function lightContainerOffered(loader: unknown): boolean {
  return !!loader && pythonEngine() !== undefined;
}

export interface LightContainerRun {
  command: string;
  args: string[];
  /** The working directory, a path of the session's view. */
  cwd: string;
  stdin?: string;
  env?: Record<string, string>;
  /** The session's gated view: every file operation of the run is one call on it. */
  files: unknown;
  timeoutMs: number;
  charge(ms: number): Promise<unknown>;
  record(ms: number): Promise<unknown>;
}

/** Runs one program in a fresh light container; ended runs throw their reason (ETIMEDOUT, ELIMIT). */
export async function runInLightContainer(
  loader: unknown,
  run: LightContainerRun,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const python = pythonEngine();
  if (!loader || python === undefined)
    throw Object.assign(new Error("ENOSYS: this runtime has no light container"), {
      code: "ENOSYS",
    });
  const container = createLightContainer({
    loader: loader as WorkerLoader,
    engine: { python },
    capabilities: { files: [{ path: "/", files: run.files as FilesCapability }] },
    cwd: run.cwd,
    env: { ...(run.env ?? {}) },
    // Cloudflare ends a busy script at cpuMs; elsewhere timeoutMs (and the meter) stop it.
    limits: { timeoutMs: run.timeoutMs, cpuMs: run.timeoutMs },
  });
  // Destroyed however the run ends: a run that rejects (a file the engine could not load) too.
  let out: Awaited<ReturnType<typeof runMetered<Awaited<ReturnType<typeof container.exec>>>>>;
  try {
    // Refused before it starts once a limit is spent.
    await run.charge(1);
    out = await runMetered(
      async (signal) => {
        signal.addEventListener("abort", () => void container.destroy().catch(() => {}), {
          once: true,
        });
        await container.start();
        return container.exec([run.command, ...scriptAbsolute(run.args, run.cwd)], {
          cwd: run.cwd,
          ...(run.stdin ? { stdin: new TextEncoder().encode(run.stdin) } : {}),
        });
      },
      { timeoutMs: run.timeoutMs, charge: run.charge, record: run.record },
    );
  } finally {
    await container.destroy().catch(() => {});
  }
  if ("killed" in out) throw new Error(out.killed);
  const r = out.value;
  if (r.timedOut) throw new Error(`ETIMEDOUT: the run took longer than ${run.timeoutMs} ms`);
  let stderr = r.stderr;
  for (const e of r.writeBackErrors ?? [])
    stderr += `${(e as { path?: string }).path ?? ""}: not written back: ${(e as { message?: string }).message ?? e}\n`;
  return { stdout: r.stdout, stderr, exitCode: r.exitCode };
}

/**
 * The script argument made absolute against the working directory: CPython for WASI locates a
 * relative script against `/`, before the guest's bootstrap changes to `cwd`
 * (statewalker/webrun-capabilities#17). Options (`-c`, `-m`, ...) and what follows them are kept.
 */
export function scriptAbsolute(args: string[], cwd: string): string[] {
  let at = 0;
  for (; at < args.length; at++) {
    const arg = args[at] as string;
    // `-c code` and `-m module` take no script; `-` is stdin.
    if (arg === "-c" || arg === "-m" || arg === "-") return args;
    // Python's own options taking a value (`-W ignore`, `-X utf8`): the script is after it.
    if (arg === "-W" || arg === "-X" || arg === "-Q") {
      at++;
      continue;
    }
    if (!arg.startsWith("-")) break;
  }
  const script = args[at];
  if (script === undefined || script.startsWith("/")) return args;
  const dir = cwd.endsWith("/") ? cwd : `${cwd}/`;
  return [...args.slice(0, at), `${dir}${script}`, ...args.slice(at + 1)];
}

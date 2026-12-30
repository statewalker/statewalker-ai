// An embedding host's tools, tool gate and run hooks in an agent session's turn
// (statewalker/statewalker-root#937). The host's tools are Flue host tools whose every call gets
// the caller and the turn's signal; the gate is asked for every tool call before the harness's own
// checks; the hooks run once before a turn's first tool call. An `ask` of the gate ends the turn
// waiting on an approval of the exact call (method `host`), which runs it once when approved.
import { type ApprovalRequest, approvalId, settleAsk } from "@statewalker/ai-access";
import type { StoredCall } from "@statewalker/ai-environment";
import { type CodePort, type HostTool, SHELL_COMMANDS } from "@statewalker/ai-flue";
import type { AgentSessionConfig } from "@statewalker/ai-sessions";
import type {
  EmbeddingHost,
  EmbeddingHostCommand,
  EmbeddingHostTool,
  HostSession,
  HostToolCall,
} from "./embedding-host.js";

/** The approval method of a host-gated call: the path is the tool's name, the content its args. */
export const HOST_METHOD = "host";

/** One agent session, as the host sees it. */
export function hostSessionOf(config: AgentSessionConfig): HostSession {
  return {
    user: config.user,
    workspace: config.workspace,
    project: config.project,
    session: config.id,
    agent: config.agent,
  };
}

/**
 * The host's tools for a session, as Flue host tools: those `offered` keeps (a name the session
 * already has, or one outside a sub-agent's tools, is left out). Each call gets the caller, the
 * turn, and a signal aborted when Flue's call or the turn is.
 */
export async function hostToolsOf(
  host: EmbeddingHost | undefined,
  who: HostSession,
  env: unknown,
  offered: (name: string) => boolean,
  turn?: string,
  signal?: AbortSignal,
): Promise<HostTool[]> {
  if (!host?.tools) return [];
  const tools = await host.tools(who, env);
  const seen = new Set<string>();
  return tools
    .filter((t) => {
      if (!t?.name || seen.has(t.name) || !offered(t.name)) return false;
      seen.add(t.name);
      return true;
    })
    .map((t) => flueTool(t, who, turn, signal));
}

function flueTool(
  tool: EmbeddingHostTool,
  who: HostSession,
  turn: string | undefined,
  turnSignal: AbortSignal | undefined,
): HostTool {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    executionMode: tool.executionMode ?? "sequential",
    async execute(args, callSignal) {
      const signals = [callSignal, turnSignal].filter((s): s is AbortSignal => !!s);
      const signal =
        signals.length > 1
          ? AbortSignal.any(signals)
          : (signals[0] ?? new AbortController().signal);
      const r = await tool.execute(args, { ...who, ...(turn ? { turn } : {}), signal });
      return { output: String(r?.output ?? ""), isError: !!r?.isError };
    },
  };
}

const COMMAND_NAME = /^[a-z0-9][a-z0-9._+-]{0,63}$/i;

/**
 * The host's commands of the `bash` tool (statewalker/statewalker-root#1190), by name: a name the
 * shell has already, the deployment's executors' (`taken`) included, is left out.
 */
export async function hostCommandsOf(
  host: EmbeddingHost | undefined,
  who: HostSession,
  env: unknown,
  taken: readonly string[],
): Promise<Map<string, EmbeddingHostCommand>> {
  const commands = new Map<string, EmbeddingHostCommand>();
  for (const c of (await host?.commands?.(who, env)) ?? []) {
    const name = String(c?.name ?? "");
    if (!COMMAND_NAME.test(name) || commands.has(name)) continue;
    if (SHELL_COMMANDS.includes(name) || taken.includes(name)) continue;
    commands.set(name, c);
  }
  return commands;
}

/**
 * The shell's port with the host's commands beside the executors'. Each run is `admit`ted first
 * (the limits on tool calls; a throw is the command's error), and gets the caller and the turn's
 * signal.
 */
export function withHostCommands(
  port: CodePort,
  commands: ReadonlyMap<string, EmbeddingHostCommand>,
  who: HostSession,
  turn: string,
  signal: AbortSignal | undefined,
  admit: (name: string) => Promise<void>,
): CodePort {
  if (!commands.size) return port;
  return {
    ...port,
    commands: [...port.commands, ...commands.keys()],
    async run(run) {
      const command = commands.get(run.command);
      if (!command) return port.run(run);
      await admit(run.command);
      const { command: _, ...given } = run;
      const r = await command.run(given, {
        ...who,
        turn,
        signal: signal ?? new AbortController().signal,
      });
      return {
        stdout: String(r?.stdout ?? ""),
        stderr: String(r?.stderr ?? ""),
        exitCode: Number(r?.exitCode ?? 0),
      };
    },
  };
}

/**
 * Runs the host's run hooks once per turn, before its first tool call: the returned function is
 * called before every call and runs them at the first (a later call waits for them). A hook that
 * throws refuses the call it ran before with its message; later calls go on.
 */
export function runHooksOnce(
  host: EmbeddingHost | undefined,
  who: HostSession,
  turn: string | undefined,
  env: unknown,
): () => Promise<string | undefined> {
  let ran: Promise<string | undefined> | undefined;
  let first = true;
  return async () => {
    if (!host?.beforeTools || !turn) return undefined;
    ran ??= host.beforeTools({ ...who, turn }, env).then(
      () => undefined,
      (e) => `the host's run hook failed: ${String((e as Error)?.message ?? e)}`,
    );
    const refused = await ran;
    // Only the call the hook ran before is refused.
    if (first) {
      first = false;
      return refused;
    }
    return undefined;
  };
}

/**
 * The host gate's verdict on one call, as the refusal the model sees (nothing: the harness goes
 * on with its own checks). An `ask` on a call the harness can store and run again (`replayable`)
 * ends the turn waiting on the user's approval of that exact call; on any other call, in an
 * unattended session, or with no one to ask (`onApproval` absent), it is refused.
 */
export async function gateCall(
  host: EmbeddingHost | undefined,
  call: HostToolCall,
  env: unknown,
  options: {
    replayable: boolean;
    unattended: boolean;
    onApproval?: (request: ApprovalRequest, stored: StoredCall) => void;
  },
): Promise<string | undefined> {
  if (!host?.gate) return undefined;
  const answer = await host.gate(call, env);
  if (!answer || answer.decision === "allow") return undefined;
  const reason = String(answer.reason ?? "");
  if (answer.decision === "deny") return `EACCES: the host refused ${call.tool}: ${reason}`;
  if (answer.decision !== "ask") return `EACCES: the host refused ${call.tool}: unknown decision`;
  if (!options.replayable)
    return `EACCES: the host asks before ${call.tool} (${reason}), and this tool cannot wait on an approval`;
  const settled = settleAsk({ verdict: "ask", reason }, { unattended: options.unattended });
  if (settled.verdict !== "ask" || !options.onApproval)
    return `EACCES: the host refused ${call.tool}: ${settled.reason || reason}`;
  const content = new TextEncoder().encode(JSON.stringify(call.args ?? {}));
  const id = await approvalId(call.session, HOST_METHOD, call.tool, content);
  options.onApproval(
    {
      id,
      session: call.session,
      project: call.project,
      action: { method: HOST_METHOD, path: call.tool },
      permission: `tools.use:host:${call.tool}`,
      reason,
    },
    { method: HOST_METHOD, path: call.tool, content },
  );
  return `waiting on the user's approval ${id}: ${reason}`;
}

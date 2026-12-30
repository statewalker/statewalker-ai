// One DO per agent session: it holds the session's capability (the user capability its User DO
// attenuated for it; never the access token or a provider key) and runs its turns as one Flue
// session of Flue's Cloudflare-target runtime, hosted on this DO (its coordinator on the DO's
// SQLite, woken by the DO's alarm; statewalker/statewalker-root#128). Its models are the Workspace
// DO's model gateway and its sandbox is the Workspace DO's gate reached with that capability: a
// webrun-files-rpc client whose calls travel on the Workspace DO's stub. A file call the gate stops
// for an approval ends the turn waiting on it; the user's answer continues the session. Flue's own
// compaction is off: long sessions are compacted into hierarchical summaries
// (statewalker/statewalker-root#131) by a summarizer on the same model, tuned by the deployment's
// COMPACTION var; each turn starts from the shaped context.

import { DurableObject } from "cloudflare:workers";
import { approvalId, codedError, codeOf, settleAsk } from "@statewalker/ai-access";
import { sha256, TOOL_EXTENSION, type ToolDefinition } from "@statewalker/ai-definitions";
import {
  ApprovalPending,
  approvalAware,
  approvalError,
  approvalOf,
  type CodeKind,
  capOutput,
  codeEngines,
  codeKindOf,
  type EngineInstance,
  type Executor,
  type ExecutorPlan,
  errorMessage,
  filesOverRpc,
  isSessionMeter,
  type Limit,
  limitOfMessage,
  type ModelCall,
  type ModelResponse,
  noExecutor,
  normalise,
  parseExecutors,
  routedCommands,
  runMetered,
  runStoredCall,
  type StoredCall,
  turnTrace,
} from "@statewalker/ai-environment";
import {
  type CodePort,
  type CodeRun,
  completeWith,
  FlueSession,
  type HostTool,
  type ModelPort,
  purgeFlue,
  TRACER_TOOLS,
} from "@statewalker/ai-flue";
import { primingOf } from "@statewalker/ai-memory";
import {
  type AgentMessage,
  type AgentSessionConfig,
  AgentSessionCore,
  type AnswerDecision,
  type ApprovalAnswer,
  type ApprovalRequest,
  createModelSummarizer,
  type EditRequest,
  type EffectOf,
  type EventsQuery,
  type GateDecisionInput,
  type ItemInput,
  type ItemsQuery,
  type McpMessage,
  type NetworkRequestView,
  parseCompaction,
  type RegenerateRequest,
  type RewindRequest,
  type SessionHistory,
  type SessionScanQuery,
  type TopicsQuery,
  type TriggeredSessionRequest,
  type TurnRun,
} from "@statewalker/ai-sessions";
import { RemoteCore, type RemotePort, type UhpCall } from "@statewalker/ai-uhp-client";
import {
  type DatabaseHost,
  DB_TOOLS,
  databaseTools,
  runDatabaseAction,
  runStoredDatabaseCall,
} from "./db-tools.js";
import { embeddingHost } from "./embedding-host.js";
import { agentOf, blockSizeOf, type Env, userOf, workspaceOf } from "./env.js";
import {
  gateCall,
  HOST_METHOD,
  hostCommandsOf,
  hostSessionOf,
  hostToolsOf,
  runHooksOnce,
  withHostCommands,
} from "./host-tools.js";
import { lightContainerOffered, runInLightContainer } from "./light-container-runner.js";
import { refusal, SessionLimits, type WarningView, warningView } from "./limits-host.js";
import { MEMORY_TOOL, memoryHost, memoryTool, runStoredMemoryCall } from "./memory-tool.js";
import { bundleNodeScript, runNodeScript } from "./node-runner.js";
import { SESSION_SEARCH_TOOL, sessionSearchOf, sessionSearchTool } from "./session-search-tool.js";
import {
  answerMcp,
  executionModeOf,
  harnessDefinition,
  hostDefinition,
  pluginHostTool,
} from "./session-tools.js";
import { AGENT_START, agentStartTool, outcomeOf, type SubAgentHost } from "./sub-agents.js";
import { runStoredTasksCall, TASKS_TOOLS, tasksPort, tasksTools } from "./tasks-tool.js";
import { telemetryOf } from "./telemetry-host.js";
import { toolEsbuild } from "./tool-bundler.js";
import type { HostFetchRequest, HostFetchResponse } from "./tool-executor.js";

type OnApproval = TurnRun["onApproval"];

/** The harness tool calls that change a project's databases. */
const DB_CHANGES = new Set(["db_exec", "db_create", "db_drop"]);
/** Tools whose effects stay inside the session (files: reverted by #191, sub-agents: stopped). */
const LOCAL_TOOLS = new Set<string>([...TRACER_TOOLS, ...DB_TOOLS, AGENT_START]);

/**
 * What a rewind lists of a rewound turn's tool call (statewalker/statewalker-root#190): memory
 * writes, database changes, and the effects of plugin tools, which reach outside the harness.
 */
const effectOf: EffectOf = (item) => {
  const name = String(item.name ?? "");
  if (name === MEMORY_TOOL) return "memory";
  if (DB_CHANGES.has(name)) return "database";
  return name && !LOCAL_TOOLS.has(name) ? "outside" : undefined;
};

/**
 * Runs a sub-agent's first turn: starts its DO, sends it the message, and waits for the turn to
 * end; cancelling the parent's turn cancels the child's.
 */
async function runChild(
  env: Env,
  config: AgentSessionConfig,
  message: string,
  signal?: AbortSignal,
) {
  const child = agentOf(env, config.id);
  await child.start(config);
  const accepted = await child.send({
    content: message,
    delivery: "next",
    ignored: [],
    // The parent agent wrote it: never the user's words to the child's risk classifier.
    origin: "agent",
  });
  if (!signal) return child.waitTurn(accepted.turn_id);
  signal.throwIfAborted();
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      void (async () => {
        try {
          await child.cancel(accepted.turn_id);
        } catch {
          // The child's turn already ended.
        }
      })();
      reject(signal.reason ?? new Error("EINTR: the turn was cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([child.waitTurn(accepted.turn_id), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** The database gate as a holder of `capability` reaches it, in its own project. */
function databaseHost(env: Env, config: AgentSessionConfig, capability: string): DatabaseHost {
  const workspace = workspaceOf(env, config.workspace);
  return {
    call: (req) => workspace.databaseCall(capability, req),
    manage: (req) => workspace.manageDatabase(capability, req),
    list: () => workspace.listDatabases(capability),
  };
}

/**
 * One model request as a span of its turn's trace (statewalker/statewalker-root#182): the model
 * asked and the one that answered, its provider, token counts, attempts and stop reason, never the
 * context or the answer.
 */
async function modelSpan(
  env: Env,
  config: AgentSessionConfig,
  turn: string | undefined,
  call: ModelCall,
  request: () => Promise<ModelResponse>,
): Promise<ModelResponse> {
  const telemetry = telemetryOf(env, "agent");
  return telemetry.span(
    "model.request",
    {
      "session.id": config.id,
      "turn.id": turn,
      "workspace.id": config.workspace,
      "project.id": config.project,
      "model.requested": call.model ?? config.model,
    },
    async (span) => {
      const response = await request();
      const last = response.attempts.at(-1)?.usage;
      let input = 0;
      let output = 0;
      let cached = 0;
      for (const { usage } of response.attempts) {
        input += usage.input_tokens;
        output += usage.output_tokens;
        cached += usage.cached_tokens;
      }
      span.set({
        "model.id": last?.model,
        "provider.id": last?.provider,
        "tokens.input": input,
        "tokens.output": output,
        "tokens.cached": cached,
        attempts: response.attempts.length,
        fallback: response.attempts.length > 1,
        stop_reason: response.message.stopReason,
      });
      if (response.message.stopReason === "error") span.fail(response.message.errorMessage ?? "");
      return response;
    },
    turn ? { parent: turnTrace(turn) } : {},
  );
}

/**
 * Whether this runtime's Worker Loader runs approved bundles only (#94): CellB on Node or on Bun
 * (statewalker/statewalker-root#938), where a loaded isolate is a thread of the host's own
 * process. Their user agents are Node's and Bun's; workerd's, Deno's (CellD) and browsers' are
 * their own.
 */
function isolatesApprovedOnly(): boolean {
  const ua = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent ?? "";
  return /^(Node\.js|Bun)\//.test(ua);
}

/** How long an engine instance waits for its session's next run before it is closed. */
const ENGINE_IDLE_MS = 5 * 60_000;

/** A run's answer as the `bash` tool shows it, for an approved run's result. */
/** A shell request as an approval stores it: its body in base64. */
function storedRequest(r: HostFetchRequest & { redirect?: string }) {
  let body: string | undefined;
  if (r.body?.length) {
    let text = "";
    for (const b of r.body) text += String.fromCharCode(b);
    body = btoa(text);
  }
  return {
    url: r.url,
    ...(r.method ? { method: r.method } : {}),
    ...(r.headers ? { headers: r.headers } : {}),
    ...(body ? { body } : {}),
    ...(r.redirect ? { redirect: r.redirect } : {}),
  };
}

/** A stored shell request, ready to send again. */
function fetchedRequest(r: {
  url?: unknown;
  method?: unknown;
  headers?: unknown;
  body?: unknown;
  redirect?: unknown;
}): HostFetchRequest & { redirect?: "follow" | "manual" } {
  return {
    url: String(r.url ?? ""),
    ...(typeof r.method === "string" ? { method: r.method } : {}),
    ...(r.headers && typeof r.headers === "object"
      ? { headers: r.headers as Record<string, string> }
      : {}),
    ...(typeof r.body === "string"
      ? { body: Uint8Array.from(atob(r.body), (c) => c.charCodeAt(0)) }
      : {}),
    ...(r.redirect === "manual" ? { redirect: "manual" as const } : {}),
  };
}

function runOutput(r: { stdout: string; stderr: string; exitCode: number }) {
  const text = [r.stdout, r.stderr].filter(Boolean).join("\n");
  return {
    output: r.exitCode ? `${text}${text ? "\n" : ""}exit code ${r.exitCode}` : text,
    isError: r.exitCode !== 0,
  };
}

/** The meter of native tool scripts' isolate time (statewalker/statewalker-root#130). */
const ISOLATE_METER = "executor_cpu_ms:isolate";
export class AgentSession extends DurableObject<Env> {
  readonly #core: AgentSessionCore;
  /** The session level's limits and counters (statewalker/statewalker-root#179). */
  readonly #limits: SessionLimits;
  #flue?: FlueSession;
  /** A remote agent session's core (statewalker/statewalker-root#144): its UHP tasks. */
  readonly #remote: RemoteCore;
  /** Remote polls waiting for the DO's next alarm. */
  readonly #ticks = new Set<() => void>();
  /** The deployment's executors (#142). */
  #plan?: ExecutorPlan;
  /** The session's engine instances, by engine name, with their idle timers. */
  readonly #engines = new Map<
    string,
    { instance: Promise<EngineInstance>; idle?: ReturnType<typeof setTimeout> }
  >();

  /** The session's Flue session on this DO (the Flue instance id is the session's id). */
  #flueOf(session: string): FlueSession {
    this.#flue ??= new FlueSession({ state: this.ctx, env: this.env, session });
    return this.#flue;
  }

  /**
   * The session's tool set now (statewalker/statewalker-root#129): Flue's tools over its sandbox,
   * the harness's own and the plugin tools the Workspace DO offers it (its agent's request, its
   * user's role and the mode), a sub-agent's within its parent's. The model is offered exactly
   * these, and the MCP endpoint lists the same documents.
   */
  async #tools(
    config: AgentSessionConfig,
    onApproval: (request: ApprovalRequest, call: StoredCall) => void,
    turn?: string,
    emit?: (item: ItemInput) => void,
    signal?: AbortSignal,
  ) {
    const env = this.env;
    const workspace = workspaceOf(env, config.workspace);
    const within = (name: string) => !config.tools || config.tools.includes(name);
    // `agent.start` only for an agent whose definition lists sub-agents the user may use.
    const delegates = (config.run?.agents ?? []).length > 0;
    const named = [
      ...DB_TOOLS,
      MEMORY_TOOL,
      SESSION_SEARCH_TOOL,
      ...TASKS_TOOLS,
      ...(delegates ? [AGENT_START] : []),
    ].filter(within);
    const set = (await workspace.sessionTools(config.capability, named)) as unknown as {
      harness: string[];
      tools: ToolDefinition[];
      mode: string;
    };
    const plugins = set.tools.filter((d) => within(d[TOOL_EXTENSION].name));
    const ours = [
      ...TRACER_TOOLS.filter(within),
      ...set.harness,
      ...plugins.map((d) => d[TOOL_EXTENSION].name),
    ];
    // An embedding host's own tools (#937), beside ours: a name the session has is ours.
    const hosted = await hostToolsOf(
      embeddingHost(),
      hostSessionOf(config),
      env,
      (name) => within(name) && !ours.includes(name),
      turn,
      signal,
    );
    const offered = [...ours, ...hosted.map((t) => t.name)];
    // The project's databases, at the gate with the session's capability (#136).
    const harness: HostTool[] = [
      ...databaseTools(databaseHost(env, config, config.capability), onApproval),
      // Memory across sessions, the agent's only way to it (#157).
      memoryTool(memoryHost(env, config), onApproval),
      // The project's task queue (#206).
      ...tasksTools(tasksPort(env, config), config.project, onApproval),
      // The user's own earlier sessions in the project (#174).
      sessionSearchTool(sessionSearchOf(env, config)),
      agentStartTool(
        offered,
        {
          startSubAgent: async (req) => {
            const started = (await userOf(env, config.user).startSubAgent(
              config.id,
              config.capability,
              req,
            )) as Awaited<ReturnType<SubAgentHost["startSubAgent"]>>;
            // A rewind of this turn stops the child (statewalker/statewalker-root#190).
            if (turn) await this.#core.childStarted(turn, started.session.id);
            return started;
          },
          run: (child, message, signal) => runChild(env, child, message, signal),
        },
        onApproval,
      ),
    ]
      .filter((t) => set.harness.includes(t.name))
      .map((t) => ({ ...t, executionMode: executionModeOf(harnessDefinition(t)) }));
    let waitingOn: ApprovalRequest | undefined;
    const pluginTools = plugins.map((d) =>
      pluginHostTool(
        d,
        (args) =>
          this.#outbound(config, d, turn, emit, () =>
            workspace.callTool(config.capability, {
              name: d[TOOL_EXTENSION].name,
              args,
              ...(turn ? { turn } : {}),
            }),
          ),
        {
          onApproval,
          waitingOn: () => waitingOn,
          wait: (request) => {
            waitingOn = request;
          },
        },
      ),
    );
    const hostTools = [...harness, ...pluginTools, ...hosted];
    // What a tool call's span says of its tool (statewalker/statewalker-root#182): its kind, and
    // for a plugin tool the permission that grants it.
    const kinds = new Map<string, Record<string, string>>([
      ...harness.map((t) => [t.name, { "tool.kind": "harness" }] as const),
      ...hosted.map((t) => [t.name, { "tool.kind": "host" }] as const),
      ...plugins.map(
        (d) =>
          [
            d[TOOL_EXTENSION].name,
            { "tool.kind": d[TOOL_EXTENSION].route.kind, permission: d[TOOL_EXTENSION].permission },
          ] as const,
      ),
    ]);
    return {
      offered,
      hostTools,
      mode: set.mode,
      toolAttributes: (name: string) => kinds.get(name) ?? { "tool.kind": "files" },
      definitions: [...harness.map(harnessDefinition), ...plugins, ...hosted.map(hostDefinition)],
    };
  }

  /**
   * A plugin tool's call, held to the session's own limits on outbound requests when it sends one
   * (a REST tool, #179): refused before it reaches the workspace, counted here after. The
   * workspace counts its own levels; the warnings it crossed become items of the turn.
   */
  async #outbound(
    config: AgentSessionConfig,
    definition: ToolDefinition,
    turn: string | undefined,
    emit: ((item: ItemInput) => void) | undefined,
    call: () => Promise<{
      output: string;
      isError: boolean;
      secrets?: string[];
      warnings?: WarningView[];
      executor_cpu_ms?: number;
      network?: NetworkRequestView[];
    }>,
  ) {
    // A REST tool, or a remote MCP server's (#135), sends one request per call.
    const kind = definition[TOOL_EXTENSION].route.kind;
    const outbound = kind === "rest" || kind === "mcp";
    // A native tool's isolate time counts against the session's limits too (#130): refused before
    // it runs once the session's limit is spent, counted here after.
    const native = definition[TOOL_EXTENSION].route.kind === "native";
    const scopes = this.#limits.scopes(config);
    if (outbound || native)
      try {
        this.#limits.ledger.check(
          scopes,
          outbound ? { outbound_requests: 1 } : { [ISOLATE_METER]: 1 },
        );
      } catch (e) {
        return { output: String((refusal(e) as Error).message), isError: true };
      }
    const { warnings, executor_cpu_ms, network, ...result } = await call();
    for (const warning of warnings ?? []) emit?.({ kind: "limit_warning", warning });
    for (const n of network ?? []) emit?.({ kind: "network_request", network: n });
    if (native && executor_cpu_ms && executor_cpu_ms > 0)
      for (const warning of this.#limits.ledger.add(
        scopes,
        { [ISOLATE_METER]: executor_cpu_ms },
        this.#limits.meta(config, turn),
      ))
        emit?.({ kind: "limit_warning", warning: warningView(warning) });
    if (outbound)
      for (const warning of this.#limits.ledger.add(
        scopes,
        { outbound_requests: 1 },
        this.#limits.meta(config, turn),
      ))
        emit?.({ kind: "limit_warning", warning: warningView(warning) });
    return result;
  }

  /**
   * The session's own MCP endpoint (`/v1/sessions/{id}/mcp`, statewalker/statewalker-root#129): it
   * lists and calls exactly the tools the session's model is offered, re-read at every message.
   * A call the mode asks about is refused with the approval it waits on.
   */
  async mcp(message: McpMessage) {
    const config = this.#core.config();
    if (!config) throw new Error("ENOENT: no such agent session");
    // A remote session is offered none of our tools (#144).
    const set = async () =>
      config.run?.remote
        ? {
            definitions: [] as ToolDefinition[],
            hostTools: [] as HostTool[],
            mode: "",
            toolAttributes: (_name: string): Record<string, string> => ({}),
          }
        : this.#tools(config, () => {});
    return answerMcp(message, {
      tools: async () => (await set()).definitions,
      call: async (d, args) => {
        const name = d[TOOL_EXTENSION].name;
        const now = await set();
        const tool = now.hostTools.find((t) => t.name === name);
        if (!tool) throw new Error(`EACCES: the tool '${name}' is not offered to this session`);
        // An embedding host's rules on tool calls (#937): a call here cannot wait on an approval.
        const gated = await gateCall(
          embeddingHost(),
          {
            ...hostSessionOf(config),
            tool: name,
            args,
            kind: now.toolAttributes(name)["tool.kind"] ?? "files",
            mode: now.mode,
          },
          this.env,
          { replayable: false, unattended: !!config.unattended },
        );
        if (gated !== undefined) return { output: gated, isError: true };
        const r = await tool.execute(args);
        return {
          output: r.output,
          isError: !!r.isError,
          ...(r.secrets?.length ? { secrets: r.secrets } : {}),
        };
      },
    });
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#limits = new SessionLimits(ctx.storage.sql, env);
    this.#remote = new RemoteCore(ctx.storage.sql, {
      pollMs: Number(env.UHP_POLL_MS) || 2000,
      inputMaxBytes: Number(env.UHP_INPUT_MAX_BYTES) || 4 * 1024 * 1024,
      writeBackMaxBytes: Number(env.UHP_WRITEBACK_MAX_BYTES) || 16 * 1024 * 1024,
    });
    // Every model request goes through the workspace's model gateway, with the session's
    // capability: it picks the model within the user's rights, holds the provider's key, falls
    // back and meters (statewalker/statewalker-root#134).
    const gateway = (
      config: AgentSessionConfig,
      turn?: string,
      emit?: (item: ItemInput) => void,
      onApproval?: OnApproval,
    ): ModelPort => {
      const workspace = workspaceOf(env, config.workspace);
      return {
        request: async (call) => {
          try {
            return await modelSpan(env, config, turn, call, () =>
              this.#metered(config, turn, call, emit, (c) =>
                workspace.modelRequest(config.capability, { ...c, ...(turn ? { turn } : {}) }),
              ),
            );
          } catch (e) {
            // A limit that asks (session or user level, attended): the turn ends waiting on the
            // user's approval, without asking the model. Any other refusal fails the request.
            if (!onApproval || !(await this.#asks(config, e, onApproval))) throw e;
            return {
              message: {
                ...errorMessage(undefined, ""),
                stopReason: "stop",
                errorMessage: undefined,
              },
              model: config.model ?? "gateway",
              attempts: [],
            } as ModelResponse;
          }
        },
      };
    };
    const compaction = parseCompaction(env.COMPACTION);
    for (const problem of compaction.problems) console.warn(`COMPACTION: ${problem}`);
    this.#core = new AgentSessionCore({
      sql: ctx.storage.sql,
      telemetry: telemetryOf(env, "agent"),
      // A remote session's task runs on through a restart: its turn picks it up again.
      resumable: (turn) => this.#remote.resumable(turn),
      // A remote session's items never go to our model, a summarizer's either.
      compacts: (config) => !config.run?.remote,
      compaction: {
        // The summarizer runs on the session's model, through the gateway like every request.
        summarizer: createModelSummarizer({
          complete: (req) => {
            const config = this.#core.config();
            if (!config) throw new Error("ENOENT: no such agent session");
            return completeWith(gateway(config))(req);
          },
        }),
        options: compaction.options,
      },
      runTurn: async (
        {
          config,
          turn,
          content,
          continues,
          model,
          context,
          path,
          signal,
          onSteer,
          onApproval,
          waiting,
        },
        emit,
      ) => {
        // A remote agent session: the turn is one task of its UHP server (#144), continuing from
        // the remote response on the turn's path (statewalker/statewalker-ai#84).
        if (config.run?.remote) {
          const run = {
            config,
            turn,
            content,
            context,
            ...(path ? { path } : {}),
            signal,
            onSteer,
            onApproval,
            waiting,
          };
          const running = this.#remote.run(
            this.#remotePort(config, turn, emit),
            continues ? { ...run, continues: true } : run,
            emit,
          );
          // The turn outlives the call that queued it, and waits on alarms and timers: its
          // event stays alive until it ends, as Flue's turns' do (CellD drops the timers and
          // continuations of an event that has ended; statewalker/statewalker-root#141).
          this.ctx.waitUntil(running.catch(() => {}));
          return running;
        }
        const workspace = workspaceOf(env, config.workspace);
        // `node`, `python` and the deployment's programs in the `bash` tool (#142).
        const code = this.#codePort(config, turn, onApproval, emit);
        // The session's tool set now: exactly what its MCP endpoint lists (#129).
        const set = await this.#tools(config, onApproval, turn, emit, signal);
        // An embedding host's run hooks and rules on tool calls (#937), before ours.
        const host = embeddingHost();
        const who = hostSessionOf(config);
        const hooks = runHooksOnce(host, who, turn, env);
        const replayable = new Set(set.hostTools.map((t) => t.name));
        // Its commands of the `bash` tool (#1190): each a tool call for the limits, and none once
        // the line waits on the user.
        const exec = withHostCommands(
          code.port,
          await hostCommandsOf(host, who, env, code.port.commands),
          who,
          turn,
          signal,
          async (name) => {
            if (code.held || waiting?.())
              throw codedError("EACCES", "waiting on the user's approval: not run");
            for (const warning of await this.#charge(config, "tool_calls", 1, turn, { tool: name }))
              emit({ kind: "limit_warning", warning });
          },
        );
        // Memory, primed at the session's start and after each compaction (#157).
        const memory = await this.#priming(config, context, emit);
        // The embedding host's instructions for the session, after the agent's own (#941).
        const hostInstructions = await host?.instructions?.(who, env);
        const instructions = [
          config.run?.instructions,
          hostInstructions,
          memory.instructions,
          memory.data,
        ]
          .filter((x) => x?.trim())
          .join("\n\n");
        return this.#flueOf(config.id).run(
          {
            id: config.id,
            turn,
            agent: config.agent,
            ...(instructions ? { instructions } : {}),
            project: config.project,
            files: approvalAware(
              // Each change is recorded under the turn, with its pre-image (#191).
              filesOverRpc(
                (method, args) => workspace.files(config.capability, method, args, turn),
                { blockSize: blockSizeOf(env) },
              ),
              onApproval,
              // A run of code waiting on the user stops the rest of its command line (#142).
              () => code.held,
            ),
            models: gateway(config, turn, emit, onApproval),
            ...(config.model ? { model: config.model } : {}),
            ...(model ? { requested: model } : {}),
            content,
            ...(continues ? { continues: true } : {}),
            context,
            waiting,
            signal,
            onSteer,
            tools: set.hostTools,
            allowTools: set.offered,
            exec,
            // Every tool call counts against the limits on tool calls (#179): a refused call is
            // not run, and the agent carries on with the refusal.
            telemetry: telemetryOf(env, "agent"),
            toolAttributes: set.toolAttributes,
            admitTool: async (name, args) => {
              const kind = set.toolAttributes(name)["tool.kind"] ?? "files";
              // A turn waiting on an approval runs no further host tool of its batch (as plugin,
              // memory and database tools don't): it ends at the pending call.
              if (kind === "host" && waiting?.())
                return "waiting on the user's approval: this call was not run";
              const hooked = await hooks();
              if (hooked !== undefined) return hooked;
              const gated = await gateCall(
                host,
                {
                  ...who,
                  turn,
                  tool: name,
                  args,
                  kind,
                  mode: set.mode,
                },
                env,
                { replayable: replayable.has(name), unattended: !!config.unattended, onApproval },
              );
              if (gated !== undefined) return gated;
              try {
                const crossed = await this.#charge(config, "tool_calls", 1, turn, { tool: name });
                for (const warning of crossed) emit({ kind: "limit_warning", warning });
                return undefined;
              } catch (e) {
                return this.#breach(config, e, onApproval);
              }
            },
            ...(config.plugins ? { plugins: config.plugins } : {}),
          },
          emit,
        );
      },
      runAction: async (config, call, turn) => {
        if (call.method === "limit") return this.#raise(config, call);
        // A remote session's answers went to its server with the answer; its task is started by
        // the turn that continues. A write-back runs once, with the user's grant.
        if (call.method === "remote" || call.method === "input") return {};
        // A sub-agent's approval: the answer continued the sub-agent; its outcome is the result.
        if (call.method === "agent")
          return outcomeOf(
            call.path,
            await agentOf(env, call.path).answerTurn(String(call.target)),
          );
        if (call.method === "changeset")
          try {
            return await this.#remote.applyWriteBack(
              this.#remotePort(config, turn),
              String(call.target ?? ""),
            );
          } catch (e) {
            const request = approvalOf(e);
            if (request) return { $approval: request };
            throw e;
          }
        if (call.method === "memory") return runStoredMemoryCall(memoryHost(env, config), call);
        if (call.method === "tasks") return runStoredTasksCall(tasksPort(env, config), call);
        // An approved run of code: run now, decided again (the user's grant is used up).
        if (call.method === "run") {
          // What the run adds to the answer turn (its network requests, limit warnings).
          const items: ItemInput[] = [];
          try {
            const run = JSON.parse(new TextDecoder().decode(call.content ?? new Uint8Array()));
            // An approved request of the shell's curl or wget: sent again, decided again.
            if (run?.request && typeof run.request === "object") {
              const net = this.#egressPort(config, turn, "shell", (item) => items.push(item));
              try {
                const r = await net.fetch(fetchedRequest(run.request));
                const text = new TextDecoder().decode(r.body);
                return {
                  output: `HTTP ${r.status}\n${text.slice(0, 64 * 1024)}`,
                  isError: r.status >= 400,
                  ...(items.length ? { items } : {}),
                };
              } catch (e) {
                if (net.asked) return { $approval: net.asked, ...(items.length ? { items } : {}) };
                throw e;
              }
            }
            const out = runOutput(
              await this.#runCode(config, turn, run as CodeRun, (item) => items.push(item)),
            );
            return { ...out, ...(items.length ? { items } : {}) };
          } catch (e) {
            const request = approvalOf(e);
            if (request) return { $approval: request, ...(items.length ? { items } : {}) };
            return {
              output: String((e as Error)?.message ?? e),
              isError: true,
              ...(items.length ? { items } : {}),
            };
          }
        }
        if (call.method === "db")
          return runStoredDatabaseCall(databaseHost(env, config, config.capability), call);
        if (call.method === HOST_METHOD) return this.#runHostGated(config, call, turn);
        const workspace = workspaceOf(env, config.workspace);
        if (call.method === "tool") {
          // An approved tool call runs again at the workspace, re-checked against the current set.
          try {
            const run = () =>
              workspace.callTool(config.capability, {
                name: call.path,
                args: JSON.parse(new TextDecoder().decode(call.content ?? new Uint8Array())),
                ...(turn ? { turn } : {}),
              });
            // Held to the session's own limits as a direct call is (#outbound): outbound requests,
            // a native tool's isolate time.
            const definition = (await this.#tools(config, () => {})).definitions.find(
              (d) => d[TOOL_EXTENSION]?.name === call.path,
            );
            if (definition)
              return await this.#outbound(config, definition, undefined, undefined, run);
            const { executor_cpu_ms: _ms, warnings: _w, network: _n, ...result } = await run();
            return result;
          } catch (e) {
            const request = approvalOf(e);
            if (request) return { $approval: request };
            throw e;
          }
        }
        const files = filesOverRpc(
          (method, args) => workspace.files(config.capability, method, args, turn),
          { blockSize: blockSizeOf(env) },
        );
        return runStoredCall(files, call);
      },
      // An agent session → user call (a Workspace DO never calls a User DO).
      recordApprovals: async (config, requests) => {
        const recorded = await userOf(env, config.user).recordApprovals(config.id, requests);
        // A sub-agent's approvals also go to its root session's events stream.
        if (config.root && config.root !== config.id)
          await agentOf(env, config.root).subAgentApprovals(config.id, requests);
        return recorded.map((a) => ({ id: a.id, expires: a.expires }));
      },
      // An approval no one answers in its time continues its turn from the DO's alarm.
      wake: (at) => {
        void this.#arm(at);
      },
      // A rewind cancels the approvals of the turns it rewound, at the user's User DO.
      cancelApprovals: (config, ids) => userOf(env, config.user).cancelApprovals(config.id, ids),
      // A rewind's revert of files, at the gate (#191).
      revertFiles: (config, scope) =>
        workspaceOf(env, config.workspace).revertFiles(config.capability, scope),
      // An answer here continues the parent's turn waiting on it through agent.start (#88).
      subAgentAnswered: (config, approval, decision) =>
        agentOf(env, String(config.parent)).subAgentAnswered(approval, decision),
      // An answer the child took while the turn waiting on it still ran (#88).
      subAgentDecision: (_config, stored) =>
        agentOf(env, stored.path).answerDecision(String(stored.target)),
      effectOf,
      // The topic titles on the active path, kept in the user's session index (#174).
      onTopics: (config, titles) =>
        userOf(env, config.user).sessionTopics(config.id, config.capability, titles),
      // An unattended session's turn ended: a trigger's fire acks its tasks (#207).
      onTurnEnded: async (config, turn) => {
        if (!config.unattended) return;
        const told = workspaceOf(env, config.workspace)
          .triggerTurnEnded(config.capability, {
            id: turn.id,
            status: turn.status,
            ...(turn.usage ? { cost: turn.usage.cost } : {}),
          })
          .catch(() => {});
        this.ctx.waitUntil(told);
        await told;
      },
    });
  }

  // --- triggers (statewalker/statewalker-root#207) ----------------------------------------------

  /**
   * A trigger's new session, asked by its workspace for this DO's session id: the owner's User DO
   * puts it in their index as an unattended session of theirs (deciding membership and the agent at
   * the workspace now), then it starts and takes the fire's message.
   */
  async fireTrigger(req: {
    id: string;
    workspace: string;
    owner: string;
    userCapability: string;
    request: TriggeredSessionRequest;
    message: string;
  }) {
    if (this.#core.config()) throw codedError("EEXIST", "the session exists");
    const { config } = await userOf(this.env, req.owner).startTriggeredSession(
      req.id,
      req.workspace,
      req.userCapability,
      req.request,
    );
    await this.start(config);
    return this.send({ content: req.message, delivery: "next", ignored: [], origin: "agent" });
  }

  /**
   * A trigger's message to this session, one of its owner's: only an unattended session of the
   * owner's in the trigger's workspace and project, not archived or revoked (their User DO says).
   */
  async sendTriggered(req: { workspace: string; owner: string; project: string; message: string }) {
    const config = this.#core.config();
    if (
      !config ||
      config.user !== req.owner ||
      config.workspace !== req.workspace ||
      config.project !== req.project
    )
      throw codedError("ENOENT", "no such session of the trigger's owner");
    if (!config.unattended) throw codedError("EINVAL", "the target session is not unattended");
    await userOf(this.env, req.owner).triggerTarget(req.workspace, config.id);
    return this.send({ content: req.message, delivery: "next", ignored: [], origin: "agent" });
  }

  /** Archives a trigger's session after its time, as its owner would, with its sub-agents. */
  async archiveTriggered(req: { workspace: string; owner: string; userCapability: string }) {
    const config = this.#core.config();
    if (!config || config.user !== req.owner || config.workspace !== req.workspace) return;
    const tree = await userOf(this.env, req.owner).archiveTriggeredSession(
      req.workspace,
      req.userCapability,
      config.id,
    );
    await this.archive();
    for (const id of tree.filter((t) => t !== config.id))
      await agentOf(this.env, id)
        .archive()
        .catch(() => {});
  }

  start(config: AgentSessionConfig): Promise<void> {
    return this.#core.start(config);
  }

  /**
   * The memory the session is primed with (statewalker/statewalker-root#157): every kind whole, as
   * a frozen snapshot taken at the session's first turn and again after each compaction (the top
   * level of the context changed), never every turn. Each new snapshot is recorded as a
   * `memory_primed` item: each entry's kind, id, version and tokens, and the entries the scans
   * blocked or that were changed outside the memory service, for the user. A kind its DO cannot
   * answer now is left out of the snapshot; the turn still runs.
   */
  async #priming(
    config: AgentSessionConfig,
    context: TurnRun["context"],
    emit: (item: ItemInput) => void,
  ): Promise<{ instructions: string; data: string }> {
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS memory_primes (id INTEGER PRIMARY KEY AUTOINCREMENT,
      generation TEXT NOT NULL, instructions TEXT NOT NULL, data TEXT NOT NULL,
      created INTEGER NOT NULL)`);
    const generation = (context ?? [])
      .flatMap((e) => (e.type === "summary" ? [e.summary.id] : []))
      .join(",");
    const last = sql.exec("SELECT * FROM memory_primes ORDER BY id DESC LIMIT 1").toArray()[0] as
      | { generation: string; instructions: string; data: string }
      | undefined;
    if (last && last.generation === generation)
      return { instructions: last.instructions, data: last.data };
    let snapshot: Awaited<ReturnType<ReturnType<typeof memoryHost>["prime"]>>;
    try {
      snapshot = await memoryHost(this.env, config).prime();
    } catch (e) {
      console.warn(`memory of ${config.id}: ${String((e as Error)?.message ?? e)}`);
      return { instructions: last?.instructions ?? "", data: last?.data ?? "" };
    }
    const priming = primingOf(snapshot);
    sql.exec(
      "INSERT INTO memory_primes (generation, instructions, data, created) VALUES (?, ?, ?, ?)",
      generation,
      priming.instructions,
      priming.data,
      Date.now(),
    );
    // Nothing primed, nothing flagged: no item.
    if (priming.entries.length || priming.flagged.length || priming.skipped.length)
      emit({
        kind: "memory_primed",
        memory: { entries: priming.entries, flagged: priming.flagged, skipped: priming.skipped },
      });
    return { instructions: priming.instructions, data: priming.data };
  }

  /**
   * Runs a tool call the embedding host's gate asked about, once the user approved it (#937):
   * the tool of the session's current set with that name, with the stored arguments, past the
   * host's gate (the user answered it) but not past the tool's own checks: a plugin tool's call
   * the mode asks about waits on that approval in turn.
   */
  async #runHostGated(
    config: AgentSessionConfig,
    call: StoredCall,
    turn?: string,
  ): Promise<unknown> {
    let asked: ApprovalRequest | undefined;
    const set = await this.#tools(
      config,
      (request) => {
        asked ??= request;
      },
      turn,
    );
    const tool = set.hostTools.find((t) => t.name === call.path);
    if (!tool)
      return {
        output: `EACCES: the tool '${call.path}' is not offered to this session any more`,
        isError: true,
      };
    // The approved call counts against the limits on tool calls as a direct call does (#179):
    // the gate asked before it was charged.
    try {
      await this.#charge(config, "tool_calls", 1, turn, { tool: call.path });
    } catch (e) {
      return { output: await this.#breach(config, e), isError: true };
    }
    try {
      const args = JSON.parse(new TextDecoder().decode(call.content ?? new Uint8Array()));
      const r = await tool.execute(args ?? {});
      if (asked) return { $approval: asked };
      return {
        output: r.output,
        isError: !!r.isError,
        ...(r.secrets?.length ? { secrets: r.secrets } : {}),
      };
    } catch (e) {
      if (asked) return { $approval: asked };
      const request = approvalOf(e);
      if (request) return { $approval: request };
      return { output: String((e as Error)?.message ?? e), isError: true };
    }
  }

  /**
   * What a refusal by a limit tells the agent. A limit that asks (session, member or user level)
   * waits on the user's approval when someone is there to give it (the turn then ends waiting),
   * and denies when the session is unattended (statewalker/statewalker-root#127).
   */
  async #breach(config: AgentSessionConfig, e: unknown, onApproval?: OnApproval): Promise<string> {
    const text = String((e as Error)?.message ?? e);
    if (onApproval && (await this.#asks(config, e, onApproval)))
      return `${text}; waiting on the user's approval to raise it`;
    const limit = limitOfMessage(text);
    if (limit?.verdict === "ask")
      return settleAsk({ verdict: "ask", reason: text }, { unattended: !!config.unattended })
        .reason;
    return text;
  }

  /** Records an approval for a limit that asks, when the session is attended: true if it did. */
  async #asks(config: AgentSessionConfig, e: unknown, onApproval: OnApproval): Promise<boolean> {
    const text = String((e as Error)?.message ?? e);
    const limit = limitOfMessage(text);
    if (!text.includes("ELIMIT") || limit?.verdict !== "ask") return false;
    if (
      settleAsk({ verdict: "ask" as const, reason: text }, { unattended: !!config.unattended })
        .verdict !== "ask"
    )
      return false;
    const path = `${String(limit.key)}@${Number(limit.value)}`;
    const id = await approvalId(config.id, "limit", path);
    onApproval(
      {
        id,
        session: config.id,
        project: config.project,
        action: { method: "limit", path },
        permission: `limits.raise:${String(limit.meter)}`,
        reason: text.slice(text.indexOf("ELIMIT")),
      },
      { method: "limit", path, target: String(Number(limit.increment) || 0) },
    );
    return true;
  }

  /**
   * Runs an approved raise of a limit (statewalker/statewalker-root#179): by one increment, at the
   * DO that counts its level; the member's and the user's check the user's approval themselves.
   */
  async #raise(config: AgentSessionConfig, call: { path: string; target?: string }) {
    const at = call.path.lastIndexOf("@");
    const key = call.path.slice(0, at);
    const increment = Number(call.target) || 0;
    const level = (JSON.parse(key) as unknown[])[0];
    const approval = await approvalId(config.id, "limit", call.path);
    if (level === "session") this.#limits.ledger.raise(key, increment);
    else if (level === "member")
      await workspaceOf(this.env, config.workspace).raiseLimit(config.capability, {
        approval,
        key,
        increment,
      });
    else if (level === "user")
      await userOf(this.env, config.user).raiseLimit(config.id, { approval, key, increment });
    else throw new Error(`EACCES: a ${String(level)} limit is never raised by an approval`);
    return { raised: true };
  }

  /**
   * One model request with the session's own limits (statewalker/statewalker-root#179): the
   * workspace reserves its levels in the gateway; the session's level (counted here) and, for the
   * user's own keys, the user's (counted in their User DO) reserve the request's worst case first
   * and settle to the real usage after. Every limit the usage crossed the warning share of is left
   * as an item.
   */
  async #metered(
    config: AgentSessionConfig,
    turn: string | undefined,
    call: ModelCall,
    emit: ((item: ItemInput) => void) | undefined,
    request: (call: ModelCall) => Promise<ModelResponse>,
  ): Promise<ModelResponse> {
    const warn = (warnings: unknown[] | undefined) => {
      for (const warning of warnings ?? [])
        emit?.({ kind: "limit_warning", warning: warning as WarningView });
    };
    const scopes = this.#limits.scopes(config);
    const sessionBound = scopes.some((s) => s.limits.some((l) => l.meter.startsWith("model_")));
    if (!sessionBound && !config.ownKeys) {
      const response = await request(call);
      warn(response.warnings);
      return response;
    }
    const workspace = workspaceOf(this.env, config.workspace);
    const estimate = await workspace.modelEstimate(config.capability, call);
    const meta = this.#limits.meta(config, turn);
    let reserved: string | undefined;
    try {
      if (sessionBound) reserved = this.#limits.ledger.reserve(scopes, estimate.worst, meta).id;
    } catch (e) {
      throw refusal(e);
    }
    const user = userOf(this.env, config.user);
    let own: string | undefined;
    let response: ModelResponse | undefined;
    try {
      if (estimate.own) own = await user.reserveOwnKey(meta, estimate.own);
      response = await request(call);
    } finally {
      const all = { model_tokens: 0, model_spend: 0 };
      const mine = { model_tokens: 0, model_spend: 0, model_requests: 0 };
      // The own-key model, so the user's usage report groups it (#181).
      let ownModel: string | undefined;
      for (const { usage } of response?.attempts ?? []) {
        // Each request on the user's own key counts against their buckets (#180).
        if (!usage.charged) mine.model_requests += 1;
        for (const into of usage.charged ? [all] : [all, mine]) {
          if (!usage.charged) ownModel = usage.model;
          into.model_tokens += usage.input_tokens + usage.output_tokens;
          into.model_spend += usage.cost ?? 0;
        }
      }
      if (reserved) warn(this.#limits.ledger.settle(reserved, all, meta).map(warningView));
      if (own)
        warn(await user.settleOwnKey(own, mine, meta, ownModel ? { model: ownModel } : undefined));
    }
    warn(response.warnings);
    return response;
  }

  /** The deployment's executors on this runtime (statewalker/statewalker-root#142), read once. */
  #executors(): ExecutorPlan {
    if (!this.#plan) {
      this.#plan = parseExecutors(this.env.EXECUTORS, {
        isolate: !!this.env.LOADER,
        lightContainer: lightContainerOffered(this.env.LOADER),
        engines: codeEngines(),
      });
      if (this.#plan.problems.length) console.warn(`EXECUTORS: ${this.#plan.problems.join("; ")}`);
    }
    return this.#plan;
  }

  /**
   * The `bash` tool's executors for one turn: a run the mode asks about is stored as the exact run
   * and ends the turn waiting on the user's approval.
   */
  #codePort(
    config: AgentSessionConfig,
    turn: string,
    onApproval: (request: ApprovalRequest, call: StoredCall) => void,
    emit: (item: ItemInput) => void,
  ): { port: CodePort; readonly held: ApprovalRequest | undefined } {
    // The approval a run of this turn waits on: from then on nothing more of the command line
    // runs code or changes a file (the shell goes on, but only to print), so the user answers
    // before anything after it happens.
    let held: ApprovalRequest | undefined;
    const port: CodePort = {
      commands: routedCommands(this.#executors()),
      // The shell's curl and wget, through the egress gateway: a request the mode asks about is
      // stored as itself and sent again once approved.
      fetch: async (request) => {
        if (held) throw new ApprovalPending(held);
        const net = this.#egressPort(config, turn, "shell", emit);
        try {
          return await net.fetch(request);
        } catch (e) {
          if (!net.asked) throw e;
          held = net.asked;
          onApproval(held, {
            method: "run",
            path: held.action.path,
            content: new TextEncoder().encode(
              JSON.stringify({ command: "curl", request: storedRequest(request) }),
            ),
          });
          throw new ApprovalPending(held);
        }
      },
      run: async (run) => {
        if (held) throw new ApprovalPending(held);
        try {
          return await this.#runCode(config, turn, run, emit);
        } catch (e) {
          const request = approvalOf(e);
          if (!request) throw e;
          held = request;
          onApproval(request, {
            method: "run",
            path: request.action.path,
            content: new TextEncoder().encode(JSON.stringify(run)),
          });
          throw new ApprovalPending(request);
        }
      },
    };
    return {
      port,
      get held() {
        return held;
      },
    };
  }

  /**
   * One run of code from the `bash` tool (statewalker/statewalker-root#142): routed to the
   * executor the deployment picked for its kind (ENOSYS without one), decided as `code.run:<kind>`
   * by the Workspace DO (roles and mode), then run with the session's files only, its time charged
   * as `executor_cpu_ms:<executor kind>` to the session and its member, project and workspace as it
   * goes, and ended when a limit refuses more or at EXEC_TIMEOUT_MS.
   */
  async #runCode(
    config: AgentSessionConfig,
    turn: string | undefined,
    run: CodeRun,
    emit?: (item: ItemInput) => void,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const plan = this.#executors();
    const command = String(run?.command ?? "");
    const kind = codeKindOf(command, plan);
    if (!kind) throw codedError("ENOSYS", `${command} is not code this harness runs`);
    const executor = plan.executors[kind];
    if (!executor) throw noExecutor(plan, kind);
    const args = Array.isArray(run.args) ? run.args.map(String) : [];
    const cwd = normalise(String(run.cwd || `/${config.project}`));
    const exact: CodeRun = {
      command,
      args,
      cwd,
      ...(run.stdin ? { stdin: String(run.stdin) } : {}),
      ...(run.env ? { env: run.env } : {}),
    };
    const env = this.env;
    const workspace = workspaceOf(env, config.workspace);
    // The run's own file changes are decided by the mode as it goes: one the mode asks about is
    // refused (a running program cannot wait for an approval).
    const files = filesOverRpc(
      async (method, a) => {
        try {
          return await (workspace.files(config.capability, method, a, turn) as Promise<unknown>);
        } catch (e) {
          const asked = approvalOf(e);
          if (!asked) throw e;
          throw codedError(
            "EACCES",
            `the mode asks before this (${asked.reason}), and a running program cannot wait for an approval`,
          );
        }
      },
      { blockSize: blockSizeOf(env) },
    );
    // A `node` script is bundled first: what runs is that bundle, held to the acceptance check, and
    // on CellB Node only once its hash is approved (#94), so nothing is asked of the user for a
    // script that cannot run.
    const bundled = executor.kind === "isolate" ? await this.#nodeBundle(exact, files) : undefined;
    await workspace.decideRun(config.capability, {
      kind,
      line: [command, ...args].join(" "),
      content: JSON.stringify(exact),
    });
    const meter = `executor_cpu_ms:${executor.kind}`;
    const detail = { command };
    // The run's network: the egress gateway. A request the mode asks about ends the run (at its
    // next charge) and the run waits on the user's approval, re-run once answered.
    const net = this.#egressPort(config, turn, executor.kind, emit);
    const charge = async (ms: number) => {
      if (net.asked) throw approvalError(net.asked);
      for (const warning of await this.#charge(config, meter, ms, turn, detail))
        emit?.({ kind: "limit_warning", warning });
    };
    const record = async (ms: number) => {
      await workspace.chargeUsage(config.capability, {
        meter,
        amount: ms,
        ...(turn ? { turn } : {}),
        detail,
        record: true,
      });
      this.#limits.ledger.add(
        this.#limits.scopes(config),
        { [meter]: ms },
        this.#limits.meta(config, turn),
        detail,
      );
    };
    const timeout = Number(env.EXEC_TIMEOUT_MS) > 0 ? Number(env.EXEC_TIMEOUT_MS) : 60_000;
    const maxOutput = Number(env.EXEC_MAX_OUTPUT) > 0 ? Number(env.EXEC_MAX_OUTPUT) : 1 << 20;
    return telemetryOf(env, "agent").span(
      "executor.run",
      {
        "session.id": config.id,
        "turn.id": turn,
        "executor.kind": executor.kind,
        "code.kind": kind,
      },
      async (span) => {
        let result: { stdout: string; stderr: string; exitCode: number };
        try {
          result = await this.#onExecutor(config, kind, executor, exact, {
            files,
            ...(bundled ? { bundled } : {}),
            timeout,
            maxOutput,
            charge,
            record,
            fetch: net.fetch,
          });
        } catch (e) {
          if (net.asked) throw approvalError(net.asked);
          throw e;
        }
        if (net.asked) throw approvalError(net.asked);
        span.set({ exit_code: result.exitCode });
        return result;
      },
      turn ? { parent: turnTrace(turn) } : {},
    );
  }

  /**
   * The egress gateway as one run reaches it (statewalker/statewalker-root#208): each request is
   * held to the session's own limit on outbound requests, sent through the Workspace DO (which
   * decides it and counts it for the workspace, project and member), and recorded as a
   * `network_request` item, sent or refused. A request the mode asks about is refused to the code
   * and kept as `asked`: the run is ended and waits on the user's approval.
   */
  #egressPort(
    config: AgentSessionConfig,
    turn: string | undefined,
    executor: string,
    emit?: (item: ItemInput) => void,
  ): {
    fetch(request: HostFetchRequest): Promise<HostFetchResponse>;
    readonly asked?: ApprovalRequest;
  } {
    let asked: ApprovalRequest | undefined;
    const workspace = workspaceOf(this.env, config.workspace);
    const scopes = this.#limits.scopes(config);
    return {
      get asked() {
        return asked;
      },
      fetch: async (request) => {
        if (asked) throw codedError("EACCES", "the run waits on the user's approval");
        try {
          this.#limits.ledger.check(scopes, { outbound_requests: 1 });
        } catch (e) {
          throw refusal(e);
        }
        const answer = await workspace.egress(config.capability, {
          request: {
            url: String(request?.url ?? ""),
            ...(request?.method ? { method: String(request.method) } : {}),
            ...(request?.headers ? { headers: request.headers } : {}),
            ...(request?.body ? { body: new Uint8Array(request.body) } : {}),
            ...((request as { redirect?: string })?.redirect === "manual"
              ? { redirect: "manual" as const }
              : {}),
          },
          ...(turn ? { turn } : {}),
        });
        emit?.({ kind: "network_request", network: { ...answer.record, executor } });
        if (answer.response)
          for (const warning of this.#limits.ledger.add(
            scopes,
            { outbound_requests: 1 },
            this.#limits.meta(config, turn),
          ))
            emit?.({ kind: "limit_warning", warning: warningView(warning) });
        if (answer.approval) {
          asked = answer.approval;
          throw codedError(
            "EACCES",
            `the mode asks before this request (${answer.approval.reason}); the run waits on the user's approval`,
          );
        }
        if (!answer.response) throw new Error(answer.error ?? "EIO: the request failed");
        const { status, url, headers, body } = answer.response;
        return { status, url, headers, body };
      },
    };
  }

  /**
   * A `node` run's script, bundled (./node-runner.ts). Where isolates run approved bundles only
   * (CellB Node, whose isolates are threads of the host's own process, #94), the bundle runs only
   * once its sha-256 is in APPROVED_BUNDLES: ENOSYS otherwise, naming the hash to approve.
   */
  async #nodeBundle(run: CodeRun, files: ReturnType<typeof filesOverRpc>) {
    const script = run.args[0];
    if (!script || script.startsWith("-"))
      throw codedError("EINVAL", "node runs a script file here: node <script> [arguments]");
    const path = normalise(script.startsWith("/") ? script : `${run.cwd}/${script}`);
    const code = await bundleNodeScript(files, path, await toolEsbuild());
    if (isolatesApprovedOnly()) {
      const hash = await sha256(code);
      const approved = String(this.env.APPROVED_BUNDLES ?? "")
        .split(/[\s,]+/)
        .map((h) => h.trim().toLowerCase());
      if (!approved.includes(hash))
        throw codedError(
          "ENOSYS",
          `on this runtime (CellB Node) isolates run approved bundles only: ${path} bundles to sha256 ${hash}, which is not approved (APPROVED_BUNDLES)`,
        );
    }
    return { code, path };
  }

  async #onExecutor(
    config: AgentSessionConfig,
    kind: CodeKind,
    executor: Executor,
    run: CodeRun,
    o: {
      files: ReturnType<typeof filesOverRpc>;
      bundled?: { code: string; path: string };
      timeout: number;
      maxOutput: number;
      charge(ms: number): Promise<void>;
      record(ms: number): Promise<void>;
      fetch?: (request: HostFetchRequest) => Promise<HostFetchResponse>;
    },
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    if (executor.kind === "isolate") {
      const loader = this.env.LOADER;
      if (!loader) throw noExecutor(this.#executors(), kind);
      const { code, path } = o.bundled ?? (await this.#nodeBundle(run, o.files));
      const r = await runNodeScript(loader, {
        code,
        script: path,
        args: run.args.slice(1),
        cwd: run.cwd,
        ...(run.stdin ? { stdin: run.stdin } : {}),
        ...(run.env ? { env: run.env } : {}),
        files: o.files,
        ...(o.fetch ? { fetch: o.fetch } : {}),
        timeoutMs: o.timeout,
        maxOutput: o.maxOutput,
        charge: o.charge,
        record: o.record,
      });
      return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
    }
    if (executor.kind === "light-container")
      return runInLightContainer(this.env.LOADER, {
        command: run.command,
        args: run.args,
        cwd: run.cwd,
        ...(run.stdin ? { stdin: run.stdin } : {}),
        ...(run.env ? { env: run.env } : {}),
        files: o.files,
        timeoutMs: o.timeout,
        charge: o.charge,
        record: o.record,
      }).then((r) => ({
        stdout: capOutput(r.stdout, o.maxOutput),
        stderr: capOutput(r.stderr, o.maxOutput),
        exitCode: r.exitCode,
      }));
    if (executor.kind !== "engine") throw noExecutor(this.#executors(), kind);
    const name = executor.engine;
    const instance = await this.#engine(config, name, executor, o.files);
    // Refused before it starts once a limit is spent.
    await o.charge(1);
    const out = await runMetered(
      (signal) =>
        instance.run(
          {
            command: run.command,
            args: run.args,
            cwd: run.cwd,
            ...(run.stdin ? { stdin: run.stdin } : {}),
            ...(run.env ? { env: run.env } : {}),
            maxOutput: o.maxOutput,
            ...(o.fetch ? { fetch: o.fetch } : {}),
          },
          signal,
        ),
      { timeoutMs: o.timeout, charge: o.charge, record: o.record },
    );
    this.#idleEngine(name);
    if ("killed" in out) {
      // An ended run's engine is replaced: nothing it left behind reaches the next run.
      this.#closeEngine(name);
      throw new Error(out.killed);
    }
    return {
      stdout: capOutput(String(out.value.stdout ?? ""), o.maxOutput),
      stderr: capOutput(String(out.value.stderr ?? ""), o.maxOutput),
      exitCode: Number(out.value.exitCode) || 0,
    };
  }

  /** The session's own instance of an engine, opened on first use (#94: never shared). */
  #engine(
    config: AgentSessionConfig,
    name: string,
    executor: Extract<Executor, { kind: "engine" }>,
    files: ReturnType<typeof filesOverRpc>,
  ): Promise<EngineInstance> {
    let open = this.#engines.get(name);
    if (!open) {
      const memory = Number(this.env.ENGINE_MEMORY_MB);
      const instance = executor.instance.open({
        session: config.id,
        files,
        memoryMb: memory > 0 ? memory : 1024,
      });
      open = { instance };
      this.#engines.set(name, open);
      instance.catch(() => this.#engines.delete(name));
    }
    if (open.idle) clearTimeout(open.idle);
    open.idle = undefined;
    return open.instance;
  }

  /** An engine idle for ENGINE_IDLE_MS is closed. */
  #idleEngine(name: string) {
    const open = this.#engines.get(name);
    if (!open) return;
    if (open.idle) clearTimeout(open.idle);
    open.idle = setTimeout(() => this.#closeEngine(name), ENGINE_IDLE_MS);
  }

  #closeEngine(name: string) {
    const open = this.#engines.get(name);
    if (!open) return;
    this.#engines.delete(name);
    if (open.idle) clearTimeout(open.idle);
    open.instance.then(
      (i) => i.close(),
      () => {},
    );
  }

  #closeEngines() {
    for (const name of [...this.#engines.keys()]) this.#closeEngine(name);
  }

  /**
   * Charges a flow meter of a turn to the session (counted here) and to its member, project and
   * workspace (counted in the Workspace DO), refusing at the first limit: the session's is
   * checked first, then the workspace charges, then the session.
   */
  async #charge(
    config: AgentSessionConfig,
    meter: string,
    amount: number,
    turn?: string,
    detail?: Record<string, unknown>,
  ): Promise<WarningView[]> {
    const scopes = this.#limits.scopes(config);
    try {
      this.#limits.ledger.check(scopes, { [meter]: amount });
    } catch (e) {
      throw refusal(e);
    }
    const workspace = workspaceOf(this.env, config.workspace);
    const crossed = await workspace.chargeUsage(config.capability, {
      meter,
      amount,
      ...(turn ? { turn } : {}),
      ...(detail ? { detail } : {}),
    });
    const own = this.#limits.ledger.charge(
      scopes,
      { [meter]: amount },
      this.#limits.meta(config, turn),
      detail,
    );
    return [...crossed, ...own.map(warningView)];
  }

  /**
   * A message: a new turn (a steer joins the running one) counts against the limits on turns of
   * the session, its member, project and workspace, at once; ELIMIT (429) over one.
   */
  async send(message: AgentMessage) {
    const crossed = message.delivery !== "steer" ? await this.#chargeTurn() : [];
    const accepted = await this.#core.send(message);
    if (crossed.length) this.#core.warn(accepted.turn_id, crossed);
    return accepted;
  }

  /** A new turn, charged to the limits on turns; ELIMIT (429) over one. */
  async #chargeTurn(): Promise<WarningView[]> {
    const config = this.#core.config();
    if (!config) return [];
    try {
      return await this.#charge(config, "turns", 1);
    } catch (e) {
      // Only a limit refuses a message here: a capability the gate refuses (revoked, removed)
      // fails the turn at its first action, as before.
      if (codeOf(e) === "ELIMIT") throw e;
      return [];
    }
  }

  turn(turnId: string) {
    return this.#core.turn(turnId);
  }

  // --- the turn tree (statewalker/statewalker-root#190) -----------------------------------------

  rewind(req: RewindRequest) {
    return this.#core.rewind(req);
  }

  setHead(turn: string | null) {
    return this.#core.setHead(turn);
  }

  /** Refuses an edit of an unknown turn, or while a turn runs, before the new turn is charged. */
  async #idle(turnId: string): Promise<void> {
    await this.#core.turn(turnId);
    if ((await this.#core.status()) === "running")
      throw new Error("EBUSY: a turn is running or queued: cancel it first");
  }

  /** An edit's new turn counts against the limits on turns, as a message does. */
  async edit(turnId: string, req: EditRequest) {
    await this.#idle(turnId);
    const crossed = await this.#chargeTurn();
    const accepted = await this.#core.edit(turnId, req);
    if (crossed.length) this.#core.warn(accepted.turn_id, crossed);
    return accepted;
  }

  async regenerate(turnId: string, req?: RegenerateRequest) {
    await this.#idle(turnId);
    const crossed = await this.#chargeTurn();
    const accepted = await this.#core.regenerate(turnId, req);
    if (crossed.length) this.#core.warn(accepted.turn_id, crossed);
    return accepted;
  }

  branches() {
    return this.#core.branches();
  }

  eraseBranch(turnId: string) {
    return this.#core.eraseBranch(turnId);
  }

  /** The table of contents (statewalker/statewalker-root#174). */
  topics(query?: TopicsQuery) {
    return this.#core.topics(query);
  }

  /** This session's part of a session search of another session of its user (#174). */
  scan(query: SessionScanQuery) {
    return this.#core.scan(query);
  }

  /** The turns around a session search's hit here (#174). */
  openTurns(req: { turn: string; around?: number }) {
    return this.#core.openTurns(req);
  }

  /** A turn's path for a fork, with the session's limits: its defaults and its own (#181). */
  async exportPath(atTurn: string) {
    const history = await this.#core.exportPath(atTurn);
    const config = this.#core.config();
    const limits = config ? (this.#limits.scopes(config)[0]?.limits ?? []) : [];
    const { limits: _l, ...rest } = history;
    return { ...rest, ...(limits.length ? { limits } : {}) };
  }

  /** A fork's copied history: nothing is charged for it (statewalker/statewalker-root#190). */
  importHistory(history: SessionHistory) {
    return this.#core.importHistory(history);
  }

  /** Waits for a turn to end (test-only admin route). */
  waitTurn(turnId: string) {
    return this.#core.waitTurn(turnId);
  }

  cancel(turnId: string) {
    return this.#core.cancel(turnId);
  }

  items(query?: ItemsQuery) {
    return this.#core.items(query);
  }

  item(itemId: string) {
    return this.#core.item(itemId);
  }

  events(query?: EventsQuery) {
    return this.#core.events(query);
  }

  status() {
    return this.#core.status();
  }

  usage() {
    return this.#core.usage();
  }

  /**
   * The session's own limits, which its user set (statewalker/statewalker-root#181): a list
   * replaces them (the session level counts only its own meters: EINVAL for another).
   */
  ownLimits(limits?: Limit[]) {
    const config = this.#core.config();
    if (!config) throw codedError("ENOENT", "no such agent session");
    if (limits !== undefined) {
      const bad = limits.find((l) => !isSessionMeter(l.meter));
      if (bad) throw codedError("EINVAL", `the session level does not count ${bad.meter}`);
      this.#limits.setOwn(
        limits.map((l) => ({ ...l, level: "session" as const, target: config.id })),
      );
    }
    return this.#limits.own(config);
  }

  /** The session level's limits now (statewalker/statewalker-root#181). */
  limits() {
    const config = this.#core.config();
    if (!config) throw codedError("ENOENT", "no such agent session");
    return this.#limits.ledger.states(this.#limits.scopes(config));
  }

  async archive() {
    await this.#core.archive();
    // A remote session's task stops, and its pending write-back is dropped (#144).
    const config = this.#core.config();
    if (config?.run?.remote) await this.#remote.stop(this.#remotePort(config));
  }

  async purge() {
    this.#closeEngines();
    await this.#core.purge();
    this.#remote.purge();
    this.ctx.storage.sql.exec("DROP TABLE IF EXISTS memory_primes");
    // Flue's tables go too, whether or not this instance built its Flue session.
    purgeFlue(this.ctx.storage.sql);
  }

  /**
   * The rows of Flue's tables in this DO, by table (test-only admin route). With `forget`, the DO
   * first drops its in-memory Flue session, as a fresh instance has none.
   */
  flueStorage(forget: boolean): Record<string, number> {
    if (forget) this.#flue = undefined;
    const sql = this.ctx.storage.sql;
    const tables = sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'flue\\_%' ESCAPE '\\'",
      )
      .toArray();
    return Object.fromEntries(
      tables.map(({ name }) => [
        name,
        Number(sql.exec<{ n: number }>(`SELECT count(*) AS n FROM "${name}"`).one().n),
      ]),
    );
  }

  /**
   * The DO's alarm, shared: approvals that expired continue their turns
   * (statewalker/statewalker-root#214), then Flue's heartbeat over the session's unsettled
   * submissions; the next expiry is armed again after.
   */
  async alarm() {
    const config = this.#core.config();
    if (!config) return;
    const next = await this.#core.expire();
    // A remote session's polls run on the alarm (#144).
    for (const wake of [...this.#ticks]) wake();
    if (config.run?.remote) {
      if (next !== undefined) await this.#arm(next);
      return;
    }
    try {
      await this.#flueOf(config.id).alarm();
    } finally {
      if (next !== undefined) await this.#arm(next);
    }
  }

  /** Sets the DO's alarm to `at`, unless one is set sooner (Flue's heartbeat shares it). */
  async #arm(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  /**
   * Told by a sub-agent's DO: one of its approvals was answered (or expired); a turn here waiting
   * on it through agent.start continues (statewalker/statewalker-ai#88).
   */
  subAgentAnswered(approval: string, decision: AnswerDecision) {
    return this.#core.subAgentAnswered(approval, decision);
  }

  /** Asked by a parent's DO: how this session answered an approval, if it did. */
  answerDecision(approval: string) {
    return this.#core.answerDecision(approval);
  }

  /** Told by a parent's DO: the turn that continued this session with an approval's answer. */
  answerTurn(approval: string) {
    return this.#core.answerTurn(approval);
  }

  /** Told by a sub-agent's DO: the approvals its turn waits on, for this root's events stream. */
  subAgentApprovals(session: string, requests: ApprovalRequest[]) {
    return this.#core.subAgentApprovals(session, requests);
  }

  /**
   * Told by the Workspace DO's gate: one decision of auto mode (statewalker/statewalker-root#137),
   * kept as an item; a block of the risk classifier is also recorded with the user's User DO, for
   * /v1/me and a retry.
   */
  async gateDecision(decision: GateDecisionInput): Promise<void> {
    await this.#core.gateDecision(decision);
    const config = this.#core.config();
    if (config && decision.request && decision.verdict === "deny" && decision.step === "classifier")
      await userOf(this.env, config.user).recordBlocked(config.id, decision.request);
  }

  /** Told by the Workspace DO's gate: what auto mode's risk classifier may see of the session. */
  classifierItems() {
    return this.#core.classifierItems();
  }

  /** The answer to a rewind's revert of files (#191): an allow reverts them now. */
  answerRevert(approval: string, answer: ApprovalAnswer) {
    return this.#core.answerRevert(approval, answer);
  }

  async answer(approval: string, answer: ApprovalAnswer) {
    const config = this.#core.config();
    if (config?.run?.remote) {
      // A remote harness's question is answered at its server now, and a secret's value goes
      // nowhere else: the session keeps the decision only (#144).
      const { items } = await this.#core.items({
        types: ["approval", "question"],
        order: "desc",
        limit: 1000,
      });
      const item = items.find((i) => i.approval === approval && i.stored && i.request);
      if (item?.stored && item.request) {
        try {
          await this.#remote.answer(
            this.#remotePort(config),
            approval,
            item.stored,
            item.request,
            answer,
          );
        } catch (e) {
          // The User DO has the answer already: the turn it continues fails with the refusal.
          console.warn(`answer to ${approval}: ${String((e as Error)?.message ?? e)}`);
        }
        if (item.request.input?.kind === "secret") {
          const { message: _secret, ...kept } = answer;
          return this.#core.answer(approval, kept);
        }
      }
    }
    return this.#core.answer(approval, answer);
  }

  /**
   * What a remote session's core reaches (#144): its UHP server through the Workspace DO (with the
   * session's capability, held to the session's own limits on outbound requests), its own gated
   * file view, the write-back as one change set, and the DO's alarm.
   */
  #remotePort(
    config: AgentSessionConfig,
    turn?: string,
    emit?: (item: ItemInput) => void,
  ): RemotePort {
    const workspace = workspaceOf(this.env, config.workspace);
    return {
      call: async (call: UhpCall) => {
        const scopes = this.#limits.scopes(config);
        // A cancel is never refused by a limit: it is counted after (#144).
        if (call.op !== "cancel")
          try {
            this.#limits.ledger.check(scopes, { outbound_requests: 1 });
          } catch (e) {
            throw refusal(e);
          }
        const answer = await workspace.uhp(config.capability, {
          ...call,
          ...(turn ? { turn } : {}),
        });
        for (const warning of this.#limits.ledger.add(
          scopes,
          { outbound_requests: 1 },
          this.#limits.meta(config, turn),
        ))
          emit?.({ kind: "limit_warning", warning: warningView(warning) });
        return answer;
      },
      files: filesOverRpc(
        (method, args) => workspace.files(config.capability, method, args, turn),
        { blockSize: blockSizeOf(this.env) },
      ),
      applyChangeSet: (files) =>
        workspace.applyChangeSet(config.capability, { files, ...(turn ? { turn } : {}) }),
      tick: (ms, signal) =>
        new Promise<void>((resolve, reject) => {
          signal?.throwIfAborted();
          const done = () => {
            clearTimeout(timer);
            this.#ticks.delete(done);
            signal?.removeEventListener("abort", aborted);
            resolve();
          };
          const aborted = () => {
            clearTimeout(timer);
            this.#ticks.delete(done);
            reject(signal?.reason ?? new Error("EINTR: the turn was cancelled"));
          };
          // The alarm wakes the poll; a timer stands in if another alarm took its place.
          const timer = setTimeout(done, ms * 4 + 1000);
          this.#ticks.add(done);
          signal?.addEventListener("abort", aborted, { once: true });
          void this.#arm(Date.now() + ms);
        }),
    };
  }

  /**
   * Test-only (the Worker admits it only with the ADMIN_KEY), until tool scripts run
   * (statewalker/statewalker-root#130): one database call as a plugin tool of this session makes
   * it, with the capability the workspace narrows for that tool.
   */
  async toolDatabase(call: {
    plugin: string;
    tool: string;
    database: string;
    op: "query" | "exec";
    sql: string;
    params?: unknown[];
  }) {
    const config = this.#core.config();
    if (!config) throw new Error("ENOENT: no such agent session");
    const workspace = workspaceOf(this.env, config.workspace);
    const capability = await workspace.forTool(config.capability, {
      plugin: String(call.plugin),
      tool: String(call.tool),
    });
    const op = call.op === "exec" ? "exec" : "query";
    const rows = await runDatabaseAction(
      databaseHost(this.env, config, capability),
      call.database,
      {
        op,
        sql: String(call.sql),
        ...(Array.isArray(call.params) ? { params: call.params } : {}),
      },
    );
    return op === "query" ? { rows } : {};
  }
}

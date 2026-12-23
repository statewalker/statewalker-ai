// Agent sessions on Flue 3 (statewalker/statewalker-root#128): the agent session's own Durable
// Object is the base of Flue's agent class, itself on the Agents SDK's `Agent` and `PiHarness`, so one
// object holds the session and its loop. `hostFlue` does what `@flue/vite`'s generated Worker entry
// does, for one generic agent and without Vite; the class factory it calls is internal to Flue
// (`@flue/runtime/cloudflare/internal`), so Flue's version is pinned exactly.
//
// The harness keeps the turns: `AgentSessionCore` queues them and each turn is delivered as one Flue
// message (its request id is the turn's id). Flue renders the agent (instructions, the gated file
// view as its sandbox), reads the project's AGENTS.md or CLAUDE.md and skills through that view, and
// Pi Durable drives the loop. The harness's own part is one Pi extension: the turn's tools, its gate,
// and the items it reports. What the model sees is the harness's: every model call goes to the model
// gateway, with the harness's shaped context (its summaries and items) under Flue's system prompt and
// tools, so Flue's own history never reaches a model; Flue neither compacts nor retries.
//
// Pi would resume a loop its object lost in the middle of a turn. The harness continues that turn
// itself, from its own items and as a new submission: what the lost loop left is ended first, so no
// model answer the harness stored is asked for again and no tool call runs twice.
//
// A session's own methods run outside Flue's ambient context: nothing here reads
// `getDurableObjectIdentity()`; the session's id comes with the agent's props.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createAssistantMessageEventStream, normalizeContext } from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai/models";
import {
  defineExtension,
  GenerationTask,
  type Harness,
  hook,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
  ToolTask,
} from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import {
  defineSkill,
  bash as flueBash,
  setProvider,
  useAgentFinish,
  useExtension,
  useModel,
  useSandbox,
  useSkill,
} from "@flue/runtime";
import { createFlueAgentClass } from "@flue/runtime/cloudflare/internal";
import { parseSkillMarkdown } from "@flue/runtime/internal";
import {
  errorMessage,
  type ModelCall,
  type ModelMessage,
  type ModelResponse,
  type ModelUsage,
  type Telemetry,
  turnTrace,
} from "@statewalker/ai-environment";
import type {
  Complete,
  ContextEntry,
  Item,
  ItemInput,
  Steer,
  TurnOutcome,
} from "@statewalker/ai-sessions";
import { type FilesApi, readFile } from "@statewalker/webrun-files";
import { Agent } from "agents";
import { PiHarness } from "agents/harness/pi";
import { Bash, defineCommand } from "just-bash/browser";
import { type ContextMessage, contextMessages } from "./context.js";
import { FilesFs, onceOver } from "./files-fs.js";
import { globTool, grepTool } from "./search-tools.js";

/**
 * The model gateway as a turn reaches it: the only way the loop reaches a model. It picks the model
 * within the user's rights, holds the provider's key, falls back and meters (ai-environment).
 */
export interface ModelPort {
  request(call: ModelCall): Promise<ModelResponse>;
}

/**
 * A tool the host runs on the agent's behalf (a REST or MCP call through the gateway): the agent
 * loop sees only its name, description, schema and output, never the secrets it used.
 */
export interface HostTool {
  /** `<plugin>__<tool>`. */
  name: string;
  description: string;
  /** A closed JSON Schema object for the tool's input. */
  parameters: Record<string, unknown>;
  /**
   * Read tools may run in parallel with others of a batch; any other tool makes its batch run one
   * call at a time (pi-agent-core's `executionMode`; default sequential).
   */
  executionMode?: "parallel" | "sequential";
  execute(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ output: string; isError?: boolean; secrets?: string[] }>;
}

/** One command of the `bash` tool run on an executor, as the host answers it. */
export interface CodeRun {
  command: string;
  args: string[];
  /** The shell's working directory. */
  cwd: string;
  stdin?: string;
  /** The shell's exported variables. */
  env?: Record<string, string>;
}

/** The host's executors, as the `bash` tool reaches them. */
export interface CodePort {
  /** The commands routed to the host. */
  commands: readonly string[];
  /** Runs one; a refusal (ENOSYS, EACCES, a limit) throws, and the shell reports it. */
  run(run: CodeRun): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  /**
   * The egress gateway (statewalker/statewalker-root#208), behind the shell's `curl` and `wget`:
   * absent, the shell has no network commands at all.
   */
  fetch?(request: ShellFetchRequest): Promise<ShellFetchResponse>;
}

/** A request of the shell's `curl` or `wget`. */
export interface ShellFetchRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: Uint8Array;
  /** "manual": a redirect is the answer (curl without -L); otherwise the gateway follows it. */
  redirect?: "follow" | "manual";
}

export interface ShellFetchResponse {
  status: number;
  url: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

/**
 * The shell's network: just-bash's own `curl` and `wget` over the running turn's egress gateway.
 * A refusal is the command's error.
 */
function shellFetch(session: string) {
  return async (
    url: string,
    options?: {
      method?: string;
      headers?: Headers | Record<string, string>;
      body?: string | Uint8Array;
      followRedirects?: boolean;
    },
  ) => {
    const fetch = LIVE.get(session)?.turn.exec?.fetch;
    if (!fetch) throw new Error("EACCES: this session has no network");
    const headers: Record<string, string> = {};
    const given = options?.headers;
    if (given instanceof Headers)
      given.forEach((v, k) => {
        headers[k] = v;
      });
    else if (given)
      for (const [k, v] of Object.entries(given)) headers[k.toLowerCase()] = String(v);
    const body =
      options?.body === undefined
        ? undefined
        : typeof options.body === "string"
          ? new TextEncoder().encode(options.body)
          : options.body;
    const r = await fetch({
      url,
      ...(options?.method ? { method: options.method } : {}),
      headers,
      ...(body ? { body } : {}),
      redirect: options?.followRedirects ? "follow" : "manual",
    });
    return {
      status: r.status,
      statusText: "",
      headers: r.headers,
      body: new Uint8Array(r.body),
      url: r.url,
    };
  };
}

export interface FlueTurn {
  /** The agent session's id: the Flue instance's id and its sandbox's. */
  id: string;
  /** The turn's id: the Flue submission's id. */
  turn?: string;
  /** The agent's name (`<plugin>/<agent>`). */
  agent: string;
  /** The agent's always-on instructions, from its definition. */
  instructions?: string;
  /** The session's project; its folder is the working directory. */
  project: string;
  /** The gated file view the session holds. */
  files: FilesApi;
  /** The model gateway. */
  models: ModelPort;
  /** The session's pinned model (an id), for the loop's bookkeeping; the gateway decides. */
  model?: string;
  /** The model the turn's message asked for (an id or an alias), within the user's rights. */
  requested?: string;
  /** The user's message (for a continuation, Flue's submission text only: never the model's). */
  content: string;
  /**
   * The turn continues after the user answered its approvals (statewalker/statewalker-root#214):
   * the model is shown the context alone, which ends with the answered actions' results.
   */
  continues?: boolean;
  /** How many restarts the turn continued after: each run of it is a submission of its own. */
  restarts?: number;
  /**
   * The model context before the user's message, as the harness shaped it (summaries and the
   * items they leave). The harness compacts: Flue's own compaction is off.
   */
  context?: ContextEntry[];
  /**
   * Whether a file call of this turn waits on the user's approval: the turn then ends at the
   * pending call, Flue's approval-gate pattern (a tool result with `terminate`).
   */
  waiting?: () => boolean;
  /** Tools the host runs (beside Flue's own over the sandbox). */
  tools?: HostTool[];
  /**
   * Code the `bash` tool runs on an executor (statewalker/statewalker-root#142): `node`, `python`
   * and the deployment's WASIX programs are commands of the shell, each run by the host (decided
   * as the `code.run` action, on the executor the deployment picked, or ENOSYS).
   */
  exec?: CodePort;
  /**
   * Asked before every tool call (statewalker/statewalker-root#179): a refusal's text when a limit
   * on tool calls refuses it (the call is not run, the agent carries on with the refusal as its
   * result), nothing to run it. It gets the call's arguments, for an embedding host's rules on
   * tool calls (statewalker/statewalker-root#937).
   */
  admitTool?(name: string, args: Record<string, unknown>): Promise<string | undefined>;
  /**
   * Telemetry (statewalker/statewalker-root#182): every tool call is a span of the turn's trace
   * (memory-tool calls `memory.call`, others `tool.call`), carrying the tool's name, its
   * outcome and the error code of a failure, never its input or output.
   */
  telemetry?: Telemetry;
  /** Further attributes of a tool's spans (its kind, its permission), from the host. */
  toolAttributes?(name: string): Record<string, string | undefined>;
  /**
   * The names of the tools the model may be offered, Flue's and the host's (none: all of them). A
   * sub-agent's are within its parent's (statewalker/statewalker-root#126).
   */
  allowTools?: readonly string[];
  /**
   * The plugins pinned for the session, broadest level first: a skill name two plugins share in
   * the `.agents/` view goes to the first.
   */
  plugins?: readonly string[];
  /** Aborts the turn: it stops at once, keeping what it reported so far. */
  signal?: AbortSignal;
  /**
   * Steering: each message joins the turn at its next model call; the turn reports it as a user
   * message item with its `steer` id.
   */
  onSteer?(listener: (steer: Steer) => void): void;
}

/** The file and shell tools by name, over the session's sandbox (the gated file view). */
const TOOLS: ReadonlyMap<string, ToolRegistration> = new Map(
  [...(CodingTools.tools as readonly ToolRegistration[]), grepTool, globTool].map((t) => [
    t.name,
    t,
  ]),
);
export const TRACER_TOOLS = ["read", "write", "edit", "bash", "grep", "glob"] as const;

/** The one Flue agent every agent session is an instance of; definitions come per session. */
const AGENT = "harness";
/** The provider id Flue resolves the session's model through: the model gateway. */
const PROVIDER = "harness-gateway";
/** Flue reads this off a provider that serves ids beyond its list: here every session's id. */
const DYNAMIC_MODELS = Symbol.for("flue.dynamicModelTemplate");
/** How long a cancelled turn waits for Flue to settle its submission before it ends anyway. */
const ABORT_GRACE_MS = 2_000;
/**
 * Framework tools Flue adds that the harness never offers: `task` is Flue's own delegation, which
 * cannot be narrowed; the harness delegates with its `agent_start` tool.
 */
const WITHHELD_TOOLS = new Set(["task"]);

type Part = { type?: string; text?: string; id?: string; name?: string; arguments?: unknown };
type Message = {
  role: string;
  content?: string | Part[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  stopReason?: string;
  errorMessage?: string;
};
type SystemMessage = {
  role: "system";
  content: string | Part[];
  sections?: Record<string, string | null>;
  toolsAdded?: { name: string }[];
  toolsRemoved?: ({ name: string } | string)[];
  timestamp: number;
};

const textOf = (content: Message["content"]) =>
  typeof content === "string"
    ? content
    : (content ?? [])
        .filter((p) => p.type === "text")
        .map((p) => p.text ?? "")
        .join("");

/** A context as plain JSON: tools lose their functions, so it can travel to the gateway. */
const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? { messages: [] }));

/** What each model call of a turn left for the answer's items: its metered usage, or nothing. */
type Answer = { usage?: ModelUsage; skip?: true };

/** An answer of the turn as the model gave it, and the prompt it was given to. */
interface Reply {
  message: ModelMessage;
  /** The system prompt and tools of its request (`promptOf`). */
  prompt: string;
}

/** A turn running on Flue: what its render, its model calls and its events reach. */
interface LiveTurn {
  turn: FlueTurn;
  /** The items the turn reported, in order: the in-turn part of its model context. */
  items: ItemInput[];
  /** Steered messages not yet handed to the model. */
  steers: Steer[];
  /** The view's skills registered with Flue for this turn. */
  skills: unknown[];
  /** One entry per model call, taken by its answer's message (in order). */
  answers: Answer[];
  /**
   * The turn's answers that called tools, whole, by their call ids: the items leave out what the
   * model thought, and a provider wants its own thinking back with the results.
   */
  replies: Map<string, Reply>;
  /** The tool calls of the model's last answer, in its order, whose results are not reported yet. */
  calls: string[];
  /** Results of those calls that ended before an earlier one did, by tool call id. */
  results: Map<string, Message>;
  /** The names of the secrets each host tool call used, by tool call id (never the values). */
  secrets: Map<string, string[]>;
  outcome: TurnOutcome;
  requests: number;
  /** Why the turn failed, as the harness reports it. */
  failure?: string;
  /** Set once the turn ended for the harness: later events of its submission are ignored. */
  closed: boolean;
  emit(item: ItemInput): void;
}

/** Live turns by agent session (the Flue instance id). */
const LIVE = new Map<string, LiveTurn>();

/**
 * The items of one message of Flue's loop; `secrets` by tool call id. An answer's metered usage
 * goes on its first item.
 */
function* itemsOf(
  m: Message,
  secrets: ReadonlyMap<string, string[]>,
  usage?: ModelUsage,
): Generator<ItemInput> {
  if (m.role === "assistant") {
    const text = textOf(m.content);
    let first = true;
    const metered = (item: ItemInput): ItemInput => {
      if (!first || !usage) return item;
      first = false;
      return { ...item, usage };
    };
    if (m.stopReason === "aborted") {
      // Cut short: what the model had said so far, marked incomplete.
      if (text) yield metered({ kind: "message", role: "assistant", text, incomplete: true });
      return;
    }
    if (m.stopReason === "error") return;
    if (text) yield metered({ kind: "message", role: "assistant", text });
    for (const p of Array.isArray(m.content) ? m.content : [])
      if (p.type === "toolCall")
        yield metered({ kind: "tool_call", callId: p.id, name: p.name, args: p.arguments });
  } else if (m.role === "toolResult") {
    yield {
      kind: "tool_result",
      callId: m.toolCallId,
      name: m.toolName,
      output: textOf(m.content),
      isError: !!m.isError,
      ...(secrets.get(String(m.toolCallId))?.length
        ? { secrets: secrets.get(String(m.toolCallId)) }
        : {}),
    };
  }
}

/** An answer of the turn's loop, reported as items before its tool calls run. */
function answered(live: LiveTurn, m: Message) {
  const answer = live.answers.shift();
  if (answer?.skip) return;
  live.calls = (Array.isArray(m.content) ? m.content : [])
    .filter((p) => p.type === "toolCall")
    .map((p) => String(p.id));
  live.results.clear();
  for (const item of itemsOf(m, live.secrets, answer?.usage)) live.emit(item);
}

/** A tool call's result, reported in the order the model made the calls. */
function resulted(live: LiveTurn, m: Message) {
  live.results.set(String(m.toolCallId), m);
  for (let id = live.calls[0]; id !== undefined; id = live.calls[0]) {
    const next = live.results.get(id);
    if (!next) return;
    live.calls.shift();
    live.results.delete(id);
    for (const item of itemsOf(next, live.secrets)) live.emit(item);
  }
}

/** A result's text as the model reads it: its output, then what the Harness said of it. */
const resultText = (result: ToolExecutionResult) =>
  [
    textOf(result.output as Message["content"]),
    ...(result.diagnostics ?? []).map((d) => String((d as { message?: string }).message ?? "")),
  ]
    .filter(Boolean)
    .join("\n");

/**
 * Flue's system messages folded into one: the agent's composed prompt (instructions, AGENTS.md,
 * the skills catalog, the working directory) and the tools it holds now, minus those the harness
 * withholds.
 */
function systemOf(messages: Message[], live: LiveTurn): SystemMessage[] {
  const systems = messages.filter((m) => m.role === "system") as unknown as SystemMessage[];
  const [lead, ...rest] = systems;
  if (!lead) return [];
  let content = textOf(lead.content as Message["content"]);
  const sections: Record<string, string> = {};
  const tools = new Map<string, { name: string }>();
  for (const m of systems) {
    if (m !== lead) {
      const more = textOf(m.content as Message["content"]);
      if (more) content = content ? `${content}\n\n${more}` : more;
    }
    for (const [name, value] of Object.entries(m.sections ?? {}))
      if (value === null) delete sections[name];
      else sections[name] = value;
    for (const t of m.toolsRemoved ?? []) tools.delete(typeof t === "string" ? t : t.name);
    for (const t of m.toolsAdded ?? []) tools.set(t.name, t);
  }
  void rest;
  const offered = [...tools.values()].filter((t) => isOffered(live, t.name));
  return [
    {
      role: "system",
      content,
      ...(Object.keys(sections).length ? { sections } : {}),
      ...(offered.length ? { toolsAdded: offered } : {}),
      timestamp: lead.timestamp,
    },
  ];
}

/** The tool calls of a message, as the key of `LiveTurn.replies`. */
const callsOf = (content: unknown) =>
  (Array.isArray(content) ? (content as Part[]) : [])
    .filter((p) => p.type === "toolCall")
    .map((p) => String(p.id))
    .join("\n");

/** What of the system messages a provider's thinking is bound to. */
const promptOf = (systems: SystemMessage[]) =>
  JSON.stringify(systems.map(({ timestamp: _, ...rest }) => rest));

/**
 * The turn's earlier answers with their thinking (statewalker/statewalker-ai#147). Claude is asked
 * to continue from the thinking it signed before its tool calls, so an answer of its API goes back
 * as it came, labelled with the model that gave it: pi drops the thinking for any other model (a
 * fallback). It is signed for its prompt too: once the prompt or the tools changed, the answer
 * goes back without it. Other APIs keep theirs on the provider's side or do not take it back.
 */
function withThinking(messages: ContextMessage[], live: LiveTurn, prompt: string) {
  return messages.map((m) => {
    const reply = m.role === "assistant" ? live.replies.get(callsOf(m.content)) : undefined;
    return reply?.prompt === prompt ? { ...reply.message } : m;
  });
}

/**
 * A complete answer as the stream of events a provider sends: Flue records the answer from them,
 * block by block, so each text, thinking and tool call block has its start, delta and end.
 */
function* replay(message: ModelMessage): Generator<Record<string, unknown>> {
  const blocks = (message.content ?? []) as (Part & { thinking?: string })[];
  const partial = { ...message, content: [] as unknown[] };
  yield { type: "start", partial };
  for (const [contentIndex, block] of blocks.entries()) {
    if (block.type === "text") {
      partial.content.push({ ...block, text: "" });
      yield { type: "text_start", contentIndex, partial };
      partial.content[contentIndex] = block;
      yield { type: "text_delta", contentIndex, delta: block.text ?? "", partial };
      yield { type: "text_end", contentIndex, content: block.text ?? "", partial };
    } else if (block.type === "thinking") {
      partial.content.push({ ...block, thinking: "" });
      yield { type: "thinking_start", contentIndex, partial };
      partial.content[contentIndex] = block;
      yield { type: "thinking_delta", contentIndex, delta: block.thinking ?? "", partial };
      yield { type: "thinking_end", contentIndex, content: block.thinking ?? "", partial };
    } else if (block.type === "toolCall") {
      partial.content.push(block);
      yield { type: "toolcall_start", contentIndex, partial };
      yield {
        type: "toolcall_delta",
        contentIndex,
        delta: JSON.stringify(block.arguments ?? {}),
        partial,
      };
      yield { type: "toolcall_end", contentIndex, toolCall: block, partial };
    } else partial.content.push(block);
  }
  if (message.stopReason === "error" || message.stopReason === "aborted")
    yield { type: "error", reason: message.stopReason, error: message };
  else yield { type: "done", reason: message.stopReason, message };
}

/**
 * One model call of a turn's loop: one gateway request with the harness's context. Steered
 * messages join here (the loop's next step); a turn waiting on an approval asks no model.
 */
function gatewayStream(model: { id: string }, context: { messages: Message[] }, options?: unknown) {
  const stream = createAssistantMessageEventStream();
  const finish = (message: ModelMessage) => {
    for (const event of replay(message)) stream.push(event as never);
  };
  const live = LIVE.get(model.id);
  if (!live || live.closed) {
    queueMicrotask(() => finish(errorMessage(undefined, "no turn of this session is running")));
    return stream;
  }
  const { turn } = live;
  for (const steer of live.steers.splice(0))
    live.emit({ kind: "message", role: "user", text: steer.text, steer: steer.id });
  if (turn.waiting?.()) {
    // A call waits on the user's approval: the model is not asked again until the user answers.
    live.answers.push({ skip: true });
    queueMicrotask(() =>
      finish({ ...errorMessage(undefined, ""), stopReason: "stop", errorMessage: undefined }),
    );
    return stream;
  }
  const entries: ContextEntry[] = [
    ...(turn.context ?? []),
    ...[
      ...(turn.continues
        ? []
        : [{ kind: "message", role: "user", text: turn.content } as ItemInput]),
      ...live.items,
    ].map((item) => ({ type: "item", item: item as unknown as Item }) as ContextEntry),
  ];
  const systems = systemOf(context.messages, live);
  const prompt = promptOf(systems);
  const messages = [
    ...systems,
    ...withThinking(
      // Earlier answers are replayed as the gateway's: it may have served several models.
      contextMessages(entries, {
        api: "openai-completions",
        provider: "gateway",
        id: turn.model ?? "gateway",
      }),
      live,
      prompt,
    ),
  ];
  const maxTokens = (options as { maxTokens?: number } | undefined)?.maxTokens;
  const aborted = new Promise<ModelMessage>((resolve) => {
    const stop = () =>
      resolve({ ...errorMessage(undefined, "the turn was cut short"), stopReason: "aborted" });
    if (turn.signal?.aborted) stop();
    else turn.signal?.addEventListener("abort", stop, { once: true });
  });
  // A failure is the harness's to report; Flue sees a plain refusal it neither retries nor
  // compacts over (the gateway already fell back).
  const failed = (text: string, rateLimited = false): ModelMessage => {
    // Every model left was rate limited (#180): the turn ends incomplete, `rate_limited`.
    live.failure ??= rateLimited
      ? `ERATELIMITED: every model left is rate limited: ${text}`
      : `EIO: the model failed: ${text}`;
    return errorMessage(undefined, "the model gateway refused the request");
  };
  const asked = turn.models
    .request({
      context: plain({ messages }),
      ...(turn.requested ? { model: turn.requested } : {}),
      ...(maxTokens ? { maxTokens } : {}),
    })
    .then(
      (response): [ModelMessage, Answer] => {
        if (live.requests++ === 0) {
          live.outcome.model = response.model;
          if (response.substitution) live.outcome.substitution = response.substitution;
        }
        for (const [i, attempt] of response.attempts.entries()) {
          const next = response.attempts[i + 1];
          if (next)
            live.emit({
              kind: "model_fallback",
              from: attempt.usage.model,
              to: next.usage.model,
              reason: attempt.usage.outcome,
              usage: attempt.usage,
            });
        }
        const message = response.message;
        const last = response.attempts.at(-1);
        if (message.stopReason === "error")
          return [
            failed(message.errorMessage ?? "error", last?.usage.outcome === "rate_limited"),
            {},
          ];
        const calls = callsOf(message.content);
        if (calls && message.api === "anthropic-messages")
          live.replies.set(calls, { message, prompt });
        return [message, last ? { usage: last.usage } : {}];
      },
      (e: unknown): [ModelMessage, Answer] => [failed(String((e as Error)?.message ?? e)), {}],
    );
  void Promise.race([asked, aborted.then((m): [ModelMessage, Answer] => [m, {}])]).then(
    ([message, answer]) => {
      live.answers.push(answer);
      finish(message);
    },
  );
  return stream;
}

setProvider(
  Object.assign(
    createProvider({
      id: PROVIDER,
      auth: { apiKey: { name: "model gateway", resolve: async () => ({ auth: {} }) } },
      models: [],
      api: { stream: gatewayStream as never, streamSimple: gatewayStream as never },
    } as never),
    // A session's model is `harness-gateway/<session id>`: its size is unknown here (the gateway
    // picks the model), and Flue takes no part in compaction: the harness compacts.
    { [DYNAMIC_MODELS]: { api: PROVIDER, baseUrl: "gateway:" } },
  ) as never,
);

/** A FilesApi that is always the running turn's file view of the session. */
function liveFiles(session: string): FilesApi {
  return new Proxy({} as FilesApi, {
    get(_target, key) {
      const files = LIVE.get(session)?.turn.files as unknown as Record<PropertyKey, unknown>;
      if (!files) throw new Error("EIO: no turn of this session is running");
      const value = files[key];
      return typeof value === "function" ? value.bind(files) : value;
    },
  });
}

/** A tool's own error result, thrown so its span fails too. */
class ToolFailed extends Error {
  constructor(readonly result: ToolExecutionResult) {
    super(resultText(result));
  }
}

const failure = (e: unknown): ToolExecutionResult =>
  e instanceof ToolFailed
    ? e.result
    : { output: [{ type: "text", text: String((e as Error)?.message ?? e) }], isError: true };

/**
 * One tool of a turn as the loop runs it. Every call is admitted first by the limits on tool calls
 * (#179): a refused call is not run, and its refusal is the call's error result (a limit that asks
 * also leaves the turn waiting on the user's approval). While the turn waits on an approval every
 * result ends the round, and with it the turn. Each call is a span of the turn's trace, with ids
 * and outcomes only (#182).
 */
function turnTool(tool: ToolRegistration, live: LiveTurn): ToolRegistration {
  const { turn } = live;
  const execute = async (args: never, api: ToolExecutionApi, context: Context) => {
    const refused = await turn.admitTool?.(tool.name, (args ?? {}) as Record<string, unknown>);
    if (refused !== undefined) throw new Error(refused);
    const result = (await tool.execute(args, api, context)) as ToolExecutionResult;
    if (result.isError) throw new ToolFailed(result);
    return result;
  };
  const telemetry = turn.telemetry;
  const id = turn.turn;
  const traced: typeof execute =
    telemetry && id
      ? (args, api, context) =>
          telemetry.span(
            tool.name === MEMORY_TOOL_NAME ? "memory.call" : "tool.call",
            {
              "session.id": turn.id,
              "turn.id": id,
              "tool.name": tool.name,
              ...turn.toolAttributes?.(tool.name),
            },
            () => execute(args, api, context),
            { parent: turnTrace(id) },
          )
      : execute;
  return {
    ...tool,
    // The harness continues a turn a restart cut short itself: Pi never runs a call again.
    replay: "unsafe",
    async execute(args: never, api: ToolExecutionApi, context: Context) {
      if (live.closed) return failure("EIO: no turn of this session is running");
      const result = await traced(args, api, context).catch(failure);
      return turn.waiting?.()
        ? { ...result, control: { ...result.control, terminate: true } }
        : result;
    },
  } as ToolRegistration;
}

/** The name of the harness's memory tool: its calls are `memory.call` spans. */
const MEMORY_TOOL_NAME = "memory";

/** The session's tool set for this turn: the file tools and the host's, as offered. */
function toolsFor(live: LiveTurn): ToolRegistration[] {
  const { turn } = live;
  const hostTools = (turn.tools ?? []).map(
    (tool) =>
      ({
        name: tool.name,
        label: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        executionMode: tool.executionMode ?? "sequential",
        async execute(args: unknown, api: ToolExecutionApi, context: Context) {
          const result = await tool.execute(
            (args ?? {}) as Record<string, unknown>,
            context.abortSignal,
          );
          if (result.secrets?.length) live.secrets.set(api.callId, result.secrets);
          return {
            output: [{ type: "text", text: result.output }],
            ...(result.isError ? { isError: true } : {}),
          };
        },
      }) as unknown as ToolRegistration,
  );
  return [...TRACER_TOOLS.map((name) => TOOLS.get(name) as ToolRegistration), ...hostTools]
    .filter((tool) => isOffered(live, tool.name))
    .map((tool) => turnTool(tool, live));
}

/** Whether the model may be offered a tool: the harness's own set decides, Flue's additions too. */
const isOffered = ({ turn, skills }: LiveTurn, name: string) => {
  if (WITHHELD_TOOLS.has(name)) return false;
  // Flue 3 mounts it with any sandbox, for skills of a layout the session's view does not use.
  if (name === "activate_skill") return skills.length > 0;
  const ours = TOOLS.has(name) || (turn.tools ?? []).some((t) => t.name === name);
  return !ours || !turn.allowTools || turn.allowTools.includes(name);
};

/**
 * The harness's part of Flue's loop, as one Pi extension: the turn's tools (in place of Flue's own
 * of the same names), its gate, and the items it reports. With no running turn (an object restarted
 * in the middle of one) nothing runs: the harness continues that turn itself.
 */
const harnessExtension = (session: string) => {
  const running = () => {
    const live = LIVE.get(session);
    return live && !live.closed ? live : undefined;
  };
  const live = running();
  return defineExtension({
    name: "statewalker:harness",
    tools: live ? toolsFor(live) : [],
    hooks: [
      hook(GenerationTask, {
        afterResponse(message) {
          const live = running();
          if (live) answered(live, message as unknown as Message);
        },
      }),
      hook(ToolTask, {
        beforeTool(call) {
          const live = running();
          if (!live) return { block: "EIO: no turn of this session is running" };
          if (!isOffered(live, call.name))
            return { block: `EACCES: ${call.name} is not offered to this session` };
          return undefined;
        },
        afterTool(call, result) {
          const live = running();
          if (live)
            resulted(live, {
              role: "toolResult",
              toolCallId: call.id,
              toolName: call.name,
              content: resultText(result),
              isError: !!result.isError,
            });
          return undefined;
        },
      }),
    ],
  });
};

/** Latin-1 bytes (the shell's stdin) as UTF-8 text. */
const utf8 = (latin1: string) =>
  new TextDecoder().decode(Uint8Array.from(latin1, (c) => c.charCodeAt(0) & 0xff));

/**
 * The `bash` tool's commands that run on an executor (#142): each asks the running turn's host,
 * and a refusal is the command's error (ENOSYS: 127, as a missing command; others: 126).
 */
function codeCommands(session: string, commands: readonly string[]) {
  return commands.map((name) =>
    defineCommand(name, async (args, ctx) => {
      const exec = LIVE.get(session)?.turn.exec;
      if (!exec) return { stdout: "", stderr: `${name}: ENOSYS: no executor\n`, exitCode: 127 };
      try {
        const stdin = ctx.stdin === undefined ? "" : utf8(String(ctx.stdin));
        return await exec.run({
          command: name,
          args,
          cwd: ctx.cwd,
          ...(stdin ? { stdin } : {}),
          ...(ctx.exportedEnv ? { env: { ...ctx.exportedEnv } } : {}),
        });
      } catch (e) {
        const message = String((e as Error)?.message ?? e);
        return {
          stdout: "",
          stderr: `${name}: ${message}\n`,
          exitCode: /^ENOSYS/.test(message) ? 127 : 126,
        };
      }
    }),
  );
}

/**
 * Flue's own scan of the workspace (AGENTS.md, CLAUDE.md, the skills), one script for each message:
 * it tests the same few paths over and over, and each test is a call to the gate. A script this
 * does not recognise only runs slower, in the session's shell.
 */
const WORKSPACE_SCAN = /^m='@@[0-9a-f-]{36}@@'\nput\(\) \{/;

/**
 * The generic agent: its definition is the running turn's (instructions, project, tools). Its
 * sandbox is the session's gated file view; the model is the gateway, with Flue's threshold
 * compaction off (the harness compacts).
 */
function HarnessAgent(props: { id: string }) {
  const session = props.id;
  const live = LIVE.get(session);
  const project = live?.turn.project ?? "";
  // The gateway falls back and the harness reports a failure: Flue never asks again.
  useModel(`${PROVIDER}/${session}`, { compaction: false, retry: { enabled: false } });
  const commands = live?.turn.exec?.commands ?? [];
  const network = !!live?.turn.exec?.fetch;
  useSandbox(
    () =>
      flueBash(() => {
        const cwd = `/${project}`;
        const shell = new Bash({
          fs: new FilesFs(liveFiles(session)) as never,
          cwd,
          customCommands: codeCommands(session, commands),
          // curl and wget, over the egress gateway (no network of the agent's own).
          ...(network ? { fetch: shellFetch(session) as never } : {}),
        });
        return {
          fs: shell.fs,
          getCwd: () => shell.getCwd(),
          exec: (command: string, options?: Parameters<Bash["exec"]>[1]) =>
            (WORKSPACE_SCAN.test(command)
              ? new Bash({ fs: new FilesFs(onceOver(liveFiles(session))) as never, cwd })
              : shell
            ).exec(command, options),
        } as never;
      }),
    [project, commands.join(" "), network],
  );
  useExtension(harnessExtension(session));
  // The skills of the `.agents/` view, as Flue skills (its catalog, `activate_skill`).
  for (const skill of live?.skills ?? []) useSkill(skill as never);
  // A message steered while the model answered its last step continues the turn: Flue runs one
  // more step, whose model call takes it.
  useAgentFinish(({ append }) => {
    const current = LIVE.get(session);
    if (current && !current.closed && current.steers.length)
      append({ kind: "signal", type: "harness.steer", body: "A steered message is waiting." });
  });
  if (!live) return undefined;
  return [
    `You are the ${live.turn.agent} agent, working in /${project}.`,
    live.turn.instructions?.trim(),
  ]
    .filter(Boolean)
    .join("\n\n");
}
HarnessAgent.agentName = AGENT;

/** The tables of Pi Durable, Flue 3's store, in a session's SQLite. */
const PI_TABLES =
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pi\\_%' ESCAPE '\\'";
/** Those, and the tables a session of Flue 2 left (`flue_`). */
export const FLUE_TABLES = `${PI_TABLES} UNION SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'flue\\_%' ESCAPE '\\'`;

/** The session object being built: its `PiHarness` is made inside the same constructor call. */
let building: SessionHost | undefined;
const HARNESSES = new WeakMap<object, SessionPi>();

/**
 * Flue's `PiHarness`, kept by the session object it runs on. A session with no stored loop (new,
 * remote, or purged) has nothing to resume, so neither the object's start nor a wake left from
 * before a purge opens one: only a turn does.
 */
class SessionPi extends PiHarness {
  /** Set while the session's loop is being dropped. */
  purging = false;

  constructor(options: ConstructorParameters<typeof PiHarness>[0]) {
    super(options);
    if (building) HARNESSES.set(building, this);
    building = undefined;
  }

  get #stored(): boolean {
    return !this.purging && this.lifecycle.storage.sql.exec(PI_TABLES).toArray().length > 0;
  }

  override async onStart(context: Parameters<PiHarness["onStart"]>[0]) {
    if (this.#stored) await super.onStart(context);
  }

  override async onJob(context: Parameters<PiHarness["onJob"]>[0]) {
    if (this.#stored) return super.onJob(context);
  }
}

/**
 * The base of an agent session's Durable Object: the Agents SDK's `Agent`, on which `hostFlue` puts
 * Flue's agent class. Its alarm is the SDK's: whatever the session waits for is a schedule.
 */
export abstract class SessionHost<Env extends Cloudflare.Env = Cloudflare.Env> extends Agent<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    building = this as unknown as SessionHost;
  }
}

/** The session's Durable Object class with Flue on it: one object holds the session and its loop. */
export function hostFlue<T extends new (ctx: DurableObjectState, env: never) => SessionHost<never>>(
  Base: T,
): T {
  return createFlueAgentClass({
    Agent: Base as never,
    PiHarness: SessionPi as never,
    agent: HarnessAgent as never,
    agentName: AGENT,
    className: "AgentSession",
  }) as unknown as T;
}

/**
 * One agent session's Flue session, on the session's own Durable Object. `run` submits one turn as
 * one Flue message.
 */
export class FlueSession {
  readonly #host: SessionHost;
  readonly #session: string;
  /** Skills read from the view, by folder: a session's definitions are pinned, so never stale. */
  readonly #skillCache = new Map<string, unknown>();

  constructor(options: { host: object; session: string }) {
    this.#host = options.host as SessionHost;
    this.#session = options.session;
  }

  get #pi(): SessionPi {
    const pi = HARNESSES.get(this.#host);
    if (!pi) throw new Error("[harness] the session's class is not hosted by hostFlue()");
    return pi;
  }

  /** Closes the loop's harness; its stored state is untouched, and the next turn opens it again. */
  async close(): Promise<void> {
    await this.#pi.dispose();
  }

  /**
   * The skills the session's `.agents/` view shows now (`skills/<plugin>/<name>/`), as Flue skill
   * definitions, read through the gated view. Flue's catalog is flat: on a name two plugins share,
   * the first in pinned order holds it and the other is reported; a skill Flue can't take (its
   * name not its folder's, or not an Agent Skills name) is reported and left out.
   */
  async #skills(turn: FlueTurn): Promise<unknown[]> {
    const root = `/${turn.project}/.agents/skills`;
    const names = async (path: string, kind: "file" | "directory") => {
      const out: string[] = [];
      try {
        for await (const e of turn.files.list(path)) if (e.kind === kind) out.push(e.name);
      } catch {
        // No view, or nothing visible.
      }
      return out.sort();
    };
    const order = turn.plugins ?? [];
    const rank = (p: string) => (order.includes(p) ? order.indexOf(p) : order.length);
    const plugins = (await names(root, "directory")).sort((a, b) => rank(a) - rank(b));
    const skills: unknown[] = [];
    const holder = new Map<string, string>();
    for (const plugin of plugins)
      for (const name of await names(`${root}/${plugin}`, "directory")) {
        const dir = `${root}/${plugin}/${name}`;
        const taken = holder.get(name);
        if (taken) {
          console.warn(
            `[harness] skill ${plugin}/${name} not registered: ${taken}/${name} holds the name`,
          );
          continue;
        }
        let skill = this.#skillCache.get(dir);
        if (!skill) {
          try {
            skill = await readSkill(turn.files, dir, name);
          } catch (e) {
            console.warn(
              `[harness] skill ${plugin}/${name} not registered: ${(e as Error)?.message ?? e}`,
            );
            continue;
          }
          if (!skill) continue;
          this.#skillCache.set(dir, skill);
        }
        holder.set(name, plugin);
        skills.push(skill);
      }
    return skills;
  }

  /**
   * Runs one turn as one Flue submission, reporting its items as each message of the loop ends,
   * after the user's message. Aborting the signal aborts the submission; steering joins it at its
   * next model call.
   */
  async run(turn: FlueTurn, emit: (item: ItemInput) => void): Promise<TurnOutcome> {
    const outcome: TurnOutcome = turn.model ? { model: turn.model } : {};
    if (turn.signal?.aborted) return outcome;
    const session = this.#session;
    const live: LiveTurn = {
      turn,
      items: [],
      steers: [],
      skills: [],
      answers: [],
      replies: new Map(),
      calls: [],
      results: new Map(),
      secrets: new Map(),
      outcome,
      requests: 0,
      closed: false,
      emit(item) {
        if (live.closed) return;
        live.items.push(item);
        emit(item);
      },
    };
    live.skills = await this.#skills(turn);
    turn.onSteer?.((steer) => {
      if (!live.closed) live.steers.push(steer);
    });
    let onAbort = () => {};
    const aborted = new Promise<undefined>((resolve) => {
      onAbort = () => resolve(undefined);
      turn.signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      // What an earlier turn left running (its object restarted, or it did not stop in time): the
      // harness ended that turn or continues it here, so its loop ends before this one starts.
      await this.#endLeftovers(await this.#pi.pi());
      LIVE.set(session, live);
      // Through the object's own `fetch`: Flue's context, startup and keep-alive hold as for any
      // delivery, and nothing leaves the object.
      const admitted = await this.#host.fetch(
        new Request("https://flue.instance/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            message: { kind: "user", body: turn.content },
            // Flue answers a request id it knows with that submission, which a restart ended.
            requestId: turn.turn
              ? `${turn.turn}${turn.restarts ? `.r${turn.restarts}` : ""}`
              : crypto.randomUUID(),
          }),
        }),
      );
      if (!admitted.ok)
        throw new Error(
          `EIO: Flue did not admit the turn (${admitted.status}): ${await admitted.text()}`,
        );
      const { submissionId } = (await admitted.json()) as { submissionId: number };
      const harness = await this.#pi.pi();
      const submission = await harness.submission(submissionId as never, BACKGROUND_CONTEXT);
      if (!submission) throw new Error("EIO: Flue lost the turn");
      const settled = submission.wait(BACKGROUND_CONTEXT);
      const result = await Promise.race([settled, aborted]);
      live.closed = true;
      if (!result) {
        // Cancelled or interrupted: the loop stops; the turn keeps what it reported.
        settled.catch(() => {});
        await Promise.race([
          this.#endLeftovers(harness),
          new Promise((resolve) => setTimeout(resolve, ABORT_GRACE_MS)),
        ]);
        return outcome;
      }
      if (live.failure) throw new Error(live.failure);
      if (result.status !== "done" && !turn.signal?.aborted)
        throw new Error(
          `EIO: the turn failed: ${(result as { reason?: string }).reason ?? result.status}`,
        );
      return outcome;
    } finally {
      live.closed = true;
      turn.signal?.removeEventListener("abort", onAbort);
      if (LIVE.get(session) === live) LIVE.delete(session);
    }
  }

  /** Aborts whatever the loop still runs or has queued, and waits for it to end. */
  async #endLeftovers(harness: Harness): Promise<void> {
    const { tasks, submissions } = await harness.inspect(BACKGROUND_CONTEXT);
    if (tasks.length === 0 && submissions.length === 0) return;
    const root = await harness.root(BACKGROUND_CONTEXT);
    await root.abort(BACKGROUND_CONTEXT);
  }

  /**
   * Drops Flue's state of the session from its object's SQLite (its conversation, tasks and
   * submissions, and what Flue 2 left), whether or not a turn ran in this incarnation.
   */
  async purge(sql: SqlStorage): Promise<void> {
    const pi = this.#pi;
    pi.purging = true;
    try {
      await pi.dispose();
      for (const { name } of sql.exec<{ name: string }>(FLUE_TABLES).toArray())
        sql.exec(`DROP TABLE IF EXISTS "${name}"`);
    } finally {
      pi.purging = false;
    }
  }
}

/**
 * One skill folder of the view as a Flue skill: its SKILL.md (front matter and instructions) and
 * every other file of the folder as a resource. Nothing when the folder has no SKILL.md.
 */
async function readSkill(files: FilesApi, dir: string, name: string): Promise<unknown> {
  if (!(await files.exists(`${dir}/SKILL.md`))) return undefined;
  const text = new TextDecoder().decode(await readFile(files, `${dir}/SKILL.md`));
  const parsed = parseSkillMarkdown(text, { directoryName: name, path: `${dir}/SKILL.md` });
  const resources: Record<string, string> = {};
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  for await (const e of files.list(dir, { recursive: true }))
    if (e.kind === "file" && e.path !== `${dir}/SKILL.md`)
      try {
        resources[e.path.slice(dir.length + 1)] = utf8.decode(await readFile(files, e.path));
      } catch (err) {
        // Flue's skills hold text only; the agent still reads the file itself in its view.
        if (!(err instanceof TypeError)) throw err;
      }
  return defineSkill({
    name: parsed.name,
    description: parsed.description,
    instructions: parsed.body.trim() || parsed.description,
    ...(Object.keys(resources).length ? { files: resources } : {}),
  });
}

/**
 * One model call with no tools, for the harness's summarizer, through the model gateway (the
 * session's model, metered like any request): the reply's text. A refusal or an error is thrown.
 */
export function completeWith(models: ModelPort): Complete {
  return async ({ system, prompt, maxOutputTokens, signal }) => {
    if (signal?.aborted) throw new Error("EIO: the summarizer was cut short");
    const context = normalizeContext({
      systemPrompt: system,
      messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
    } as never);
    const { message: reply } = await models.request({
      context: plain(context),
      ...(maxOutputTokens ? { maxTokens: maxOutputTokens } : {}),
    });
    if (reply.stopReason === "error" || reply.stopReason === "aborted")
      throw new Error(
        `EIO: the summarizer's model failed: ${reply.errorMessage ?? reply.stopReason}`,
      );
    return (reply.content as { type?: string; text?: string }[])
      .filter((p) => p.type === "text")
      .map((p) => p.text ?? "")
      .join("");
  };
}

// One agent session (statewalker/statewalker-root#89), run by its own DO: it holds its
// configuration and capability, never the user's access token, and owns its turns, its items and
// its event log (statewalker/statewalker-root#83, #108, #125):
// - messages arrive as `next` (queued FIFO), `steer` (handed to the running turn, which takes it
//   at its next step) or `interrupt` (the running turn is cut short and the message runs next);
// - turns run one at a time, on their own: a message is accepted at once, and the turn's progress
//   is read from the event log;
// - the event log is durable and numbered; every stream is a cursor read of it, so a reader
//   going away never cancels anything, and each turn ends with a terminal event carrying the
//   full turn;
// - a change the mode asks about ends the turn `waiting` (statewalker/statewalker-root#124): the
//   exact call is stored in an `approval` item, the user's User DO is told, and the user's answer
//   (or the approval's expiry, as a denial) queues an answer turn that runs the stored call again
//   (re-checked at the gate) or records the refusal, and then the agent continues the work with
//   the result, with no new user message (statewalker/statewalker-root#214); while other approvals
//   of the waiting turn are unanswered, the answer turn waits on them and the last answer continues;
// - turns form a tree with a movable head (statewalker/statewalker-root#190, decided in #159): a
//   turn follows the head when it starts and becomes the head; the context is the path from the
//   first turn to the head. A rewind moves the head (the turns left off the path stay, as an
//   inactive branch; their pending approvals are cancelled, the sub-agents they started are listed
//   to be stopped, and their memory, database and outside effects are listed, not reverted); the
//   next turn starts with an item telling the model. Edit and regenerate are a rewind plus a turn;
//   a fork copies a turn and its ancestors into another session (`exportPath` / `importHistory`).
import { type ApprovalRequest, codedError } from "@statewalker/ai-access";
import {
  codeOfError,
  limitOfMessage,
  type Severity,
  type Span,
  type Telemetry,
  turnTrace,
} from "@statewalker/ai-environment";
import type {
  AgentMessage,
  AgentPort,
  AgentSessionConfig,
  AnswerAccepted,
  ApprovalAnswer,
  BranchesView,
  BranchTurn,
  Delivery,
  EditRequest,
  EventsPage,
  EventsQuery,
  FilesRevertResult,
  GateDecisionInput,
  Item,
  ItemInput,
  ItemsPage,
  ItemsQuery,
  LimitWarningView,
  MessageAccepted,
  ModelSubstitution,
  PartialText,
  RegenerateRequest,
  RevertAnswered,
  RewindRequest,
  RewindResult,
  SessionEvent,
  SessionHistory,
  SessionStatus,
  StopLimit,
  StopReason,
  StoredAction,
  TopicsQuery,
  TurnEffect,
  TurnOrigin,
  TurnRef,
  TurnStatus,
  TurnView,
  UsageTotals,
} from "./api.js";
import { type CompactionOptions, type ContextEntry, ContextShaper } from "./context/shaper.js";
import type { Summarizer } from "./context/summarizer.js";
import { type Topic, type TopicScope, TopicStore } from "./context/topics.js";
import { type ItemRow, itemOf } from "./items.js";
import {
  MAX_SCANNED_CHARS,
  matcher,
  type OpenedItem,
  type SessionScanHit,
  type SessionScanQuery,
  snippet,
} from "./search.js";
import type { SqlLike } from "./sql.js";

/** A message handed to the running turn, to take at its next step. */
export interface Steer {
  id: string;
  text: string;
}

/** What the core (Flue) is given to run one turn. */
export interface TurnRun {
  config: AgentSessionConfig;
  /** The turn's id. */
  turn: string;
  /** The user's message (for a continuation, what the turn answers, never shown to the model). */
  content: string;
  /**
   * The turn continues the session after the user answered its approvals
   * (statewalker/statewalker-root#214): no user message, the context already ends with the
   * answered actions' results.
   */
  continues?: boolean;
  /** How many restarts of its host the turn continued after, if any (then `continues` is set). */
  restarts?: number;
  /**
   * The model context before the user's message: the session's top-level summaries and the items
   * no summary covers, with pins and tool-result trimming applied (statewalker/statewalker-root#131).
   */
  context: ContextEntry[];
  /**
   * The turn tree's active path at this turn (statewalker/statewalker-root#190): the turn ids from
   * the root to this turn, this one last. A core that keeps state per turn (a remote session's
   * continuation, statewalker/statewalker-ai#84) continues from the path, never from the turn
   * that ran last.
   */
  path?: string[];
  /** The model the message asked for, if any. */
  model?: string;
  /** Aborts when the turn is cancelled or interrupted. */
  signal: AbortSignal;
  /**
   * Subscribes to steering: the listener gets each message steered into this turn, those already
   * waiting first. The core reports one it took as a user message item carrying its `steer` id.
   */
  onSteer(listener: (steer: Steer) => void): void;
  /** Reports a change the gate stopped for an approval, with the exact call to store. */
  onApproval(request: ApprovalRequest, call: ActionCall): void;
  /** Whether a change of this turn waits on an approval: the core then ends the turn. */
  waiting(): boolean;
}

/** A change a turn made, exactly: what an approval stores and runs again. */
export interface ActionCall {
  method: StoredAction["method"];
  path: string;
  target?: string;
  content?: Uint8Array;
}

/**
 * Runs one stored change again through the gate, which re-checks it against the current mode and
 * roles: the gate's answer, or `{$approval}` when it still asks; throws its refusal.
 */
export type RunAction = (
  config: AgentSessionConfig,
  call: ActionCall,
  /** The turn the action runs in: its changes are recorded under it (#191). */
  turn?: string,
) => Promise<unknown>;

/**
 * Reverts the files some turns of the session (and the sub-agents they started) changed, at the
 * gate (statewalker/statewalker-root#191): what it did, or the approval it waits on.
 */
export type RevertFiles = (
  config: AgentSessionConfig,
  scope: { turns: string[]; children: string[] },
) => Promise<
  Omit<FilesRevertResult, "approval"> & { approval?: ApprovalRequest; pending?: string[] }
>;

/**
 * Tells the session's User DO the approvals a turn waits on; answers, if it can, when each expires
 * (`{id, expires}[]`): an approval no one answers by then continues its turn as a denial.
 */
export type RecordApprovals = (
  config: AgentSessionConfig,
  requests: ApprovalRequest[],
) => Promise<unknown>;

/**
 * Tells the session's parent that an approval was answered here, or expired: a turn of the parent
 * that waits on it through `agent.start` (a stored `agent` action) continues too, and tells its own
 * parent. Answers the turns that continue, parent first (statewalker/statewalker-ai#88).
 */
export type SubAgentAnswered = (
  config: AgentSessionConfig,
  approval: string,
  decision: AnswerDecision,
) => Promise<Omit<MessageAccepted, "stream_url">[]>;

/**
 * How a sub-agent answered one of its approvals already, if it did: asked at the end of a turn that
 * waits on it, for an answer given while that turn still ran (statewalker/statewalker-ai#88).
 */
export type SubAgentDecision = (
  config: AgentSessionConfig,
  stored: StoredAction,
) => Promise<AnswerDecision | undefined>;

/** How an approval was answered: by the user, or by no one in its time. */
export type AnswerDecision = "allow" | "deny" | "expired";

/**
 * What a stored `agent` action runs to: the outcome of the sub-agent's turn that continued it with
 * the answer, as `agent.start` reports it, or the approvals that turn still waits on.
 */
export interface SubAgentOutcome {
  output: string;
  isError?: boolean;
  waiting?: ApprovalRequest[];
}

const toBase64 = (bytes: Uint8Array) => {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

function storedOf(call: ActionCall): StoredAction {
  return {
    method: call.method,
    path: call.path,
    ...(call.target !== undefined ? { target: call.target } : {}),
    ...(call.content instanceof Uint8Array ? { content: toBase64(call.content) } : {}),
  };
}

function callOf(stored: StoredAction): ActionCall {
  return {
    method: stored.method,
    path: stored.path,
    ...(stored.target !== undefined ? { target: stored.target } : {}),
    ...(stored.method === "write" ||
    stored.method === "append" ||
    stored.method === "db" ||
    stored.method === "tool" ||
    stored.method === "host" ||
    stored.method === "memory" ||
    stored.method === "tasks" ||
    stored.method === "changeset" ||
    stored.method === "run"
      ? { content: fromBase64(stored.content ?? "") }
      : {}),
  };
}

/** Rows as the model reads them: JSON, big integers as text and BLOBs by their size. */
const rowsText = (rows: unknown): string =>
  JSON.stringify(rows, (_key, value) =>
    typeof value === "bigint"
      ? value.toString()
      : value instanceof Uint8Array
        ? `<${value.length} bytes>`
        : value,
  );

/** The model spend limit an error names (`ELIMIT: … [limit {"meter":"model_spend", …}]`). */
function budgetOf(error: string): StopLimit | undefined {
  if (!error.includes("ELIMIT")) return undefined;
  const limit = limitOfMessage(error);
  if (!limit || !/^model_(spend|tokens|requests)$/.test(String(limit.meter))) return undefined;
  return {
    meter: String(limit.meter),
    level: String(limit.level),
    target: String(limit.target),
    value: Number(limit.value),
    period: String(limit.period),
    used: Number(limit.used),
  };
}

/**
 * Whether a turn's error is a rate limit's (statewalker/statewalker-root#180): every model left
 * answered 429 or was over its share (`ERATELIMITED`), or a limit that delays could not wait.
 */
function rateLimitedOf(error: string): boolean {
  if (/\bERATELIMITED\b/.test(error)) return true;
  const limit = limitOfMessage(error);
  return (
    error.includes("ELIMIT") &&
    limit?.verdict === "delay" &&
    (limit.period === "second" || limit.period === "minute")
  );
}

type Pending = Map<string, { request: ApprovalRequest; stored: StoredAction }>;

/** What the core reports when a turn ends. */
export interface TurnOutcome {
  /** The model the turn ran on. */
  model?: string;
  /** The model its message asked for could not be used: what ran instead, and why. */
  substitution?: ModelSubstitution;
}

/**
 * Tells the session's User DO that approvals of rewound turns are cancelled
 * (statewalker/statewalker-root#190): answering them is refused.
 */
export type CancelApprovals = (config: AgentSessionConfig, ids: string[]) => Promise<unknown>;

/** Told a session's topic titles on its active path (statewalker/statewalker-root#174). */
export type OnTopics = (config: AgentSessionConfig, titles: string[]) => Promise<unknown>;

/**
 * Told a turn ended (statewalker/statewalker-root#207): its view, usage included. Errors are the
 * host's to keep; a turn's end never waits on it.
 */
export type OnTurnEnded = (config: AgentSessionConfig, turn: TurnView) => Promise<unknown>;

/** Which effect a tool call has that a rewind lists and does not revert, if any. */
export type EffectOf = (item: Item) => "memory" | "database" | "outside" | undefined;

/** Runs one turn of the session's core (Flue), reporting each item as it happens. */
export type RunTurn = (
  turn: TurnRun,
  emit: (item: ItemInput) => void,
) => Promise<TurnOutcome | undefined>;

interface TurnRow {
  id: string;
  status: TurnStatus;
  delivery: Delivery;
  content: string;
  model_requested: string | null;
  pos: number;
  stop_reason: string | null;
  error: string | null;
  model: string | null;
  ignored: string;
  created: number;
  started: number | null;
  ended: number | null;
  parent_turn: string | null;
  origin: string | null;
  copied_from: string | null;
}

interface EventRow {
  seq: number;
  type: string;
  turn: string | null;
  data: string;
  created: number;
}

interface Running {
  id: string;
  abort: AbortController;
  steers: Steer[];
  listeners: ((steer: Steer) => void)[];
  applied: Set<string>;
  /** Set when the turn is being cut short: the status it ends with. */
  endAs?: "cancelled" | "interrupted";
  /** Why it was cut short, when not by the user. */
  endReason?: string;
  done: Promise<void>;
}

const eventOf = (row: EventRow): SessionEvent => ({
  seq: Number(row.seq),
  type: row.type,
  ...(row.turn ? { turn: row.turn } : {}),
  data: JSON.parse(row.data),
  created: Number(row.created),
});

const TERMINAL: readonly string[] = [
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "incomplete",
];
const KINDS: readonly string[] = [
  "message",
  "tool_call",
  "tool_result",
  "approval",
  "model_fallback",
  "mode_decision",
  "limit_warning",
  "rewind",
  "memory_primed",
  "question",
  "network_request",
];
const MAX_PAGE = 1000;
/** Where the head is kept in `agent_config` ("" before the first turn). */
const HEAD = "head";
/** The topic titles the host was last told, in `agent_config` (JSON). */
const TOPIC_TITLES = "topic_titles";
/** How much of one item an opened turn shows. */
const OPENED_CHARS = 4000;

/** What a session search scans of an item: a message's text, a tool call's name and arguments, a result. */
function searchableText(item: Item): string {
  if (item.kind === "message") return item.text ?? "";
  if (item.kind === "tool_call")
    return `${item.name ?? ""} ${JSON.stringify(item.args ?? {})}`.slice(0, MAX_SCANNED_CHARS);
  if (item.kind === "tool_result") return item.output ?? "";
  return "";
}

/** The note the next turn starts with after a rewind, in `agent_config`. */
const REWIND_NOTE = "rewind_note";

/** What a running turn keeps for a restart of its host, dropped when it ends. */
const PROGRESS = ["turn_restarts", "turn_actions", "turn_pending"] as const;
/** How many restarts a turn continues after: one that takes its host down each time ends. */
const MAX_RESTARTS = 3;
/** What the model is told of a call whose result a restart lost: it may have taken effect. */
const CUT_SHORT =
  "EINTR: the host restarted before this call's result was stored. It may or may not have taken effect: check before you repeat it.";
/** Answered actions that only read an outcome kept elsewhere: safe to ask again. */
const REPEATABLE: readonly string[] = ["agent", "remote", "input"];

/** The event families logged to telemetry (by name and ids only). */
const LOGGED = new Set(["turn", "approval", "session", "compaction", "summary"]);

/** Why an approval no one answered in its time counts as denied. */
const EXPIRED = "expired";
const MAX_WAIT_MS = 60_000;

function pageSize(limit: unknown, fallback: number): number {
  if (limit === undefined || limit === null || limit === "") return fallback;
  const n = Number(limit);
  if (!Number.isInteger(n) || n < 1) throw codedError("EINVAL", "limit must be a positive integer");
  return Math.min(n, MAX_PAGE);
}

/** Whether a logged event of its turn ends an answer being written. */
const endsPartial = (type: string, data: unknown): boolean => {
  if (type !== "item.created") return type.startsWith("turn.");
  const item = data as Item;
  if (item.kind === "message") return item.role === "assistant";
  return item.kind === "tool_call" || item.kind === "model_fallback";
};

/** The core is an agent session DO's side of the API, but for its MCP endpoint (the host's). */
export class AgentSessionCore implements Omit<AgentPort, "mcp" | "limits" | "ownLimits"> {
  readonly #sql: SqlLike;
  readonly #runTurn: RunTurn;
  readonly #runAction: RunAction;
  readonly #recordApprovals: RecordApprovals;
  /** Readers waiting for more of the answer being written, too. */
  readonly #partialWaiters = new Set<() => void>();
  /** The answer the model is writing now (`partialText`). */
  #partial: { turn: string; id: string; text: string } | undefined;
  readonly #wake: ((at: number) => void) | undefined;
  readonly #resumable: ((turn: string) => boolean) | undefined;
  readonly #continuesTurns: ((config: AgentSessionConfig) => boolean) | undefined;
  readonly #keepAwake: (run: () => Promise<void>) => Promise<void>;
  readonly #compacts: ((config: AgentSessionConfig) => boolean) | undefined;
  readonly #cancelApprovals: CancelApprovals | undefined;
  readonly #subAgentAnswered: SubAgentAnswered | undefined;
  readonly #subAgentDecision: SubAgentDecision | undefined;
  readonly #effectOf: EffectOf | undefined;
  readonly #revertFiles: RevertFiles | undefined;
  readonly #shaper: ContextShaper;
  readonly #topics: TopicStore;
  readonly #summarizer: Summarizer | undefined;
  readonly #onTopics: OnTopics | undefined;
  readonly #onTurnEnded: OnTurnEnded | undefined;
  #running: Running | undefined;
  readonly #telemetry: Telemetry | undefined;
  /** The root spans of the turns running now (statewalker/statewalker-root#182). */
  readonly #spans = new Map<string, Span>();
  /** Set while the head moves: no queued turn starts meanwhile. */
  #moving = false;
  readonly #waiters = new Set<() => void>();

  constructor(options: {
    sql: SqlLike;
    runTurn: RunTurn;
    runAction: RunAction;
    recordApprovals: RecordApprovals;
    /**
     * Asks the host to call `expire()` at `at` (its DO alarm): an approval expires then
     * (statewalker/statewalker-root#214).
     */
    wake?: (at: number) => void;
    /** Told the pending approvals of rewound turns, cancelled (statewalker/statewalker-root#190). */
    cancelApprovals?: CancelApprovals;
    /** Tells the session's parent an approval was answered here (statewalker/statewalker-ai#88). */
    subAgentAnswered?: SubAgentAnswered;
    /** Asks a sub-agent whether it answered an approval already (statewalker/statewalker-ai#88). */
    subAgentDecision?: SubAgentDecision;
    /** Picks out the tool calls whose effects a rewind lists (memory, database, outside). */
    effectOf?: EffectOf;
    /** A rewind's `revert_files` (statewalker/statewalker-root#191); refused without it. */
    revertFiles?: RevertFiles;
    /**
     * Whether a turn a host restart left running still runs elsewhere (a remote agent session's
     * task, statewalker/statewalker-root#144): it is then queued first and run again (its core picks
     * the task up), instead of failing.
     */
    resumable?: (turn: string) => boolean;
    /**
     * Whether a turn a host restart cut short continues from its stored items (default: no, it
     * fails): answers of the model it stored are never asked for again, and a tool call with no
     * stored result is told to the model as cut short, never run again.
     */
    continuesTurns?: (config: AgentSessionConfig) => boolean;
    /** Runs a turn with its host kept awake, and woken again should it restart meanwhile. */
    keepAwake?: (run: () => Promise<void>) => Promise<void>;
    /** Whether the session's context is compacted (default: yes); a remote session's never is. */
    compacts?: (config: AgentSessionConfig) => boolean;
    /**
     * Compaction: without a summarizer, nothing is compacted (the context is every earlier item,
     * long tool results outside the tail trimmed).
     */
    compaction?: { summarizer?: Summarizer; options?: Partial<CompactionOptions> };
    /**
     * Told the topic titles on the active path when they change (statewalker/statewalker-root#174):
     * the host keeps them in the User DO's session index.
     */
    onTopics?: OnTopics;
    /** Told each turn's end (a trigger's fire acks its task then, statewalker/statewalker-root#207). */
    onTurnEnded?: OnTurnEnded;
    /**
     * Telemetry (statewalker/statewalker-root#182): one trace per turn (its root span derived from
     * the turn's id, `turnTrace`), approval waits, queue waits and lifecycle logs; ids and outcomes
     * only.
     */
    telemetry?: Telemetry;
  }) {
    this.#sql = options.sql;
    this.#telemetry = options.telemetry;
    this.#runTurn = options.runTurn;
    this.#runAction = options.runAction;
    this.#recordApprovals = options.recordApprovals;
    this.#wake = options.wake;
    this.#resumable = options.resumable;
    this.#continuesTurns = options.continuesTurns;
    this.#keepAwake = options.keepAwake ?? ((run) => run());
    this.#compacts = options.compacts;
    this.#cancelApprovals = options.cancelApprovals;
    this.#subAgentAnswered = options.subAgentAnswered;
    this.#subAgentDecision = options.subAgentDecision;
    this.#effectOf = options.effectOf;
    this.#revertFiles = options.revertFiles;
    this.#onTopics = options.onTopics;
    this.#onTurnEnded = options.onTurnEnded;
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS agent_config (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS agent_turns (id TEXT PRIMARY KEY, status TEXT NOT NULL,
        delivery TEXT NOT NULL, content TEXT NOT NULL, model_requested TEXT, pos INTEGER NOT NULL,
        stop_reason TEXT, error TEXT, model TEXT, ignored TEXT NOT NULL, created INTEGER NOT NULL,
        started INTEGER, ended INTEGER);
      CREATE TABLE IF NOT EXISTS items (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        turn TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL,
        turn TEXT, data TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS approval_answers (turn TEXT PRIMARY KEY, approval TEXT NOT NULL,
        decision TEXT NOT NULL, message TEXT);
      CREATE TABLE IF NOT EXISTS agent_origin_turns (turn TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS approval_expiry (turn TEXT NOT NULL, approval TEXT NOT NULL,
        expires INTEGER NOT NULL, PRIMARY KEY (turn, approval));
      CREATE TABLE IF NOT EXISTS turn_substitutions (turn TEXT PRIMARY KEY, requested TEXT NOT NULL,
        used TEXT NOT NULL, reason TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS turn_children (turn TEXT NOT NULL, session TEXT NOT NULL,
        PRIMARY KEY (turn, session));
      CREATE TABLE IF NOT EXISTS cancelled_approvals (turn TEXT NOT NULL, approval TEXT NOT NULL,
        PRIMARY KEY (turn, approval));
      CREATE TABLE IF NOT EXISTS turn_restarts (turn TEXT PRIMARY KEY, count INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS turn_actions (turn TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS turn_pending (turn TEXT NOT NULL, approval TEXT NOT NULL,
        body TEXT NOT NULL, PRIMARY KEY (turn, approval));
      CREATE TABLE IF NOT EXISTS revert_approvals (approval TEXT PRIMARY KEY, scope TEXT NOT NULL,
        created INTEGER NOT NULL);`);
    this.#topics = new TopicStore({ sql: this.#sql, pathTo: (turn) => this.#pathTo(turn) });
    this.#shaper = new ContextShaper({
      sql: this.#sql,
      options: options.compaction?.options,
      topics: this.#topics,
    });
    this.#summarizer = options.compaction?.summarizer;
    this.#migrate();
    this.#recover();
  }

  /**
   * The turn tree's columns (statewalker/statewalker-root#190), added to a store made before it.
   * Every turn that ran with no origin (stored before the tree, or run by an earlier version after
   * a rollback) follows the head, in the order they came, `origin: run`, and the last becomes the
   * head; summaries with no `through_turn` run through their last item's turn. Rolling back
   * ignores the extra columns; deploying again chains what ran meanwhile.
   */
  #migrate(): void {
    const columns = new Set(
      this.#rows<{ name: string }>("SELECT name FROM pragma_table_info('agent_turns')").map((r) =>
        String(r.name),
      ),
    );
    for (const name of ["parent_turn", "origin", "copied_from"])
      if (!columns.has(name)) this.#sql.exec(`ALTER TABLE agent_turns ADD COLUMN ${name} TEXT`);
    let previous = this.#head();
    let moved = false;
    for (const row of this.#rows<{ id: string }>(
      "SELECT id FROM agent_turns WHERE started IS NOT NULL AND origin IS NULL ORDER BY created, rowid",
    )) {
      this.#sql.exec(
        "UPDATE agent_turns SET parent_turn = ?, origin = 'run' WHERE id = ?",
        previous,
        row.id,
      );
      previous = String(row.id);
      moved = true;
    }
    if (moved) this.#setHead(previous);
    this.#sql.exec(
      `UPDATE summaries SET through_turn = COALESCE((SELECT turn FROM items
        WHERE items.seq = summaries.to_seq), '') WHERE through_turn = '' OR through_turn IS NULL`,
    );
  }

  // --- storage --------------------------------------------------------------------------------

  #rows<T>(query: string, ...args: unknown[]): T[] {
    return this.#sql.exec(query, ...args).toArray() as unknown as T[];
  }

  #one<T>(query: string, ...args: unknown[]): T | undefined {
    return this.#rows<T>(query, ...args)[0];
  }

  /** The session's configuration, once started. */
  config(): AgentSessionConfig | undefined {
    const row = this.#one<{ value: string }>("SELECT value FROM agent_config WHERE key = 'config'");
    return row ? (JSON.parse(String(row.value)) as AgentSessionConfig) : undefined;
  }

  #started(): AgentSessionConfig {
    const config = this.config();
    if (!config) throw codedError("ENOENT", "no such agent session");
    return config;
  }

  #archived(): boolean {
    return !!this.#one("SELECT value FROM agent_config WHERE key = 'archived'");
  }

  #offset(): number {
    return Number(this.#one<{ s: number }>("SELECT MAX(seq) AS s FROM events")?.s ?? 0);
  }

  #log(type: string, turn: string | undefined, data: unknown): void {
    this.#sql.exec(
      "INSERT INTO events (type, turn, data, created) VALUES (?, ?, ?, ?)",
      type,
      turn ?? null,
      JSON.stringify(data),
      Date.now(),
    );
    // An answer being written ends with its turn, with its message item, or with a fallback's item.
    if (this.#partial && turn === this.#partial.turn && endsPartial(type, data))
      this.#partial = undefined;
    for (const wake of [...this.#waiters]) wake();
    this.#logTelemetry(type, turn, data);
  }

  /** The session's attributes in telemetry: its ids only. */
  #ids(): Record<string, string | undefined> {
    const config = this.config();
    return {
      "session.id": config?.id,
      "workspace.id": config?.workspace,
      "project.id": config?.project,
      "user.id": config?.user,
      "agent.id": config?.agent,
    };
  }

  /** A lifecycle event as a structured log: its name and ids, never its data. */
  #logTelemetry(type: string, turn: string | undefined, data: unknown): void {
    const telemetry = this.#telemetry;
    if (!telemetry || !LOGGED.has(type.split(".")[0] ?? "") || type === "item.created") return;
    let severity: Severity = "info";
    const attributes: Record<string, string | number | undefined> = {
      ...this.#ids(),
      "turn.id": turn,
    };
    if (type === "turn.failed" || type === "compaction.failed") {
      severity = type === "turn.failed" ? "error" : "warn";
      const error =
        (data as { error?: unknown; message?: unknown })?.error ??
        (data as { message?: unknown })?.message;
      attributes["error.code"] = codeOfError(error);
    }
    if (type === "approval.requested")
      attributes.items = ((data as { approvals?: unknown[] })?.approvals ?? []).length;
    telemetry.log(severity, type, attributes, turn ? turnTrace(turn) : undefined);
  }

  /**
   * More of the text the model is writing for a running turn: `text` goes at `from` of answer `id`.
   * Kept in memory only, for whoever watches now: the whole answer is logged as an item. A part of
   * a turn that ended, or that does not follow what is held, is dropped.
   */
  partialText(turn: string, part: { id: string; from: number; text: string }): void {
    const running = this.#running;
    if (running?.id !== turn || running.abort.signal.aborted) return;
    const held = this.#partial?.id === part.id ? this.#partial.text : "";
    if (part.from !== held.length || !part.text) return;
    this.#partial = { turn, id: part.id, text: held + part.text };
    for (const wake of [...this.#partialWaiters]) wake();
  }

  /** What `cursor` lacks of the answer being written. */
  #partialAfter(cursor: string): PartialText | undefined {
    const held = this.#partial;
    if (!held) return undefined;
    const at = cursor.lastIndexOf(":");
    const from = cursor.slice(0, at) === held.id ? Number(cursor.slice(at + 1)) : 0;
    if (!Number.isInteger(from) || from < 0) throw codedError("EINVAL", "not a partial's cursor");
    if (from >= held.text.length) return undefined;
    return {
      turn: held.turn,
      id: held.id,
      from,
      text: held.text.slice(from),
      cursor: `${held.id}:${held.text.length}`,
    };
  }

  #append(turn: string, item: ItemInput): Item {
    const { kind, ...body } = item;
    // The answer readers saw being written keeps its id.
    const written = this.#partial;
    const id =
      written?.turn === turn &&
      kind === "message" &&
      item.role === "assistant" &&
      item.text?.startsWith(written.text)
        ? written.id
        : `it-${crypto.randomUUID()}`;
    this.#sql.exec(
      "INSERT INTO items (id, turn, kind, body) VALUES (?, ?, ?, ?)",
      id,
      turn,
      kind,
      JSON.stringify(body),
    );
    const stored = itemOf(this.#one<ItemRow>("SELECT * FROM items WHERE id = ?", id) as ItemRow);
    this.#log("item.created", turn, stored);
    // A warning of a limit is also its own event (statewalker/statewalker-root#179).
    if (kind === "limit_warning" && item.warning) this.#log("limit.warning", turn, item.warning);
    return stored;
  }

  #turnRow(id: string): TurnRow {
    const row = this.#one<TurnRow>("SELECT * FROM agent_turns WHERE id = ?", String(id));
    if (!row) throw codedError("ENOENT", "no such turn");
    return row;
  }

  /**
   * The model usage of the items matching `where`, totalled (statewalker/statewalker-root#181):
   * every request the items record, the failed ones a fallback names included. None without one.
   */
  #usage(where: string, ...args: unknown[]): UsageTotals | undefined {
    const row = this.#one<Record<string, unknown>>(
      `SELECT count(*) AS requests,
        total(json_extract(body, '$.usage.input_tokens')) AS input_tokens,
        total(json_extract(body, '$.usage.output_tokens')) AS output_tokens,
        total(json_extract(body, '$.usage.cached_tokens')) AS cached_tokens,
        total(json_extract(body, '$.usage.cost')) AS cost
        FROM items WHERE json_extract(body, '$.usage.model') IS NOT NULL${where ? ` AND ${where}` : ""}`,
      ...args,
    );
    if (!row || !Number(row.requests)) return undefined;
    return {
      requests: Number(row.requests),
      input_tokens: Number(row.input_tokens),
      output_tokens: Number(row.output_tokens),
      cached_tokens: Number(row.cached_tokens),
      cost: Number(row.cost),
    };
  }

  /**
   * The session's model usage, totalled over the turns it ran (rewound branches included: their
   * requests were spent); turns a fork copied are the source session's spend, not this one's.
   */
  async usage(): Promise<UsageTotals | undefined> {
    this.#started();
    return this.#usage(
      "turn IN (SELECT id FROM agent_turns WHERE COALESCE(origin, 'run') = 'run')",
    );
  }

  /** The head: the turn the next one follows (null before the first turn). */
  #head(): string | null {
    const row = this.#one<{ value: string }>("SELECT value FROM agent_config WHERE key = ?", HEAD);
    return row?.value ? String(row.value) : null;
  }

  #setHead(turn: string | null): void {
    this.#sql.exec("INSERT OR REPLACE INTO agent_config VALUES (?, ?)", HEAD, turn ?? "");
  }

  /** The path of turns from the first one to `turn`, first turn first ([] for null). */
  #pathTo(turn: string | null): string[] {
    if (!turn) return [];
    return this.#rows<{ id: string }>(
      `WITH RECURSIVE p(id, parent, d) AS (
        SELECT id, parent_turn, 0 FROM agent_turns WHERE id = ?
        UNION ALL SELECT t.id, t.parent_turn, p.d + 1 FROM agent_turns t JOIN p ON t.id = p.parent
          WHERE p.d < 1000000)
      SELECT id FROM p ORDER BY d DESC`,
      turn,
    ).map((r) => String(r.id));
  }

  /**
   * Whether an approval waits on the active path: its latest asking on the path (`path`) was not
   * cancelled by a rewind (the same action asked again later is an approval of its own).
   */
  #pendingOnPath(approval: string, path: string[]): boolean {
    const asked = this.#one<{ turn: string }>(
      `SELECT turn FROM items WHERE kind IN ('approval', 'question', 'mode_decision')
        AND json_extract(body, '$.approval') = ? AND turn IN (SELECT value FROM json_each(?))
        ORDER BY seq DESC LIMIT 1`,
      approval,
      JSON.stringify(path),
    );
    return (
      !!asked &&
      !this.#one(
        "SELECT 1 FROM cancelled_approvals WHERE turn = ? AND approval = ?",
        asked.turn,
        approval,
      )
    );
  }

  /** A turn of the session's tree (one that ran or is running); ENOENT for any other. */
  #treeTurn(id: string): TurnRow {
    const row = this.#one<TurnRow>(
      "SELECT * FROM agent_turns WHERE id = ? AND started IS NOT NULL",
      String(id),
    );
    if (!row) throw codedError("ENOENT", "no such turn in the session's tree");
    return row;
  }

  #view(row: TurnRow, withItems = true): TurnView {
    const config = this.config();
    const ignored = JSON.parse(row.ignored) as string[];
    const model = row.model ?? undefined;
    // What the gateway said ran instead of the model the message asked for (#105).
    const substitution = this.#one<ModelSubstitution>(
      "SELECT requested, used, reason FROM turn_substitutions WHERE turn = ?",
      row.id,
    );
    const answers = this.#one<{ approval: string }>(
      "SELECT approval FROM approval_answers WHERE turn = ?",
      row.id,
    );
    const usage = this.#usage("turn = ?", row.id);
    return {
      id: row.id,
      session: config?.id ?? "",
      status: row.status,
      delivery: row.delivery,
      ...(row.stop_reason ? { stop_reason: JSON.parse(row.stop_reason) as StopReason } : {}),
      ...(row.error ? { error: row.error } : {}),
      ...(model ? { model } : {}),
      ...(substitution
        ? {
            model_substitution: {
              requested: String(substitution.requested),
              used: String(substitution.used),
              reason: String(substitution.reason),
            },
          }
        : {}),
      ...(ignored.length ? { ignored } : {}),
      ...(answers ? { answers: String(answers.approval) } : {}),
      ...(usage ? { usage } : {}),
      parent_turn: row.parent_turn ?? null,
      origin: (row.origin ?? "run") as TurnOrigin,
      ...(row.copied_from ? { copied_from: JSON.parse(row.copied_from) as TurnRef } : {}),
      created: Number(row.created),
      ...(row.started ? { started: Number(row.started) } : {}),
      ...(row.ended ? { ended: Number(row.ended) } : {}),
      items: withItems
        ? this.#rows<ItemRow>("SELECT * FROM items WHERE turn = ? ORDER BY seq", row.id).map(itemOf)
        : [],
      ...(withItems && this.#partial?.turn === row.id
        ? { partial: { id: this.#partial.id, text: this.#partial.text } }
        : {}),
    };
  }

  /** Ends a turn: its row, then its terminal event carrying the full turn. */
  #finish(
    id: string,
    status: TurnStatus,
    stop: StopReason,
    extra: { error?: string; model?: string } = {},
  ): void {
    this.#sql.exec(
      "UPDATE agent_turns SET status = ?, stop_reason = ?, error = ?, model = COALESCE(?, model), ended = ? WHERE id = ?",
      status,
      JSON.stringify(stop),
      extra.error ?? null,
      extra.model ?? null,
      Date.now(),
      id,
    );
    for (const table of PROGRESS) this.#sql.exec(`DELETE FROM ${table} WHERE turn = ?`, id);
    const span = this.#spans.get(id);
    if (span) {
      this.#spans.delete(id);
      if (status === "failed") span.fail(extra.error ?? "");
      span.end({
        "turn.status": status,
        stop_reason: stop.type,
        "model.id": extra.model ?? this.#turnRow(id).model ?? undefined,
      });
    }
    const ended = this.#view(this.#turnRow(id));
    this.#log(`turn.${status}`, id, ended);
    const config = this.#onTurnEnded ? this.config() : undefined;
    if (config) void this.#onTurnEnded?.(config, ended)?.catch(() => {});
  }

  /**
   * Turns a host restart left running: queued first again when they can go on (a remote task that
   * still runs, or a turn that continues from its items), else failed, with the reason.
   */
  #recover(): void {
    const config = this.config();
    const continues = !!config && !this.#archived() && !!this.#continuesTurns?.(config);
    for (const row of this.#rows<TurnRow>(
      "SELECT * FROM agent_turns WHERE status = 'running' ORDER BY created",
    )) {
      const remote = !!this.#resumable?.(row.id);
      if (!remote && continues)
        this.#sql.exec(
          "INSERT INTO turn_restarts VALUES (?, 1) ON CONFLICT (turn) DO UPDATE SET count = count + 1",
          row.id,
        );
      if (remote || (continues && this.#restarts(row.id) <= MAX_RESTARTS)) {
        const edge = this.#one<{ lo: number | null }>(
          "SELECT MIN(pos) AS lo FROM agent_turns WHERE status = 'queued'",
        );
        this.#sql.exec(
          "UPDATE agent_turns SET status = 'queued', pos = ? WHERE id = ?",
          Number(edge?.lo ?? 1) - 1,
          row.id,
        );
        this.#log("turn.resumed", row.id, { id: row.id });
      } else this.#finish(row.id, "failed", { type: "restart" }, { error: "the host restarted" });
    }
    queueMicrotask(() => this.#pump());
  }

  /** How many host restarts the running turn continued after. */
  #restarts(turn: string): number {
    return Number(
      this.#one<{ count: number }>("SELECT count FROM turn_restarts WHERE turn = ?", turn)?.count ??
        0,
    );
  }

  /** The steers a restarted turn was sent and had not taken. */
  #steersLeft(turn: string): Steer[] {
    return this.#rows<{ data: string }>(
      `SELECT data FROM events WHERE turn = ? AND type = 'turn.steered'
        AND json_extract(data, '$.steer') NOT IN (SELECT json_extract(body, '$.steer') FROM items
          WHERE turn = ? AND json_extract(body, '$.steer') IS NOT NULL) ORDER BY seq`,
      turn,
      turn,
    ).map(({ data }) => {
      const { steer, content } = JSON.parse(data) as { steer: string; content: string };
      return { id: steer, text: content };
    });
  }

  /**
   * Closes what a restart cut short in a turn's items: each tool call with no result gets one that
   * says so. Answers whether the model had already given the turn's last answer.
   */
  #settleItems(turn: string): boolean {
    const items = this.#rows<ItemRow>("SELECT * FROM items WHERE turn = ? ORDER BY seq", turn).map(
      itemOf,
    );
    const answered = new Set(
      items.filter((i) => i.kind === "tool_result" && i.callId).map((i) => i.callId),
    );
    for (const call of items)
      if (call.kind === "tool_call" && !answered.has(call.callId))
        this.#append(turn, {
          kind: "tool_result",
          callId: call.callId,
          name: call.name,
          output: CUT_SHORT,
          isError: true,
        });
    const said = items.filter((i) => ["message", "tool_call", "tool_result"].includes(i.kind));
    const last = said.at(-1);
    return last?.kind === "message" && last.role === "assistant" && !last.incomplete;
  }

  #queue(
    config: AgentSessionConfig,
    turn: { content: string; delivery: Delivery; model?: string; ignored: string[] },
    first: boolean,
    before?: (turn: string) => void,
  ): string {
    const id = `${config.id}.tu-${crypto.randomUUID()}`;
    const edge = this.#one<{ lo: number | null; hi: number | null }>(
      "SELECT MIN(pos) AS lo, MAX(pos) AS hi FROM agent_turns WHERE status = 'queued'",
    );
    const pos = first ? Number(edge?.lo ?? 1) - 1 : Number(edge?.hi ?? 0) + 1;
    this.#sql.exec(
      "INSERT INTO agent_turns (id, status, delivery, content, model_requested, pos, ignored, created) VALUES (?, 'queued', ?, ?, ?, ?, ?, ?)",
      id,
      turn.delivery,
      turn.content,
      turn.model ?? null,
      pos,
      JSON.stringify(turn.ignored),
      Date.now(),
    );
    before?.(id);
    this.#log("turn.queued", id, this.#view(this.#turnRow(id), false));
    return id;
  }

  // --- running turns --------------------------------------------------------------------------

  /** Starts the next queued turn when none runs. */
  #pump(): void {
    if (this.#running || this.#moving || this.#archived()) return;
    const config = this.config();
    if (!config) return;
    const next = this.#one<TurnRow>(
      "SELECT * FROM agent_turns WHERE status = 'queued' ORDER BY pos, created LIMIT 1",
    );
    if (!next) return;
    const running: Running = {
      id: next.id,
      abort: new AbortController(),
      steers: this.#restarts(next.id) ? this.#steersLeft(next.id) : [],
      listeners: [],
      applied: new Set(),
      done: Promise.resolve(),
    };
    this.#running = running;
    running.done = this.#keepAwake(() => this.#run(config, next, running))
      .catch(() => {})
      .then(() => {
        this.#running = undefined;
        this.#pump();
      })
      // The host closed under the turn, its storage with it: the next start runs what is queued.
      .catch(() => {});
  }

  async #run(config: AgentSessionConfig, row: TurnRow, running: Running): Promise<void> {
    // The turn follows the head, and becomes it. A turn resumed after a restart is the head
    // already: it keeps its parent (never its own, which would loop the path).
    const head = this.#head();
    this.#sql.exec(
      "UPDATE agent_turns SET status = 'running', started = ?, parent_turn = ?, origin = 'run' WHERE id = ?",
      Date.now(),
      head === row.id ? (row.parent_turn ?? null) : head,
      row.id,
    );
    this.#setHead(row.id);
    const answer = this.#one<{ approval: string; decision: string; message: string | null }>(
      "SELECT * FROM approval_answers WHERE turn = ?",
      row.id,
    );
    this.#traceTurn(row, answer);
    this.#log("turn.started", row.id, { id: row.id });
    const restarts = this.#restarts(row.id);
    // The approvals the turn had asked before a restart: it still waits on them.
    const pending: Pending = new Map(
      this.#rows<{ approval: string; body: string }>(
        "SELECT approval, body FROM turn_pending WHERE turn = ? ORDER BY rowid",
        row.id,
      ).map((r) => [String(r.approval), JSON.parse(String(r.body))]),
    );
    /** Approvals asked earlier that the turn this one continues still waits on. */
    let unanswered: string[] = [];
    let error: string | undefined;
    let outcome: TurnOutcome | undefined;
    /** Runs the core with the context before item `before` (a continuation has no message). */
    const runCore = async (before: number, continues: boolean) => {
      const context = await this.#context(config, row.id, before, running.abort.signal);
      return this.#runTurn(
        {
          config,
          turn: row.id,
          content: row.content,
          ...(continues ? { continues: true } : {}),
          ...(restarts ? { restarts } : {}),
          context,
          path: this.#pathTo(row.id),
          ...(row.model_requested ? { model: row.model_requested } : {}),
          signal: running.abort.signal,
          onSteer: (listener) => {
            running.listeners.push(listener);
            for (const steer of running.steers) listener(steer);
          },
          onApproval: (request, call) => {
            if (pending.has(request.id)) return;
            const held = { request, stored: storedOf(call) };
            pending.set(request.id, held);
            this.#sql.exec(
              "INSERT OR REPLACE INTO turn_pending VALUES (?, ?, ?)",
              row.id,
              request.id,
              JSON.stringify(held),
            );
          },
          waiting: () => pending.size > 0,
        },
        (item) => {
          if (item.steer) running.applied.add(item.steer);
          this.#append(row.id, item);
        },
      );
    };
    if (answer) {
      try {
        const answered = await this.#answerTurn(config, row.id, answer, pending);
        unanswered = answered.unanswered;
        // Every approval of the turn answered: the agent continues it with the results.
        const over = restarts > 0 && this.#settleItems(row.id);
        if (answered.continues && !unanswered.length && !pending.size && !running.endAs && !over)
          outcome = await runCore(this.#nextSeq(), true);
      } catch (e) {
        error = String((e as Error)?.message ?? e);
      }
    } else {
      // After a rewind, the turn starts by telling the model so.
      const note = this.#one<{ value: string }>(
        "SELECT value FROM agent_config WHERE key = ?",
        REWIND_NOTE,
      );
      if (note) {
        this.#sql.exec("DELETE FROM agent_config WHERE key = ?", REWIND_NOTE);
        this.#append(row.id, JSON.parse(String(note.value)) as ItemInput);
      }
      // A message another agent wrote (a sub-agent's task) is marked so: never the user's words.
      const byAgent = !!this.#one("SELECT 1 FROM agent_origin_turns WHERE turn = ?", row.id);
      // A turn resumed after a restart already holds its message.
      const held = this.#one<ItemRow>(
        "SELECT * FROM items WHERE turn = ? AND kind = 'message' AND json_extract(body, '$.role') = 'user' ORDER BY seq LIMIT 1",
        row.id,
      );
      const prompt = held
        ? itemOf(held)
        : this.#append(row.id, {
            kind: "message",
            role: "user",
            text: row.content,
            ...(byAgent ? { origin: "agent" as const } : {}),
          });
      try {
        // After a restart, the turn goes on from its items, as after an answered approval.
        if (!restarts || !held || this.#resumable?.(row.id))
          outcome = await runCore(prompt.seq, false);
        else if (!this.#settleItems(row.id) && !pending.size)
          outcome = await runCore(this.#nextSeq(), true);
      } catch (e) {
        error = String((e as Error)?.message ?? e);
      }
    }
    // Steering the turn did not take before it ended runs next, in the order it came; after an
    // interruption, queued as next messages (behind the interrupting one). An archived session
    // runs nothing more.
    const left = running.steers.filter((s) => !running.applied.has(s.id));
    if (!this.#archived()) {
      const first = running.endAs !== "interrupted";
      for (const steer of first ? left.reverse() : left)
        this.#queue(config, { content: steer.text, delivery: "steer", ignored: [] }, first);
    }
    const model = outcome?.model;
    if (outcome?.substitution)
      this.#sql.exec(
        "INSERT OR REPLACE INTO turn_substitutions VALUES (?, ?, ?, ?)",
        row.id,
        outcome.substitution.requested,
        outcome.substitution.used,
        outcome.substitution.reason,
      );
    // The changes the turn waits on: stored in its items, and told to the user's User DO before
    // the turn ends, so the turn's terminal event and the user's approvals agree.
    if (!running.endAs && !error && pending.size) {
      for (const { request, stored } of pending.values()) {
        // Kept already, when a restart came while the user's approvals were being told.
        if (
          restarts &&
          this.#one(
            `SELECT 1 FROM items WHERE turn = ? AND kind IN ('approval', 'question')
              AND json_extract(body, '$.approval') = ?`,
            row.id,
            request.id,
          )
        )
          continue;
        this.#append(row.id, {
          // A remote harness's free-text question is a question (statewalker/statewalker-root#144).
          kind: request.input?.kind === "free_text" ? "question" : "approval",
          approval: request.id,
          request,
          stored,
        });
      }
      // A sub-agent's approvals are the sub-agent's: its User DO already holds them.
      const own = [...pending.values()]
        .filter((p) => p.stored.method !== "agent")
        .map((p) => p.request);
      try {
        const recorded = own.length ? await this.#recordApprovals(config, own) : [];
        this.#logTelemetry("approval.requested", row.id, { approvals: [...pending.keys()] });
        // When each expires: unanswered by then, it continues this turn as a denial.
        for (const { id, expires } of (Array.isArray(recorded) ? recorded : []) as {
          id: string;
          expires: number;
        }[])
          if (pending.has(id) && Number.isFinite(expires))
            this.#sql.exec(
              "INSERT OR REPLACE INTO approval_expiry VALUES (?, ?, ?)",
              row.id,
              id,
              Number(expires),
            );
        const next = this.nextExpiry();
        if (next !== undefined) this.#wake?.(next);
      } catch (e) {
        error = `the approvals could not be recorded: ${String((e as Error)?.message ?? e)}`;
      }
    }
    // A sub-agent's approval answered while this turn still ran (the user saw it as soon as the
    // sub-agent's turn ended): its answer continues this turn as soon as it ends.
    const early: [string, AnswerDecision][] = [];
    if (!running.endAs && !error && this.#subAgentDecision)
      for (const [id, { stored }] of pending)
        if (stored.method === "agent") {
          const decision = await this.#subAgentDecision(config, stored).catch(() => undefined);
          if (decision) early.push([id, decision]);
        }
    // Cut short while the model wrote: what it had written stays, marked incomplete.
    const cut = this.#partial;
    if (running.endAs && cut?.turn === row.id)
      this.#append(row.id, {
        kind: "message",
        role: "assistant",
        text: cut.text,
        incomplete: true,
      });
    if (running.endAs)
      this.#finish(
        row.id,
        running.endAs,
        { type: running.endAs, ...(running.endReason ? { message: running.endReason } : {}) },
        model ? { model } : {},
      );
    else if (error && rateLimitedOf(error)) {
      // No model could be asked within its rate limits: the turn ends incomplete, and may be
      // sent again once the window resets.
      const at = error.search(/ERATELIMITED|ELIMIT/);
      const limit = budgetOf(error);
      this.#finish(
        row.id,
        "incomplete",
        { type: "rate_limited", message: error.slice(at), ...(limit ? { limit } : {}) },
        model ? { model } : {},
      );
    } else if (error && budgetOf(error))
      // A limit on model spend refused a request: the turn ends incomplete, naming the limit.
      this.#finish(
        row.id,
        "incomplete",
        {
          type: "budget",
          message: error.slice(error.indexOf("ELIMIT")),
          limit: budgetOf(error) as StopLimit,
        },
        model ? { model } : {},
      );
    else if (error)
      this.#finish(
        row.id,
        "failed",
        { type: "error", message: error },
        { error, ...(model ? { model } : {}) },
      );
    else if (pending.size || unanswered.length)
      this.#finish(
        row.id,
        "waiting",
        { type: "approval", approval_ids: [...new Set([...unanswered, ...pending.keys()])] },
        model ? { model } : {},
      );
    else this.#finish(row.id, "completed", { type: "end_turn" }, model ? { model } : {});
    for (const [approval, decision] of early)
      if (!this.#answeredSince(approval, Number(row.created)))
        this.#queueAnswer(config, approval, { decision, message: null });
  }

  /** Whether an answer turn (not cancelled) continues an approval asked at `since` or later. */
  #answeredSince(approval: string, since: number): boolean {
    return !!this.#one(
      `SELECT 1 FROM approval_answers a JOIN agent_turns t ON t.id = a.turn
        WHERE a.approval = ? AND t.created >= ? AND t.status != 'cancelled'`,
      approval,
      since,
    );
  }

  /** How this session answered an approval, if it did (asked by its parent, #88). */
  async answerDecision(approval: string): Promise<AnswerDecision | undefined> {
    this.#started();
    const row = this.#one<{ decision: string }>(
      `SELECT a.decision FROM approval_answers a JOIN agent_turns t ON t.id = a.turn
        WHERE a.approval = ? AND t.status != 'cancelled' ORDER BY t.created DESC, t.rowid DESC LIMIT 1`,
      approval,
    );
    if (!row) return undefined;
    return row.decision === "allow" ? "allow" : row.decision === "expired" ? "expired" : "deny";
  }

  /**
   * Opens a turn's trace: its root span (derived from the turn's id), its wait in the queue, and,
   * for a turn answering an approval, the wait on that approval since the turn that asked it
   * ended.
   */
  #traceTurn(row: TurnRow, answer: { approval: string; decision: string } | undefined): void {
    const telemetry = this.#telemetry;
    if (!telemetry) return;
    const trace = turnTrace(row.id);
    const started = Date.now();
    this.#spans.get(row.id)?.end();
    this.#spans.set(
      row.id,
      telemetry.startSpan(
        "turn",
        { ...this.#ids(), "turn.id": row.id, ...(answer ? { continues: true } : {}) },
        { root: trace },
      ),
    );
    telemetry.record("harness.turn.queue_wait", Math.max(0, started - Number(row.created)));
    if (!answer) return;
    const origin = this.#one<{ turn: string; ended: number | null }>(
      `SELECT i.turn AS turn, t.ended AS ended FROM items i JOIN agent_turns t ON t.id = i.turn
        WHERE i.kind IN ('approval', 'question') AND json_extract(i.body, '$.approval') = ?
        ORDER BY i.seq DESC LIMIT 1`,
      answer.approval,
    );
    telemetry
      .startSpan(
        "approval.wait",
        {
          ...this.#ids(),
          "turn.id": row.id,
          "approval.id": answer.approval,
          "approval.decision": answer.decision,
          "turn.origin": origin?.turn,
        },
        { parent: trace, start: Number(origin?.ended ?? row.created) },
      )
      .end({ duration_ms: started - Number(origin?.ended ?? row.created) });
    telemetry.log(
      "info",
      "approval.answered",
      {
        ...this.#ids(),
        "turn.id": row.id,
        "approval.id": answer.approval,
        "approval.decision": answer.decision,
      },
      trace,
    );
  }

  /** The model context of a turn whose user message is item `before`. */
  async #context(
    config: AgentSessionConfig,
    turn: string,
    before: number,
    signal: AbortSignal,
  ): Promise<ContextEntry[]> {
    if (this.#summarizer && (this.#compacts?.(config) ?? true)) {
      let topics = false;
      try {
        await this.#shaper.compact(before, this.#summarizer, {
          path: this.#pathTo(turn),
          signal,
          onSummary: (summary) => this.#log("summary.created", turn, summary),
          onThrash: (info) => this.#log("context.over_budget", turn, info),
          onTopics: () => {
            topics = true;
          },
        });
      } catch (e) {
        // A failed summary leaves the context uncompacted; the turn still runs.
        if (signal.aborted) throw e;
        this.#log("compaction.failed", turn, { message: String((e as Error)?.message ?? e) });
      }
      if (topics) await this.#publishTopics(config);
    }
    return this.#shaper.context(before, this.#pathTo(turn));
  }

  /**
   * A turn continuing the session with the user's answer to an approval
   * (statewalker/statewalker-root#214): a denial (or an approval that expired unanswered) is told
   * as the action's result, with the user's message; an allow runs exactly the stored call again
   * through the gate, which re-checks it against the current mode and roles. Then the agent
   * continues the turn (`continues`) once every approval the turn waited on is answered: the
   * approvals still `unanswered` leave this turn waiting on them, and the answer to the last one
   * continues. A block of auto mode's classifier continues only when allowed: its turn already
   * carried on with the refusal.
   */
  async #answerTurn(
    config: AgentSessionConfig,
    turn: string,
    answer: { approval: string; decision: string; message: string | null },
    pending: Pending,
  ): Promise<{ continues: boolean; unanswered: string[] }> {
    const item = this.#rows<ItemRow>(
      "SELECT * FROM items WHERE kind IN ('approval', 'question', 'mode_decision') ORDER BY seq DESC",
    )
      .map(itemOf)
      .find((i) => i.approval === answer.approval && i.stored);
    if (!item?.stored || !item.request) throw codedError("ENOENT", "no such approval");
    const { method, path, target } = item.stored;
    const label = `${method} ${path}${target ? ` ${target}` : ""}`;
    const asked = item.kind === "approval" || item.kind === "question";
    const unanswered = asked ? this.#unanswered(item.turn, turn, answer.approval) : [];
    const result = (output: string, isError: boolean, denied = false) =>
      this.#append(turn, {
        kind: "tool_result",
        approval: answer.approval,
        output,
        isError,
        ...(denied ? { denied: true as const } : {}),
      });
    // Answered before a restart: its result is there, or no one can say what became of it.
    const told = this.#one(
      `SELECT 1 FROM items WHERE turn = ? AND kind = 'tool_result'
        AND json_extract(body, '$.approval') = ?`,
      turn,
      answer.approval,
    );
    const continues = asked || answer.decision === "allow";
    if (told || pending.size) return { continues, unanswered };
    if (this.#one("SELECT 1 FROM turn_actions WHERE turn = ?", turn)) {
      result(`${label}: ${CUT_SHORT}`, true);
      return { continues, unanswered };
    }
    if (answer.decision === "allow" && !REPEATABLE.includes(method))
      this.#sql.exec("INSERT INTO turn_actions VALUES (?)", turn);
    if (method === "agent") {
      // A sub-agent's approval: the answer continued the sub-agent; its outcome is the result.
      try {
        const done = (await this.#runAction(config, callOf(item.stored))) as SubAgentOutcome;
        const more = (done.waiting ?? []).filter((r) => !unanswered.includes(r.id));
        for (const request of more)
          pending.set(request.id, { request, stored: { method, path, target: request.id } });
        if (!more.length && !(done.waiting?.length && unanswered.length))
          result(String(done.output), !!done.isError, answer.decision !== "allow");
      } catch (e) {
        result(String((e as Error)?.message ?? e), true);
      }
      return { continues: asked, unanswered };
    }
    if (answer.decision === "expired") {
      result(`${label}: denied: ${EXPIRED}`, true, true);
      return { continues: asked, unanswered };
    }
    if (answer.decision !== "allow") {
      result(
        `${label}: denied by the user${answer.message ? `: ${answer.message}` : ""}`,
        true,
        true,
      );
      return { continues: asked, unanswered };
    }
    try {
      const done = await this.#runAction(config, callOf(item.stored), turn);
      // What the action added as it ran (an approved run's network requests, limit warnings).
      const added = (done as { items?: unknown } | undefined)?.items;
      if (Array.isArray(added))
        for (const x of added as ItemInput[])
          if (x?.kind === "network_request" || x?.kind === "limit_warning") this.#append(turn, x);
      if (done && typeof done === "object" && "$approval" in done) {
        const request = (done as { $approval: ApprovalRequest }).$approval;
        pending.set(request.id, { request, stored: item.stored });
      } else if (
        (method === "tool" ||
          method === "host" ||
          method === "memory" ||
          method === "tasks" ||
          method === "run") &&
        done &&
        typeof done === "object" &&
        "output" in done
      ) {
        // A tool's answer, as the tool would have answered it (the secrets it used by name).
        const r = done as { output: unknown; isError?: boolean; secrets?: string[] };
        this.#append(turn, {
          kind: "tool_result",
          approval: answer.approval,
          output: String(r.output),
          isError: !!r.isError,
          ...(r.secrets?.length ? { secrets: r.secrets } : {}),
        });
      } else if (method === "limit") result("the user raised the limit: carry on", false);
      else if (method === "db" && done !== null && done !== undefined)
        // A database query's answer: its rows, as the tool would have answered them.
        result(`db ${path}: ${rowsText(done)}`, false);
      else result(`${label}: done`, false);
    } catch (e) {
      result(String((e as Error)?.message ?? e), true);
    }
    return { continues: true, unanswered };
  }

  /**
   * The approvals turn `origin` asked that no answer has continued yet, but `approval` (answered
   * by turn `self`): an answer still queued counts as not yet given, so its own turn continues.
   */
  #unanswered(origin: string, self: string, approval: string): string[] {
    const asked = new Set(
      this.#rows<ItemRow>(
        "SELECT * FROM items WHERE turn = ? AND kind IN ('approval', 'question')",
        origin,
      )
        .map(itemOf)
        .map((i) => String(i.approval ?? ""))
        .filter((id) => id && id !== approval),
    );
    const since = Number(this.#turnRow(origin).created);
    return [...asked].filter(
      (id) =>
        !this.#one(
          `SELECT 1 FROM approval_answers a JOIN agent_turns t ON t.id = a.turn
           WHERE a.approval = ? AND a.turn != ? AND t.created >= ? AND t.status != 'queued'`,
          id,
          self,
          since,
        ),
    );
  }

  #nextSeq(): number {
    return Number(this.#one<{ s: number }>("SELECT MAX(seq) AS s FROM items")?.s ?? 0) + 1;
  }

  /** When the next approval a turn waits on expires, if any does. */
  nextExpiry(): number | undefined {
    const row = this.#one<{ at: number | null }>("SELECT MIN(expires) AS at FROM approval_expiry");
    return row?.at === null || row?.at === undefined ? undefined : Number(row.at);
  }

  /**
   * Continues, as a denial with reason "expired", each turn waiting on an approval no one answered
   * in its time (statewalker/statewalker-root#214): called from the host's alarm. Returns when the
   * next one expires.
   */
  async expire(now: number = Date.now()): Promise<number | undefined> {
    const config = this.config();
    if (!config) return undefined;
    const told: Promise<unknown>[] = [];
    for (const due of this.#rows<{ turn: string; approval: string }>(
      "SELECT turn, approval FROM approval_expiry WHERE expires <= ? ORDER BY expires",
      now,
    )) {
      this.#sql.exec(
        "DELETE FROM approval_expiry WHERE turn = ? AND approval = ?",
        due.turn,
        due.approval,
      );
      const since = this.#one<{ created: number }>(
        "SELECT created FROM agent_turns WHERE id = ?",
        due.turn,
      );
      // Answered meanwhile (its answer turn queued after the turn that asked it): nothing to do.
      const answered = this.#one(
        `SELECT 1 FROM approval_answers a JOIN agent_turns t ON t.id = a.turn
         WHERE a.approval = ? AND t.created >= ?`,
        due.approval,
        Number(since?.created ?? 0),
      );
      if (answered || !since || this.#archived()) continue;
      this.#queueAnswer(config, due.approval, { decision: "expired", message: null });
      told.push(this.#tellParent(config, due.approval, "expired"));
    }
    this.#pump();
    // The parents waiting on these continue too before this returns.
    await Promise.all(told);
    return this.nextExpiry();
  }

  /** Cuts the running turn short, and waits for it to end. */
  async #cut(running: Running, as: "cancelled" | "interrupted"): Promise<void> {
    running.endAs ??= as;
    running.abort.abort(new Error(`EINTR: the turn was ${as}`));
    await running.done;
  }

  // --- the port -------------------------------------------------------------------------------

  /** Leaves the limits a turn's start crossed the warning share of, as items of that turn. */
  warn(turn: string, warnings: LimitWarningView[]): void {
    this.#turnRow(turn);
    for (const warning of warnings) this.#append(turn, { kind: "limit_warning", warning });
  }

  async start(config: AgentSessionConfig): Promise<void> {
    if (this.config()) throw codedError("EINVAL", `agent session ${config.id} already started`);
    this.#sql.exec("INSERT INTO agent_config VALUES ('config', ?)", JSON.stringify(config));
    this.#logTelemetry("session.started", undefined, {});
  }

  async send(message: AgentMessage): Promise<Omit<MessageAccepted, "stream_url">> {
    const config = this.#started();
    if (this.#archived()) throw codedError("EBUSY", "the agent session is archived");
    const offset = this.#offset();
    if (message.after_turn !== undefined) await this.#chain(config, String(message.after_turn));
    // UHP's rule (statewalker/statewalker-root#139): new input passes over the pending questions.
    const voided = message.void_approvals ? await this.#voidPending(config) : [];
    const said = voided.length ? { voided_approvals: voided } : {};
    const running = this.#running;
    if (message.delivery === "steer" && running && !running.endAs) {
      // The model can't change mid-turn: a steer's model is ignored.
      const ignored = [...message.ignored, ...(message.model ? ["model"] : [])];
      const steer: Steer = { id: `st-${crypto.randomUUID()}`, text: message.content };
      running.steers.push(steer);
      this.#log("turn.steered", running.id, { steer: steer.id, content: steer.text });
      for (const listener of running.listeners) listener(steer);
      return {
        turn_id: running.id,
        session_id: config.id,
        delivery: "steer",
        offset,
        ...(ignored.length ? { ignored } : {}),
        ...said,
      };
    }
    // `steer` with no running turn acts as `next`.
    const delivery: Delivery = message.delivery === "interrupt" ? "interrupt" : "next";
    const id = this.#queue(
      config,
      {
        content: message.content,
        delivery,
        ...(message.model ? { model: message.model } : {}),
        ignored: message.ignored,
      },
      delivery === "interrupt",
    );
    if (message.origin === "agent")
      this.#sql.exec("INSERT OR IGNORE INTO agent_origin_turns VALUES (?)", id);
    if (delivery === "interrupt" && running) void this.#cut(running, "interrupted");
    else this.#pump();
    return {
      turn_id: id,
      session_id: config.id,
      delivery,
      offset,
      ...(message.ignored.length ? { ignored: message.ignored } : {}),
      ...said,
    };
  }

  /**
   * Cancels the approvals the active path's waiting turns still wait on (asked in those turns or,
   * for an answer turn left waiting on the rest, in the turn that asked them), as a rewind does.
   */
  async #voidPending(config: AgentSessionConfig): Promise<string[]> {
    const path = this.#pathTo(this.#head());
    const ids = new Set<string>();
    for (const row of this.#rows<{ stop_reason: string | null }>(
      "SELECT stop_reason FROM agent_turns WHERE status = 'waiting' AND id IN (SELECT value FROM json_each(?))",
      JSON.stringify(path),
    ))
      for (const id of (JSON.parse(row.stop_reason ?? "{}") as StopReason).approval_ids ?? [])
        if (this.#pendingOnPath(id, path)) ids.add(id);
    if (!ids.size) return [];
    const asked = this.#rows<{ turn: string }>(
      `SELECT DISTINCT turn FROM items WHERE kind IN ('approval', 'question')
        AND json_extract(body, '$.approval') IN (SELECT value FROM json_each(?))
        AND turn IN (SELECT value FROM json_each(?))`,
      JSON.stringify([...ids]),
      JSON.stringify(path),
    ).map((r) => String(r.turn));
    return this.#cancelPending(config, asked);
  }

  /**
   * Chains the next message on `turn` (statewalker/statewalker-root#159): nothing to do when it is
   * the latest turn (the last queued, else the running one, else the head); otherwise the head
   * moves there first, an implicit rewind that reverts no file, refused (EBUSY) while a turn runs
   * or waits in the queue. The next turn starts with an item saying so.
   */
  async #chain(config: AgentSessionConfig, turn: string): Promise<void> {
    const queued = this.#rows<TurnRow>(
      "SELECT * FROM agent_turns WHERE status = 'queued' ORDER BY pos, created",
    );
    const latest = queued.at(-1)?.id ?? this.#running?.id ?? this.#head();
    if (turn === latest) return;
    const row = this.#treeTurn(turn);
    if (row.id === this.#head() && !queued.length && !this.#running) return;
    await this.#move(config, row.id, { cancelRunning: false, rewind: true, reason: "chained" });
  }

  /** Queues the turn that continues the session with the user's answer to an approval. */
  async answer(approval: string, answer: ApprovalAnswer): Promise<AnswerAccepted> {
    const config = this.#started();
    if (this.#archived()) throw codedError("EBUSY", "the agent session is archived");
    const offset = this.#offset();
    // An approval a turn waits on, or a block of auto mode's classifier (a retry).
    const known = this.#rows<ItemRow>(
      "SELECT * FROM items WHERE kind IN ('approval', 'question', 'mode_decision')",
    )
      .map(itemOf)
      .some((i) => i.approval === approval && i.stored);
    if (!known) throw codedError("ENOENT", "no such approval");
    // Only an approval of a turn on the active path, run here: a rewind cancelled the others, and
    // a fork copies no pending approval (statewalker/statewalker-root#190).
    const of = this.#one<{ turn: string; origin: string | null }>(
      `SELECT i.turn, t.origin FROM items i JOIN agent_turns t ON t.id = i.turn
        WHERE i.kind IN ('approval', 'question', 'mode_decision') AND json_extract(i.body, '$.approval') = ?
        ORDER BY i.seq DESC LIMIT 1`,
      approval,
    );
    if (
      !of ||
      (of.origin ?? "run") !== "run" ||
      !this.#pendingOnPath(approval, this.#pathTo(this.#head()))
    )
      throw codedError("EINVAL", "the approval was cancelled: its turn is not on the active path");
    // Expired by the alarm while the User DO's answer was on its way: that expiry already
    // continued the turn, so the late answer continues nothing more.
    const asked = this.#one<{ turn: string }>(
      `SELECT turn FROM items WHERE kind IN ('approval', 'question') AND json_extract(body, '$.approval') = ?
       ORDER BY seq DESC LIMIT 1`,
      approval,
    );
    const expired = asked
      ? this.#one<{ turn: string }>(
          `SELECT a.turn FROM approval_answers a JOIN agent_turns t ON t.id = a.turn
           WHERE a.approval = ? AND a.decision = 'expired' AND t.created >= ?`,
          approval,
          Number(this.#turnRow(asked.turn).created),
        )
      : undefined;
    if (expired) return { turn_id: expired.turn, session_id: config.id, delivery: "next", offset };
    const id = this.#queueAnswer(config, approval, {
      decision: answer.decision,
      message: answer.message ?? null,
    });
    this.#pump();
    const continued = await this.#tellParent(config, approval, answer.decision);
    return {
      turn_id: id,
      session_id: config.id,
      delivery: "next",
      offset,
      ...(continued.length ? { continued } : {}),
    };
  }

  /** Tells the parent an approval was answered here; the turns that continue up the tree. */
  async #tellParent(
    config: AgentSessionConfig,
    approval: string,
    decision: AnswerDecision,
  ): Promise<Omit<MessageAccepted, "stream_url">[]> {
    if (!config.parent || config.parent === config.id || !this.#subAgentAnswered) return [];
    // The answer is committed here: a parent briefly unreachable is asked again.
    for (let attempt = 1; ; attempt++)
      try {
        return await this.#subAgentAnswered(config, approval, decision);
      } catch {
        // The parent is gone or archived: the sub-agent's answer still continued the sub-agent.
        if (attempt >= 3) return [];
      }
  }

  /**
   * A sub-agent's approval was answered (or expired) in the sub-agent: when a turn of this session
   * on the active path waits on it through `agent.start`, an answer turn continues this session
   * with the sub-agent's outcome, and the parent is told in turn (statewalker/statewalker-ai#88).
   * Answers the turns that continue, this session's first; none when nothing here waits on it.
   */
  async subAgentAnswered(
    approval: string,
    decision: AnswerDecision,
  ): Promise<Omit<MessageAccepted, "stream_url">[]> {
    const config = this.config();
    if (!config || this.#archived()) return [];
    const asked = this.#one<{ turn: string }>(
      `SELECT i.turn FROM items i JOIN agent_turns t ON t.id = i.turn
        WHERE i.kind IN ('approval', 'question') AND json_extract(i.body, '$.approval') = ?
          AND json_extract(i.body, '$.stored.method') = 'agent' AND COALESCE(t.origin, 'run') = 'run'
        ORDER BY i.seq DESC LIMIT 1`,
      approval,
    );
    if (!asked || !this.#pendingOnPath(approval, this.#pathTo(this.#head()))) return [];
    if (this.#answeredSince(approval, Number(this.#turnRow(asked.turn).created))) return [];
    const offset = this.#offset();
    const id = this.#queueAnswer(config, approval, { decision, message: null });
    this.#pump();
    return [
      { turn_id: id, session_id: config.id, delivery: "next", offset },
      ...(await this.#tellParent(config, approval, decision)),
    ];
  }

  /**
   * The turn that continued this session with the answer to an approval, once it has ended: what
   * a parent waiting on it through `agent.start` reports (statewalker/statewalker-ai#88).
   */
  async answerTurn(approval: string): Promise<TurnView> {
    this.#started();
    const row = this.#one<{ turn: string }>(
      `SELECT a.turn FROM approval_answers a JOIN agent_turns t ON t.id = a.turn
        WHERE a.approval = ? ORDER BY t.created DESC, t.rowid DESC LIMIT 1`,
      approval,
    );
    if (!row) throw codedError("ENOENT", "no answer to that approval");
    return this.waitTurn(row.turn);
  }

  /** Queues the turn that continues the session with an answer (`expired`: no one answered). */
  #queueAnswer(
    config: AgentSessionConfig,
    approval: string,
    answer: { decision: string; message: string | null },
  ): string {
    const said =
      answer.decision === "allow"
        ? "allowed"
        : answer.decision === "expired"
          ? "expired"
          : "denied";
    // The answer is stored before the turn is logged, so its queued event names the approval.
    return this.#queue(
      config,
      { content: `${said}: ${approval}`, delivery: "next", ignored: [] },
      false,
      (turn) =>
        this.#sql.exec(
          "INSERT INTO approval_answers VALUES (?, ?, ?, ?)",
          turn,
          approval,
          answer.decision,
          answer.message,
        ),
    );
  }

  /**
   * Keeps one decision of auto mode (statewalker/statewalker-root#137) as an item of the running
   * turn (or the latest one), told by the gate while the turn's file call waits on it. A denial
   * that made an unattended session fall back stops the running turn.
   */
  async gateDecision(decision: GateDecisionInput): Promise<void> {
    this.#started();
    const running = this.#running;
    const turn =
      running?.id ??
      this.#one<{ id: string }>("SELECT id FROM agent_turns ORDER BY created DESC LIMIT 1")?.id;
    if (!turn) return;
    const { stored, stop, ...rest } = decision;
    this.#append(turn, {
      kind: "mode_decision",
      ...rest,
      ...(stored ? { stored: storedOf(stored) } : {}),
    });
    if (stop && running && !running.endAs) {
      running.endReason = stop;
      // Not awaited: the turn's file call is waiting on this very decision.
      void this.#cut(running, "cancelled");
    }
  }

  /**
   * What auto mode's risk classifier may be shown of the session: the user's messages and the
   * agent's tool calls, the latest ones. Tool results and every other item never leave here for it.
   */
  async classifierItems(): Promise<
    { kind: string; role?: string; text?: string; name?: string; args?: unknown }[]
  > {
    this.#started();
    return (
      this.#rows<ItemRow>(
        `SELECT * FROM items WHERE kind IN ('message', 'tool_call')
          AND turn IN (SELECT value FROM json_each(?)) ORDER BY seq DESC LIMIT 200`,
        JSON.stringify(this.#pathTo(this.#head())),
      )
        .map(itemOf)
        .reverse()
        // A remote harness's items are untrusted output: never shown (statewalker/statewalker-root#144).
        .filter((i) => !i.external)
        // The user's own messages only: a message another agent wrote (a sub-agent's task) may carry
        // text that agent read, so it is never shown as the user's.
        .filter((i) => i.kind === "tool_call" || (i.role === "user" && i.origin !== "agent"))
        .map((i) =>
          i.kind === "message"
            ? { kind: i.kind, role: i.role, text: i.text }
            : { kind: i.kind, name: i.name, args: i.args },
        )
    );
  }

  /**
   * Posts the approvals a sub-agent's turn waits on to this session's events stream, as the root
   * of its tree (statewalker/statewalker-root#126): whoever follows the root sees every approval
   * of the tree. Told by the sub-agent's DO.
   */
  async subAgentApprovals(session: string, requests: ApprovalRequest[]): Promise<void> {
    this.#started();
    this.#log("approval.requested", undefined, { session, approvals: requests });
  }

  async turn(turnId: string): Promise<TurnView> {
    this.#started();
    return this.#view(this.#turnRow(turnId));
  }

  /** Waits for a turn to end, and returns it. */
  async waitTurn(turnId: string): Promise<TurnView> {
    for (;;) {
      const row = this.#turnRow(turnId);
      if (TERMINAL.includes(row.status)) return this.#view(row);
      await this.#next(MAX_WAIT_MS);
    }
  }

  async cancel(turnId: string): Promise<TurnView> {
    this.#started();
    const row = this.#turnRow(turnId);
    if (row.status === "queued") this.#finish(row.id, "cancelled", { type: "cancelled" });
    else if (this.#running?.id === row.id) await this.#cut(this.#running, "cancelled");
    else throw codedError("EBUSY", `the turn has already ended (${row.status})`);
    return this.#view(this.#turnRow(turnId));
  }

  async items(query: ItemsQuery = {}): Promise<ItemsPage> {
    this.#started();
    const limit = pageSize(query.limit, 100);
    const order = query.order ?? "asc";
    if (order !== "asc" && order !== "desc") throw codedError("EINVAL", "order is asc or desc");
    const types = query.types ?? [];
    if (!Array.isArray(types) || types.some((t) => !KINDS.includes(t)))
      throw codedError("EINVAL", `types are among ${KINDS.join(", ")}`);
    const seqOf = (id: string) => {
      const row = this.#one<{ seq: number }>("SELECT seq FROM items WHERE id = ?", String(id));
      if (!row) throw codedError("EINVAL", `no item '${id}' in this session`);
      return Number(row.seq);
    };
    const where: string[] = [];
    const args: unknown[] = [];
    // `after` and `before` follow the listing's order.
    if (query.after) {
      where.push(order === "asc" ? "seq > ?" : "seq < ?");
      args.push(seqOf(query.after));
    }
    if (query.before) {
      where.push(order === "asc" ? "seq < ?" : "seq > ?");
      args.push(seqOf(query.before));
    }
    if (types.length) {
      where.push(`kind IN (${types.map(() => "?").join(", ")})`);
      args.push(...types);
    }
    // The active path by default; a branch's path (to one of its turns), or every item.
    const all = query.all === true || (query.all as unknown) === "true";
    if (!all) {
      let path: string[];
      if (query.branch !== undefined && query.branch !== null && query.branch !== "") {
        const row = this.#one<{ id: string }>(
          "SELECT id FROM agent_turns WHERE id = ? AND started IS NOT NULL",
          String(query.branch),
        );
        if (!row) throw codedError("EINVAL", `no turn '${query.branch}' in this session's tree`);
        path = this.#pathTo(String(row.id));
      } else path = this.#pathTo(this.#head());
      where.push("turn IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(path));
    }
    const rows = this.#rows<ItemRow>(
      `SELECT * FROM items ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY seq ${order === "asc" ? "ASC" : "DESC"} LIMIT ?`,
      ...args,
      limit + 1,
    );
    const items = rows.slice(0, limit).map(itemOf);
    return {
      items,
      has_more: rows.length > limit,
      ...(items.length ? { first_id: items[0]?.id, last_id: items[items.length - 1]?.id } : {}),
    };
  }

  async item(itemId: string): Promise<Item> {
    this.#started();
    const row = this.#one<ItemRow>("SELECT * FROM items WHERE id = ?", String(itemId));
    if (!row) throw codedError("ENOENT", "no such item");
    return itemOf(row);
  }

  /** Resolves on the next logged event (with `partial`, on more of an answer too), or after `ms`. */
  #next(ms: number, partial = false): Promise<void> {
    return new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.#waiters.delete(wake);
        this.#partialWaiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.#waiters.add(wake);
      if (partial) this.#partialWaiters.add(wake);
    });
  }

  async events(query: EventsQuery = {}): Promise<EventsPage> {
    this.#started();
    const since = query.since === undefined ? 0 : Number(query.since);
    if (!Number.isInteger(since) || since < 0)
      throw codedError("EINVAL", "since must be an event's offset");
    const limit = pageSize(query.limit, 100);
    const wait = Math.min(Math.max(Number(query.wait ?? 0) || 0, 0), MAX_WAIT_MS);
    const read = () =>
      this.#rows<EventRow>("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?", since, limit);
    const cursor = query.partial === undefined ? undefined : String(query.partial);
    const more = () => (cursor === undefined ? undefined : this.#partialAfter(cursor));
    let rows = read();
    if (!rows.length && wait > 0 && !more()) {
      await this.#next(wait, cursor !== undefined);
      // The session may have been purged meanwhile.
      if (!this.config()) throw codedError("ENOENT", "no such agent session");
      rows = read();
    }
    const events = rows.map(eventOf);
    const offset = events.length ? (events[events.length - 1]?.seq ?? since) : since;
    const upToDate = offset >= this.#offset();
    // The answer being written comes after everything logged.
    const partial = upToDate ? more() : undefined;
    return { events, offset, up_to_date: upToDate, ...(partial ? { partial } : {}) };
  }

  async status(): Promise<SessionStatus> {
    this.#started();
    if (this.#one("SELECT id FROM agent_turns WHERE status IN ('running', 'queued') LIMIT 1"))
      return "running";
    // As its head stands (statewalker/statewalker-root#190): waiting while the head waits on
    // approvals (an answer continues it). A copied head is history: nothing to answer or fix here.
    const head = this.#head();
    const last = head
      ? this.#one<{ status: string; origin: string | null; stop_reason: string | null }>(
          "SELECT status, origin, stop_reason FROM agent_turns WHERE id = ?",
          head,
        )
      : undefined;
    if (!last || (last.origin ?? "run") !== "run") return "idle";
    if (last.status === "waiting") {
      // Unless a rewind cancelled what it waits on, and a branch switch came back to it.
      const ids = (JSON.parse(last.stop_reason ?? "{}") as StopReason).approval_ids ?? [];
      const path = this.#pathTo(head);
      return !ids.length || ids.some((id) => this.#pendingOnPath(id, path)) ? "waiting" : "idle";
    }
    return last.status === "failed" ? "error" : "idle";
  }

  async archive(): Promise<void> {
    this.#started();
    if (this.#archived()) return;
    this.#sql.exec("INSERT INTO agent_config VALUES ('archived', ?)", String(Date.now()));
    for (const row of this.#rows<TurnRow>("SELECT * FROM agent_turns WHERE status = 'queued'"))
      this.#finish(row.id, "cancelled", { type: "cancelled" });
    if (this.#running) await this.#cut(this.#running, "cancelled");
    this.#log("session.archived", undefined, { id: this.config()?.id });
  }

  // --- the turn tree (statewalker/statewalker-root#190) -----------------------------------------

  /** Records a sub-agent session a turn started: a rewind of the turn stops it. */
  async childStarted(turn: string, session: string): Promise<void> {
    this.#turnRow(turn);
    this.#sql.exec("INSERT OR IGNORE INTO turn_children VALUES (?, ?)", turn, String(session));
  }

  /**
   * Moves the head to the end of `to_turn` (null: before the first turn), or before `before_turn`.
   * A running or queued turn refuses it (EBUSY) unless `cancel_running`, which cancels them first.
   */
  async rewind(req: RewindRequest): Promise<RewindResult> {
    const config = this.#started();
    const r = (req ?? {}) as RewindRequest;
    this.#canRevert(r.revert_files === true);
    const to = r.to_turn !== undefined;
    const before = r.before_turn !== undefined && r.before_turn !== null;
    if (to === before) throw codedError("EINVAL", "a rewind names to_turn or before_turn");
    const target = before
      ? (this.#treeTurn(String(r.before_turn)).parent_turn ?? null)
      : r.to_turn === null || r.to_turn === ""
        ? null
        : this.#treeTurn(String(r.to_turn)).id;
    return this.#move(config, target, {
      cancelRunning: r.cancel_running === true,
      rewind: true,
      revertFiles: r.revert_files === true,
    });
  }

  /** Switches branch: the head moves to `turn` (null: before the first turn); nothing runs. */
  async setHead(turn: string | null): Promise<RewindResult> {
    const config = this.#started();
    const target =
      turn === null || turn === undefined || turn === "" ? null : this.#treeTurn(turn).id;
    return this.#move(config, target, { cancelRunning: false, rewind: false });
  }

  /** Edits a turn's message: a rewind before it, then the edited message as a sibling turn. */
  async edit(
    turnId: string,
    req: EditRequest,
  ): Promise<Omit<MessageAccepted, "stream_url"> & { rewind: RewindResult }> {
    const content = (req as { content?: unknown } | undefined)?.content;
    if (typeof content !== "string" || !content)
      throw codedError("EINVAL", "content must be a non-empty string");
    return this.#again(turnId, content, req.model, !!req.revert_files);
  }

  /** Runs a turn's message again (on `model`, if given): a rewind before it, then a sibling turn. */
  async regenerate(
    turnId: string,
    req: RegenerateRequest = {},
  ): Promise<Omit<MessageAccepted, "stream_url"> & { rewind: RewindResult }> {
    return this.#again(turnId, undefined, req.model, !!req.revert_files);
  }

  async #again(
    turnId: string,
    content: string | undefined,
    model: string | undefined,
    revertFiles: boolean,
  ): Promise<Omit<MessageAccepted, "stream_url"> & { rewind: RewindResult }> {
    const config = this.#started();
    this.#canRevert(revertFiles);
    const row = this.#treeTurn(turnId);
    if (this.#one("SELECT 1 FROM approval_answers WHERE turn = ?", row.id))
      throw codedError("EINVAL", "an answer turn has no message of its own");
    const byAgent = !!this.#one("SELECT 1 FROM agent_origin_turns WHERE turn = ?", row.id);
    const rewind = await this.#move(config, row.parent_turn ?? null, {
      cancelRunning: false,
      rewind: true,
      revertFiles,
    });
    const asked = model ?? row.model_requested ?? undefined;
    const accepted = await this.send({
      content: content ?? row.content,
      delivery: "next",
      ...(asked ? { model: asked } : {}),
      ignored: [],
      ...(byAgent ? { origin: "agent" as const } : {}),
    });
    return { ...accepted, rewind };
  }

  /**
   * Moves the head to `target`: the turns of the old path left off the new one are rewound. Their
   * pending approvals are cancelled; their sub-agents and their memory, database and outside
   * effects are listed; the next turn starts with an item telling the model.
   */
  async #move(
    config: AgentSessionConfig,
    target: string | null,
    options: { cancelRunning: boolean; rewind: boolean; reason?: "chained"; revertFiles?: boolean },
  ): Promise<RewindResult> {
    if (this.#archived()) throw codedError("EBUSY", "the agent session is archived");
    if (this.#moving) throw codedError("EBUSY", "the session's head is already moving");
    const busy = this.#rows<TurnRow>(
      "SELECT * FROM agent_turns WHERE status IN ('running', 'queued') ORDER BY pos, created",
    );
    if (busy.length && !options.cancelRunning)
      throw codedError("EBUSY", "a turn is running or queued: cancel it, or pass cancel_running");
    this.#moving = true;
    try {
      const cancelled: string[] = [];
      const known = new Set(busy.map((b) => b.id));
      const cancelQueued = (only?: (row: TurnRow) => boolean) => {
        for (const row of this.#rows<TurnRow>(
          "SELECT * FROM agent_turns WHERE status = 'queued' ORDER BY pos, created",
        ))
          if (!only || only(row)) {
            this.#finish(row.id, "cancelled", { type: "cancelled" });
            cancelled.push(row.id);
          }
      };
      cancelQueued((row) => known.has(row.id));
      const running = this.#running;
      if (running) {
        cancelled.unshift(running.id);
        await this.#cut(running, "cancelled");
      }
      // The steering the cut turn had not taken was queued as it ended: cancelled too. A message
      // sent meanwhile runs after the move.
      cancelQueued((row) => known.has(row.id) || row.delivery === "steer");
      const previous = this.#head();
      const path = new Set(this.#pathTo(target));
      const rewound = this.#pathTo(previous).filter((id) => !path.has(id));
      // A revert still waiting on its approval no longer stands once the head moves again.
      await this.#cancelReverts(config);
      // The files first: a revert that fails leaves the head where it was.
      const files = options.revertFiles
        ? await this.#revert(config, rewound, this.#children(rewound))
        : undefined;
      const result: RewindResult = {
        head: target,
        previous,
        rewound,
        cancelled_turns: cancelled,
        cancelled_approvals: await this.#cancelPending(config, rewound),
        stopped_children: this.#children(rewound),
        ...this.#effects(rewound),
        ...(files ? { files } : {}),
      };
      this.#setHead(target);
      this.#note(previous, target, rewound, path, options.reason);
      await this.#publishTopics(config);
      if (options.rewind) this.#log("session.rewound", undefined, result);
      this.#log("session.head_changed", undefined, { head: target, previous });
      return result;
    } finally {
      this.#moving = false;
      this.#pump();
    }
  }

  /** A revert of files needs the gate's revert (#191). */
  #canRevert(revert: boolean): void {
    if (revert && !this.#revertFiles) throw codedError("ENOSYS", "this host cannot revert files");
  }

  /**
   * Reverts the files some turns and their sub-agents changed, at the gate. A revert the mode asks
   * about is recorded as an approval at the user's User DO, and runs when it is allowed.
   */
  async #revert(
    config: AgentSessionConfig,
    turns: string[],
    children: string[],
  ): Promise<FilesRevertResult> {
    const empty: FilesRevertResult = { reverted: [], conflicts: [], unavailable: [] };
    if (!turns.length || !this.#revertFiles) return empty;
    const done = await this.#revertFiles(config, { turns, children });
    const { approval, ...rest } = done;
    if (!approval) return { ...empty, ...rest };
    await this.#recordApprovals(config, [approval]);
    this.#sql.exec(
      "INSERT OR REPLACE INTO revert_approvals VALUES (?, ?, ?)",
      approval.id,
      JSON.stringify({ turns, children }),
      Date.now(),
    );
    return { ...empty, ...rest, approval: approval.id };
  }

  /** Cancels the reverts still waiting on their approvals, at the user's User DO too. */
  async #cancelReverts(config: AgentSessionConfig): Promise<void> {
    const ids = this.#rows<{ approval: string }>("SELECT approval FROM revert_approvals").map((r) =>
      String(r.approval),
    );
    if (!ids.length) return;
    this.#sql.exec("DELETE FROM revert_approvals");
    try {
      await this.#cancelApprovals?.(config, ids);
    } catch {
      // Answering them is refused here anyway.
    }
  }

  /** The answer to a revert's approval: an allow reverts the files now (the gate re-checks). */
  async answerRevert(approval: string, answer: ApprovalAnswer): Promise<RevertAnswered> {
    const config = this.#started();
    if (this.#archived()) throw codedError("EBUSY", "the agent session is archived");
    const row = this.#one<{ scope: string }>(
      "SELECT scope FROM revert_approvals WHERE approval = ?",
      approval,
    );
    if (!row) throw codedError("EINVAL", "the revert was cancelled: the head moved since");
    this.#sql.exec("DELETE FROM revert_approvals WHERE approval = ?", approval);
    const scope = JSON.parse(String(row.scope)) as { turns: string[]; children: string[] };
    let files: FilesRevertResult;
    if (answer.decision !== "allow")
      files = {
        reverted: [],
        conflicts: [],
        unavailable: [],
        refused: `denied by the user${answer.message ? `: ${answer.message}` : ""}`,
      };
    else files = await this.#revert(config, scope.turns, scope.children);
    this.#log("session.files_reverted", undefined, { approval, ...files });
    return { files };
  }

  /** Cancels the approvals rewound turns wait on: they expire no more, and their User DO is told. */
  async #cancelPending(config: AgentSessionConfig, turns: string[]): Promise<string[]> {
    if (!turns.length) return [];
    const ids: string[] = [];
    const delegated = new Map<string, string[]>();
    for (const item of this.#rows<ItemRow>(
      `SELECT * FROM items WHERE kind IN ('approval', 'question') AND turn IN (SELECT value FROM json_each(?))
        ORDER BY seq`,
      JSON.stringify(turns),
    ).map(itemOf)) {
      const since = Number(this.#turnRow(item.turn).created);
      const answered = this.#one(
        `SELECT 1 FROM approval_answers a JOIN agent_turns t ON t.id = a.turn
          WHERE a.approval = ? AND t.created >= ? AND t.status NOT IN ('queued', 'cancelled')`,
        String(item.approval),
        since,
      );
      if (answered || !item.approval) continue;
      this.#sql.exec(
        "INSERT OR IGNORE INTO cancelled_approvals VALUES (?, ?)",
        item.turn,
        item.approval,
      );
      if (!ids.includes(item.approval)) ids.push(item.approval);
      // A sub-agent's approval is cancelled at the sub-agent's User DO entry too.
      if (item.stored?.method === "agent") {
        const of = delegated.get(item.stored.path) ?? [];
        if (!of.includes(item.approval)) of.push(item.approval);
        delegated.set(item.stored.path, of);
      }
    }
    this.#sql.exec(
      "DELETE FROM approval_expiry WHERE turn IN (SELECT value FROM json_each(?))",
      JSON.stringify(turns),
    );
    if (ids.length)
      try {
        await this.#cancelApprovals?.(config, ids);
        for (const [session, of] of delegated)
          await this.#cancelApprovals?.({ ...config, id: session }, of);
      } catch {
        // The User DO is told what it can be: an answer to these is refused here anyway.
      }
    return ids;
  }

  #children(turns: string[]): string[] {
    return this.#rows<{ session: string }>(
      "SELECT session FROM turn_children WHERE turn IN (SELECT value FROM json_each(?))",
      JSON.stringify(turns),
    ).map((r) => String(r.session));
  }

  /** The memory, database and outside effects of some turns' tool calls (those that did not fail). */
  #effects(
    turns: string[],
  ): Pick<RewindResult, "memory_writes" | "database_changes" | "irreversible_effects"> {
    const out: Pick<RewindResult, "memory_writes" | "database_changes" | "irreversible_effects"> = {
      memory_writes: [],
      database_changes: [],
      irreversible_effects: [],
    };
    if (!turns.length || !this.#effectOf) return out;
    for (const item of this.#rows<ItemRow>(
      `SELECT * FROM items WHERE kind = 'tool_call' AND turn IN (SELECT value FROM json_each(?))
        ORDER BY seq`,
      JSON.stringify(turns),
    ).map(itemOf)) {
      const kind = this.#effectOf(item);
      if (!kind) continue;
      // A call that failed changed nothing.
      const failed =
        item.callId &&
        this.#one(
          `SELECT 1 FROM items WHERE turn = ? AND kind = 'tool_result'
            AND json_extract(body, '$.callId') = ? AND json_extract(body, '$.isError') = 1`,
          item.turn,
          item.callId,
        );
      if (failed) continue;
      const effect: TurnEffect = {
        turn: item.turn,
        item: item.id,
        name: String(item.name ?? ""),
        ...(item.args !== undefined ? { args: item.args } : {}),
      };
      if (kind === "memory") out.memory_writes.push(effect);
      else if (kind === "database") out.database_changes.push(effect);
      else out.irreversible_effects.push(effect);
    }
    return out;
  }

  /**
   * Keeps (or updates) the item the next turn starts with: where the head was before the first
   * move since the last turn, where it is, and the turns set aside meanwhile.
   */
  #note(
    previous: string | null,
    head: string | null,
    rewound: string[],
    path: Set<string>,
    reason?: "chained",
  ): void {
    const kept = this.#one<{ value: string }>(
      "SELECT value FROM agent_config WHERE key = ?",
      REWIND_NOTE,
    );
    const before = kept ? (JSON.parse(String(kept.value)) as ItemInput).rewind : undefined;
    const from = before ? before.previous : previous;
    const turns = [...new Set([...(before?.turns ?? []), ...rewound])].filter((t) => !path.has(t));
    if (from === head && !turns.length) {
      this.#sql.exec("DELETE FROM agent_config WHERE key = ?", REWIND_NOTE);
      return;
    }
    const effects = this.#effects(turns);
    const named = (list: TurnEffect[]) => [...new Set(list.map((e) => e.name))].join(", ");
    const kept_ = [
      effects.memory_writes.length ? `memory writes (${named(effects.memory_writes)})` : "",
      effects.database_changes.length
        ? `database changes (${named(effects.database_changes)})`
        : "",
      effects.irreversible_effects.length
        ? `outside effects (${named(effects.irreversible_effects)})`
        : "",
    ].filter(Boolean);
    const setAside =
      `${turns.length} later turn${turns.length === 1 ? "" : "s"} ` +
      "of it were set aside and are no longer part of it.";
    const text = [
      reason === "chained"
        ? `head moved: chained on an earlier response. ${setAside}`
        : `The conversation was rewound: ${setAside}`,
      kept_.length ? `Their effects stay as they are, not reverted: ${kept_.join("; ")}.` : "",
    ]
      .filter(Boolean)
      .join(" ");
    const note: ItemInput = {
      kind: "rewind",
      text,
      rewind: { previous: from, head, turns, ...(reason ? { reason } : {}) },
    };
    this.#sql.exec(
      "INSERT OR REPLACE INTO agent_config VALUES (?, ?)",
      REWIND_NOTE,
      JSON.stringify(note),
    );
  }

  /** The session's tree: every turn that ran, the active path marked. */
  async branches(): Promise<BranchesView> {
    this.#started();
    const head = this.#head();
    const active = new Set(this.#pathTo(head));
    const rows = this.#rows<TurnRow>(
      "SELECT * FROM agent_turns WHERE started IS NOT NULL ORDER BY started, rowid",
    );
    const parents = new Set(rows.map((r) => r.parent_turn).filter(Boolean));
    const turns = rows.map((row): BranchTurn => {
      const message = this.#one<ItemRow>(
        "SELECT * FROM items WHERE turn = ? AND kind = 'message' ORDER BY seq LIMIT 1",
        row.id,
      );
      const text = message ? itemOf(message).text : undefined;
      return {
        id: row.id,
        parent_turn: row.parent_turn ?? null,
        origin: (row.origin ?? "run") as TurnOrigin,
        status: row.status,
        created: Number(row.created),
        active: active.has(row.id),
        ...(text ? { text: text.length > 200 ? `${text.slice(0, 200)}…` : text } : {}),
      };
    });
    return { head, turns, leaves: rows.filter((r) => !parents.has(r.id)).map((r) => r.id) };
  }

  // --- the table of contents and session search (statewalker/statewalker-root#174) -------------

  /** The path a query names: the active path, a branch's (the path to one of its turns), or all. */
  #scopeOf(query: { branch?: string | null; all?: boolean | string }): TopicScope {
    if (query.all === true || query.all === "true") return { all: true };
    if (query.branch !== undefined && query.branch !== null && query.branch !== "") {
      const row = this.#one<{ id: string }>(
        "SELECT id FROM agent_turns WHERE id = ? AND started IS NOT NULL",
        String(query.branch),
      );
      if (!row) throw codedError("EINVAL", `no turn '${query.branch}' in this session's tree`);
      return { path: this.#pathTo(String(row.id)) };
    }
    return { path: this.#pathTo(this.#head()) };
  }

  /** The session's table of contents: on the active path, a branch's, or every branch's. */
  async topics(query: TopicsQuery = {}): Promise<{ topics: Topic[] }> {
    this.#started();
    return { topics: this.#topics.list(this.#scopeOf(query ?? {})) };
  }

  /** Tells the host the topic titles on the active path, when they changed since it was told. */
  async #publishTopics(config: AgentSessionConfig): Promise<void> {
    if (!this.#onTopics) return;
    const titles = this.#topics.list({ path: this.#pathTo(this.#head()) }).map((t) => t.title);
    const text = JSON.stringify(titles);
    const told = this.#one<{ value: string }>(
      "SELECT value FROM agent_config WHERE key = ?",
      TOPIC_TITLES,
    );
    if ((told?.value ?? "[]") === text) return;
    try {
      await this.#onTopics(config, titles);
      this.#sql.exec("INSERT OR REPLACE INTO agent_config VALUES (?, ?)", TOPIC_TITLES, text);
    } catch (e) {
      // The index catches up the next time the titles change; the session goes on.
      console.warn(`topics of ${config.id}: ${String((e as Error)?.message ?? e)}`);
    }
  }

  /** When a turn ran: its start (its creation if it never started). */
  #turnTimes(turns: string[]): Map<string, number> {
    return new Map(
      this.#rows<{ id: string; started: number | null; created: number }>(
        "SELECT id, started, created FROM agent_turns WHERE id IN (SELECT value FROM json_each(?))",
        JSON.stringify([...new Set(turns)]),
      ).map((r) => [String(r.id), Number(r.started ?? r.created)]),
    );
  }

  /**
   * This session's part of a session search: its topics, then its items (messages, tool calls
   * and results), on the active path, a branch's or every branch's, up to `limit` hits.
   */
  async scan(query: SessionScanQuery): Promise<{ hits: SessionScanHit[] }> {
    this.#started();
    const q = (query ?? {}) as SessionScanQuery;
    const test = matcher(q.query, q.regex === true);
    const scope = this.#scopeOf(q);
    const path = "path" in scope ? scope.path : undefined;
    const limit = Math.max(1, Math.min(100, Number(q.limit) || 20));
    const hits: SessionScanHit[] = [];
    if (q.topics) {
      const topics = this.#topics.list(scope);
      const firstTurns = new Map<string, string>();
      for (const row of this.#rows<{ id: string; turn: string }>(
        "SELECT id, turn FROM items WHERE id IN (SELECT value FROM json_each(?))",
        JSON.stringify(topics.map((t) => t.refs[0]).filter(Boolean)),
      ))
        firstTurns.set(String(row.id), String(row.turn));
      for (const t of topics) {
        if (hits.length >= limit) break;
        const at = test(`${t.title}\n${t.body}`);
        if (at < 0) continue;
        hits.push({
          kind: "topic",
          id: t.id,
          turn: firstTurns.get(String(t.refs[0])) ?? t.through_turn,
          time: t.updated_at,
          title: t.title,
          text: snippet(t.body, Math.max(0, at - t.title.length - 1)),
          refs: t.refs,
        });
      }
    }
    if (q.items && hits.length < limit) {
      const found: { item: Item; at: number; text: string }[] = [];
      let after = 0;
      // Paged by seq, so a long session is never read whole.
      for (;;) {
        const rows = this.#rows<ItemRow>(
          `SELECT * FROM items WHERE seq > ? AND kind IN ('message', 'tool_call', 'tool_result')
            ${path ? "AND turn IN (SELECT value FROM json_each(?))" : ""} ORDER BY seq LIMIT 200`,
          after,
          ...(path ? [JSON.stringify(path)] : []),
        );
        for (const row of rows) {
          const item = itemOf(row);
          const text = searchableText(item);
          const at = text ? test(text) : -1;
          if (at >= 0) found.push({ item, at, text });
          if (hits.length + found.length >= limit) break;
        }
        if (rows.length < 200 || hits.length + found.length >= limit) break;
        after = Number(rows[rows.length - 1]?.seq);
      }
      const times = this.#turnTimes(found.map((f) => f.item.turn));
      for (const { item, at, text } of found)
        hits.push({
          kind: "item",
          id: item.id,
          turn: item.turn,
          time: times.get(item.turn) ?? 0,
          text: snippet(text, at),
          item_kind: item.kind,
          ...(item.role ? { role: item.role } : {}),
          ...(item.name ? { name: item.name } : {}),
        });
    }
    return { hits };
  }

  /**
   * A turn and the turns around it (`around` before and after), with their messages, tool calls
   * and results: on the active path when the turn is on it, else on the path to it.
   */
  async openTurns(req: { turn: string; around?: number }): Promise<{
    turns: { id: string; time: number; items: OpenedItem[] }[];
  }> {
    this.#started();
    const row = this.#treeTurn(String(req?.turn));
    const around = Math.max(0, Math.min(5, Number.isInteger(req?.around) ? Number(req.around) : 1));
    const active = this.#pathTo(this.#head());
    const path = active.includes(row.id) ? active : this.#pathTo(row.id);
    const at = path.indexOf(row.id);
    const turns = path.slice(Math.max(0, at - around), at + around + 1);
    const times = this.#turnTimes(turns);
    return {
      turns: turns.map((id) => ({
        id,
        time: times.get(id) ?? 0,
        items: this.#rows<ItemRow>(
          "SELECT * FROM items WHERE turn = ? AND kind IN ('message', 'tool_call', 'tool_result') ORDER BY seq",
          id,
        ).map((r) => {
          const item = itemOf(r);
          const text = searchableText(item);
          return {
            id: item.id,
            kind: item.kind,
            ...(item.role ? { role: item.role } : {}),
            ...(item.name ? { name: item.name } : {}),
            text: text.length > OPENED_CHARS ? `${text.slice(0, OPENED_CHARS)}…` : text,
          };
        }),
      })),
    };
  }

  /**
   * Erases an inactive branch: the turn and every turn after it, with their items, events and
   * summaries. The active path is never erased (EINVAL): rewind first.
   */
  async eraseBranch(turn: string): Promise<{ erased: string[] }> {
    this.#started();
    const row = this.#treeTurn(turn);
    if (this.#pathTo(this.#head()).includes(row.id))
      throw codedError("EINVAL", "the turn is on the active path: rewind or switch branch first");
    const erased = this.#rows<{ id: string }>(
      `WITH RECURSIVE d(id) AS (SELECT ? UNION SELECT t.id FROM agent_turns t JOIN d
        ON t.parent_turn = d.id) SELECT d.id FROM d JOIN agent_turns t ON t.id = d.id
        ORDER BY t.started, t.rowid`,
      row.id,
    ).map((r) => String(r.id));
    const set = JSON.stringify(erased);
    const IN = "IN (SELECT value FROM json_each(?))";
    // A summary under one that goes stands at the top again.
    this.#sql.exec(
      `UPDATE summaries SET parent_id = NULL WHERE parent_id IN (SELECT id FROM summaries
        WHERE through_turn ${IN}) AND through_turn NOT ${IN}`,
      set,
      set,
    );
    this.#sql.exec(`DELETE FROM summaries WHERE through_turn ${IN}`, set);
    this.#sql.exec(`DELETE FROM topics WHERE through_turn ${IN}`, set);
    for (const table of [
      "items",
      "events",
      "approval_answers",
      "approval_expiry",
      "turn_substitutions",
      "turn_children",
      "agent_origin_turns",
      "cancelled_approvals",
      ...PROGRESS,
    ])
      this.#sql.exec(`DELETE FROM ${table} WHERE turn ${IN}`, set);
    this.#sql.exec(`DELETE FROM agent_turns WHERE id ${IN}`, set);
    this.#log("session.branch_erased", undefined, { turn: row.id, erased });
    return { erased };
  }

  /**
   * A turn and its ancestors, from any branch, with their items and the summaries on that path:
   * what a fork copies. A running turn refuses it (EBUSY).
   */
  async exportPath(atTurn: string): Promise<SessionHistory> {
    const config = this.#started();
    const at = this.#turnRow(atTurn);
    if (at.status === "running" || at.status === "queued")
      throw codedError("EBUSY", "the turn is running: fork from it once it ended");
    const path = this.#pathTo(this.#treeTurn(at.id).id);
    const json = JSON.stringify(path);
    const turns = path.map((id) => {
      const row = this.#turnRow(id);
      const answers = this.#one<{ approval: string; decision: string; message: string | null }>(
        "SELECT approval, decision, message FROM approval_answers WHERE turn = ?",
        id,
      );
      const substitution = this.#one<ModelSubstitution>(
        "SELECT requested, used, reason FROM turn_substitutions WHERE turn = ?",
        id,
      );
      return {
        id: row.id,
        parent_turn: row.parent_turn ?? null,
        status: row.status,
        delivery: row.delivery,
        content: row.content,
        model_requested: row.model_requested ?? null,
        stop_reason: row.stop_reason ?? null,
        error: row.error ?? null,
        model: row.model ?? null,
        ignored: row.ignored,
        created: Number(row.created),
        started: row.started === null ? null : Number(row.started),
        ended: row.ended === null ? null : Number(row.ended),
        ...(answers
          ? {
              answers: {
                approval: String(answers.approval),
                decision: String(answers.decision),
                message: answers.message === null ? null : String(answers.message),
              },
            }
          : {}),
        ...(substitution
          ? {
              substitution: {
                requested: String(substitution.requested),
                used: String(substitution.used),
                reason: String(substitution.reason),
              },
            }
          : {}),
      };
    });
    const items = this.#rows<ItemRow>(
      "SELECT seq, id, turn, kind, body FROM items WHERE turn IN (SELECT value FROM json_each(?)) ORDER BY seq",
      json,
    ).map((r) => ({
      seq: Number(r.seq),
      id: String(r.id),
      turn: String(r.turn),
      kind: String(r.kind),
      body: String(r.body),
    }));
    const summaries = this.#rows<SessionHistory["summaries"][number]>(
      "SELECT * FROM summaries WHERE through_turn IN (SELECT value FROM json_each(?)) ORDER BY depth, from_seq",
      json,
    ).map((r) => ({
      id: String(r.id),
      depth: Number(r.depth),
      from_seq: Number(r.from_seq),
      to_seq: Number(r.to_seq),
      parent_id: r.parent_id ? String(r.parent_id) : null,
      content: String(r.content),
      sections: r.sections ? String(r.sections) : null,
      tokens: Number(r.tokens),
      through_turn: String(r.through_turn),
      created: Number(r.created),
    }));
    const topics = this.#rows<NonNullable<SessionHistory["topics"]>[number]>(
      "SELECT id, title, body, refs, through_turn, updated_at FROM topics WHERE through_turn IN (SELECT value FROM json_each(?)) ORDER BY row",
      json,
    ).map((r) => ({
      id: String(r.id),
      title: String(r.title),
      body: String(r.body),
      refs: String(r.refs),
      through_turn: String(r.through_turn),
      updated_at: Number(r.updated_at),
    }));
    return {
      session: config.id,
      at_turn: at.id,
      turns,
      items,
      summaries,
      ...(topics.length ? { topics } : {}),
      ...(config.limits?.length ? { limits: config.limits } : {}),
    };
  }

  /**
   * Copies another session's history into this new session (a fork): new ids, each turn
   * `copied` with `copied_from`, the copy of `at_turn` the head. Nothing is charged, no approval
   * is pending and no sub-agent runs here: what was pending or running stays the source's.
   */
  async importHistory(history: SessionHistory): Promise<{ head: string | null }> {
    const config = this.#started();
    if (this.#one("SELECT 1 FROM agent_turns LIMIT 1"))
      throw codedError("EINVAL", "the session already has turns");
    const h = history as Partial<SessionHistory>;
    if (!Array.isArray(h.turns) || !Array.isArray(h.items) || typeof h.session !== "string")
      throw codedError("EINVAL", "not a session's history");
    const turnIds = new Map<string, string>();
    for (const t of h.turns) turnIds.set(String(t.id), `${config.id}.tu-${crypto.randomUUID()}`);
    for (const t of h.turns) {
      const id = turnIds.get(String(t.id)) as string;
      this.#sql.exec(
        `INSERT INTO agent_turns (id, status, delivery, content, model_requested, pos, stop_reason,
          error, model, ignored, created, started, ended, parent_turn, origin, copied_from)
          VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, 'copied', ?)`,
        id,
        String(t.status),
        String(t.delivery),
        String(t.content),
        t.model_requested ?? null,
        t.stop_reason ?? null,
        t.error ?? null,
        t.model ?? null,
        String(t.ignored ?? "[]"),
        Number(t.created),
        Number(t.started ?? t.created),
        t.ended === null || t.ended === undefined ? null : Number(t.ended),
        t.parent_turn ? (turnIds.get(String(t.parent_turn)) ?? null) : null,
        JSON.stringify({ session: h.session, turn: String(t.id) }),
      );
      if (t.answers)
        this.#sql.exec(
          "INSERT INTO approval_answers VALUES (?, ?, ?, ?)",
          id,
          String(t.answers.approval),
          String(t.answers.decision),
          t.answers.message ?? null,
        );
      if (t.substitution)
        this.#sql.exec(
          "INSERT INTO turn_substitutions VALUES (?, ?, ?, ?)",
          id,
          String(t.substitution.requested),
          String(t.substitution.used),
          String(t.substitution.reason),
        );
    }
    const seqs = new Map<number, number>();
    const itemIds = new Map<string, string>();
    for (const item of [...h.items].sort((a, b) => Number(a.seq) - Number(b.seq))) {
      const turn = turnIds.get(String(item.turn));
      if (!turn) continue;
      const id = `it-${crypto.randomUUID()}`;
      this.#sql.exec(
        "INSERT INTO items (id, turn, kind, body) VALUES (?, ?, ?, ?)",
        id,
        turn,
        String(item.kind),
        String(item.body),
      );
      const row = this.#one<{ seq: number }>("SELECT seq FROM items WHERE id = ?", id);
      seqs.set(Number(item.seq), Number(row?.seq));
      itemIds.set(String(item.id), id);
    }
    // The summaries on the copied path, over the copied items (their refs too).
    const summaryIds = new Map<string, string>();
    for (const su of h.summaries ?? []) summaryIds.set(String(su.id), `su-${crypto.randomUUID()}`);
    for (const su of h.summaries ?? []) {
      const from = seqs.get(Number(su.from_seq));
      const to = seqs.get(Number(su.to_seq));
      const through = turnIds.get(String(su.through_turn));
      if (from === undefined || to === undefined || !through) continue;
      let sections = su.sections ?? null;
      if (sections)
        try {
          sections = JSON.stringify(
            (JSON.parse(sections) as { refs?: string[] }[]).map((section) => ({
              ...section,
              ...(Array.isArray(section.refs)
                ? { refs: section.refs.map((ref) => itemIds.get(ref) ?? ref) }
                : {}),
            })),
          );
        } catch {
          sections = null;
        }
      this.#sql.exec(
        "INSERT INTO summaries (id, depth, from_seq, to_seq, parent_id, content, sections, tokens, through_turn, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        summaryIds.get(String(su.id)),
        Number(su.depth),
        from,
        to,
        su.parent_id ? (summaryIds.get(String(su.parent_id)) ?? null) : null,
        String(su.content),
        sections,
        Number(su.tokens),
        through,
        Number(su.created),
      );
    }
    // The table of contents on the copied path: the same topic ids, refs to the copied items.
    for (const tp of h.topics ?? []) {
      const through = turnIds.get(String(tp.through_turn));
      if (!through) continue;
      let refs: string[] = [];
      try {
        refs = (JSON.parse(String(tp.refs)) as unknown[]).flatMap((r) => {
          const id = itemIds.get(String(r));
          return id ? [id] : [];
        });
      } catch {
        refs = [];
      }
      this.#sql.exec(
        "INSERT INTO topics (id, title, body, refs, through_turn, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        String(tp.id),
        String(tp.title),
        String(tp.body),
        JSON.stringify(refs),
        through,
        Number(tp.updated_at),
      );
    }
    const head = turnIds.get(String(h.at_turn)) ?? null;
    this.#setHead(head);
    this.#log("session.head_changed", undefined, { head, previous: null });
    await this.#publishTopics(config);
    return { head };
  }

  async purge(): Promise<void> {
    this.#started();
    if (this.#running || (await this.status()) === "running")
      throw codedError("EBUSY", "the agent session is running");
    this.#sql.exec(
      "DELETE FROM agent_config; DELETE FROM agent_turns; DELETE FROM items; DELETE FROM events; DELETE FROM approval_answers; DELETE FROM approval_expiry; DELETE FROM turn_substitutions; DELETE FROM summaries; DELETE FROM topics; DELETE FROM turn_children; DELETE FROM agent_origin_turns; DELETE FROM cancelled_approvals; DELETE FROM revert_approvals; DELETE FROM turn_restarts; DELETE FROM turn_actions; DELETE FROM turn_pending;",
    );
    for (const wake of [...this.#waiters]) wake();
  }
}

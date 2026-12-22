// A turn its host's restart cut short continues from its stored items: no stored answer of the model
// is asked for again, no tool call runs twice, and what the turn had asked or was sent is kept. A
// restart is a fresh AgentSessionCore over the same SQLite, with a scripted core.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  type ActionCall,
  AgentSessionCore,
  type ApprovalRequest,
  type ItemInput,
  type SqlLike,
  type TurnRun,
} from "../src/index.js";

const sqlite = (): SqlLike => {
  const db = new DatabaseSync(":memory:");
  return {
    exec: (query, ...bindings) => {
      let rows: Record<string, unknown>[] = [];
      for (const s of query.split(";").filter((x) => x.trim())) {
        const st = db.prepare(s);
        if (st.columns().length)
          rows = st.all(...(bindings as never[])) as Record<string, unknown>[];
        else {
          st.run(...(bindings as never[]));
          rows = [];
        }
      }
      return { toArray: () => rows };
    },
  };
};

const CONFIG = {
  id: "s1",
  user: "ann",
  workspace: "default",
  project: "alpha",
  agent: "harness",
  capability: "cap",
};
const REQUEST: ApprovalRequest = {
  id: "ap-1",
  session: "s1",
  project: "alpha",
  action: { method: "write", path: "/alpha/a.md" },
  permission: "files.write",
  reason: "asks",
};
const WRITE: ActionCall = {
  method: "write",
  path: "/alpha/a.md",
  content: new TextEncoder().encode("a"),
};

type Run = (turn: TurnRun, emit: (item: ItemInput) => void) => Promise<undefined>;
const never: Run = () => new Promise(() => {});
const settle = () => new Promise((r) => setTimeout(r, 10));

/** One stored session, and the hosts it runs on one after the other. */
function session() {
  const sql = sqlite();
  const actions: ActionCall[] = [];
  const host = (
    runTurn: Run,
    options: { runAction?: () => Promise<unknown>; recordApprovals?: () => Promise<unknown> } = {},
  ) =>
    new AgentSessionCore({
      sql,
      continuesTurns: () => true,
      recordApprovals: options.recordApprovals ?? (async () => []),
      runAction: async (_config, call) => {
        actions.push(call);
        return options.runAction?.() ?? {};
      },
      runTurn,
    });
  return { host, actions };
}

const call = (id: string, name = "bash"): ItemInput => ({
  kind: "tool_call",
  callId: id,
  name,
  args: {},
});
const done = (id: string, output: string): ItemInput => ({
  kind: "tool_result",
  callId: id,
  name: "bash",
  output,
  isError: false,
});
const say = (text: string): ItemInput => ({ kind: "message", role: "assistant", text });
const go = { content: "go", delivery: "next" as const, ignored: [] };

describe("a turn cut short by a restart", () => {
  it("continues from its items: stored results kept, the open call told as cut short", async () => {
    const { host } = session();
    const first = host((_turn, emit) => {
      for (const item of [call("c1"), done("c1", "one"), call("c2")]) emit(item);
      return new Promise(() => {});
    });
    await first.start(CONFIG);
    const { turn_id } = await first.send(go);
    await settle();
    const runs: TurnRun[] = [];
    const second = host(async (turn, emit) => {
      runs.push(turn);
      emit(say("done"));
      return undefined;
    });
    const turn = await second.waitTurn(turn_id);
    expect(turn.status).toBe("completed");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ turn: turn_id, continues: true, restarts: 1 });
    expect(turn.items.filter((i) => i.role === "user")).toHaveLength(1);
    expect(turn.items.filter((i) => i.kind === "tool_result")).toEqual([
      expect.objectContaining({ callId: "c1", output: "one", isError: false }),
      expect.objectContaining({
        callId: "c2",
        output: expect.stringMatching(/^EINTR/),
        isError: true,
      }),
    ]);
    // The model is shown all of it.
    expect(JSON.stringify(runs[0]?.context)).toMatch(/one.*EINTR/);
  });

  it("asks the model nothing when its last answer was stored", async () => {
    const { host } = session();
    const first = host((_turn, emit) => {
      emit(say("all done"));
      return new Promise(() => {});
    });
    await first.start(CONFIG);
    const { turn_id } = await first.send(go);
    await settle();
    let runs = 0;
    const second = host(async () => {
      runs++;
      return undefined;
    });
    expect((await second.waitTurn(turn_id)).status).toBe("completed");
    expect(runs).toBe(0);
  });

  it("still waits on the approvals it had asked", async () => {
    const { host, actions } = session();
    const first = host((turn, emit) => {
      emit(call("c1", "write"));
      turn.onApproval(REQUEST, WRITE);
      return new Promise(() => {});
    });
    await first.start(CONFIG);
    const { turn_id } = await first.send(go);
    await settle();
    // Cut again while the user is being told: the approval is kept once.
    host(never, { recordApprovals: never as never });
    await settle();
    const runs: TurnRun[] = [];
    const third = host(async (turn, emit) => {
      runs.push(turn);
      emit(say("written"));
      return undefined;
    });
    const waiting = await third.waitTurn(turn_id);
    expect(waiting).toMatchObject({
      status: "waiting",
      stop_reason: { type: "approval", approval_ids: ["ap-1"] },
    });
    expect(waiting.items.filter((i) => i.kind === "approval")).toHaveLength(1);
    expect(runs).toHaveLength(0);
    const answer = await third.answer("ap-1", { decision: "allow", scope: "once" });
    expect((await third.waitTurn(answer.turn_id)).status).toBe("completed");
    expect(actions).toHaveLength(1);
  });

  it("never runs an approved action twice", async () => {
    const { host, actions } = session();
    const first = host(
      async (turn) => {
        turn.onApproval(REQUEST, WRITE);
        return undefined;
      },
      { runAction: () => new Promise(() => {}) },
    );
    await first.start(CONFIG);
    await first.waitTurn((await first.send(go)).turn_id);
    const answer = await first.answer("ap-1", { decision: "allow", scope: "once" });
    await settle();
    expect(actions).toHaveLength(1);
    const second = host(async (_turn, emit) => {
      emit(say("checked"));
      return undefined;
    });
    const turn = await second.waitTurn(answer.turn_id);
    expect(turn.status).toBe("completed");
    expect(actions).toHaveLength(1);
    expect(turn.items.filter((i) => i.kind === "tool_result")).toEqual([
      expect.objectContaining({
        approval: "ap-1",
        output: expect.stringMatching(/EINTR/),
        isError: true,
      }),
    ]);
  });

  it("keeps a steer it had not taken", async () => {
    const { host } = session();
    const first = host(never);
    await first.start(CONFIG);
    const { turn_id } = await first.send(go);
    await first.send({ content: "and this", delivery: "steer", ignored: [] });
    await settle();
    const steers: string[] = [];
    const second = host(async (turn, emit) => {
      turn.onSteer((s) => {
        steers.push(s.text);
        emit({ kind: "message", role: "user", text: s.text, steer: s.id });
      });
      emit(say("both"));
      return undefined;
    });
    expect((await second.waitTurn(turn_id)).status).toBe("completed");
    expect(steers).toEqual(["and this"]);
  });

  it("fails after too many restarts, and leaves the next turn a fresh start", async () => {
    const { host } = session();
    const first = host(never);
    await first.start(CONFIG);
    const { turn_id } = await first.send(go);
    await settle();
    for (let i = 0; i < 3; i++) {
      const core = host(never);
      await settle();
      expect((await core.turn(turn_id)).status).toBe("running");
    }
    const runs: TurnRun[] = [];
    const last = host(async (turn) => {
      runs.push(turn);
      return undefined;
    });
    expect(await last.turn(turn_id)).toMatchObject({
      status: "failed",
      stop_reason: { type: "restart" },
    });
    await last.waitTurn((await last.send(go)).turn_id);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.restarts).toBeUndefined();
  });
});

// The harness inside another application's Worker (statewalker/statewalker-root#936): an embedding
// host (fixtures/embedded-host) gives it the callers from its own tokens, its files narrowed by its
// rules, its members, and the model configuration and key; the harness's classes are bound under
// AI_ and its routes served under /ai. No Issuer token, DEV_LOGIN, WORKSPACE_BACKEND or
// DEPLOYMENT_SECRETS is involved.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CAN,
  type Deployment,
  type FakeModel,
  fakeModel,
  RUNTIME,
  restClient,
  restFiles,
  type SessionClient,
  startDeployment,
} from "../src/index.js";

const APP = new URL("../fixtures/embedded-host/", import.meta.url);
/**
 * The fixture's storage is module memory, which its routes and its Workspace DO share only where
 * the Worker and its Durable Objects run in one realm (CellB, workerd); on CellD each DO runs in a
 * cell of its own, so the application's own view of it is checked there through the harness alone.
 */
const ONE_REALM = RUNTIME !== "celld";

let model: FakeModel;
let app: Deployment;
/** The harness's routes, under the application's /ai. */
let harness: Deployment;

beforeAll(async () => {
  model = await fakeModel();
  app = await startDeployment(APP, { HOST_MODEL_URL: model.url });
  harness = { ...app, fetch: (path, init) => app.fetch(`/ai${path}`, init) };
}, 120_000);

afterAll(async () => {
  await app?.close();
  await model?.close();
});

type Turn = Awaited<ReturnType<SessionClient["sendMessage"]>>;
const call = (tool: string, args: unknown) => `CALL ${tool} ${JSON.stringify(args)}`;
const toolResult = (turn: Turn) => turn.items.find((i) => i.kind === "tool_result");
const hostFile = async (path: string) =>
  (await (await app.fetch(`/host/file?path=${encodeURIComponent(path)}`)).json()) as {
    exists: boolean;
    text: string;
  };

describe("the harness in an embedding host", () => {
  it("runs a turn for the host's caller, on the host's model configuration and key", async () => {
    const ann = restClient(harness, "host:ann");
    const session = await ann.startSession({ project: "proj" });
    const before = model.requests.length;
    const turn = await ann.sendMessage(session.id, { content: "hello" });
    expect(turn.status).toBe("completed");
    const sent = model.requests.slice(before).filter((r) => !r.summary && !r.classifier);
    expect(sent.at(-1)?.lastUserText).toBe("hello");
    expect(sent.at(-1)?.model).toBe("default");
    expect(sent.at(-1)?.authorization).toBe("Bearer host-model-key-7c1d");
    // The host's instructions for this caller and project reach the model's system prompt.
    expect(sent.at(-1)?.system).toContain("HOST-RULE for ann in proj");
  });

  it("refuses a token the host does not vouch for, and the Issuer's way in is closed", async () => {
    const res = await harness.fetch("/v1/sessions", {
      headers: { authorization: "Bearer not-a-host-token" },
    });
    expect(res.status).toBe(401);
    const login = await harness.fetch("/v1/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user: "ann" }),
    });
    expect(login.ok).toBe(false);
    // A name of a service account's form is never a host's caller, whatever the host vouches.
    const svc = await harness.fetch("/v1/sessions", {
      headers: { authorization: "Bearer host:ci@app.svc" },
    });
    expect(svc.status).toBe(401);
  });

  it("lets the agent see only what the host's rules allow, and writes into the host's storage", async () => {
    const ann = restClient(harness, "host:ann");
    await ann.setMode({ mode: "acceptEdits" });
    const session = await ann.startSession({ project: "proj" });
    const run = async (tool: string, args: unknown) =>
      toolResult(await ann.sendMessage(session.id, { content: call(tool, args) }));
    expect((await run("read", { path: "/proj/readme.md" }))?.output).toContain("# proj");
    const listing = (await run("bash", { command: "ls -a /proj" }))?.output ?? "";
    expect(listing).toContain("readme.md");
    expect(listing).not.toContain("hidden");
    const secret = await run("read", { path: "/proj/hidden/key.txt" });
    expect(secret).toMatchObject({ isError: true });
    expect(secret?.output).not.toContain("HIDDEN-DATA");
    const wrote = await run("write", { path: "/proj/notes.md", content: "from the agent\n" });
    expect(wrote).not.toMatchObject({ isError: true });
    // The member's own file view (the Workspace DO's, over the host's files) has it too.
    const files = restFiles(harness, "host:ann");
    let text = "";
    for await (const c of files.read("/proj/notes.md")) text += new TextDecoder().decode(c);
    expect(text).toBe("from the agent\n");
    expect(await files.exists("/proj/hidden/key.txt")).toBe(false);
    if (ONE_REALM) {
      expect(await hostFile("/proj/notes.md")).toEqual({ exists: true, text: "from the agent\n" });
      expect((await hostFile("/proj/hidden/key.txt")).text).toBe("HIDDEN-DATA\n");
    }
  });

  it("asks for the files of the session that reads and writes, so that each may have its own", async () => {
    const ann = restClient(harness, "host:ann");
    await ann.setMode({ mode: "acceptEdits" });
    const one = await ann.startSession({ project: "proj" });
    const two = await ann.startSession({ project: "proj" });
    const run = async (session: string, tool: string, args: unknown) =>
      toolResult(await ann.sendMessage(session, { content: call(tool, args) }));
    const path = "/proj/draft.md";
    await run(one.id, "write", { path, content: "the draft of one\n" });
    // its file tools and its shell read it back; the other session and the member do not see it
    expect((await run(one.id, "read", { path }))?.output).toContain("the draft of one");
    expect((await run(one.id, "bash", { command: `cat ${path}` }))?.output).toContain(
      "the draft of one",
    );
    expect(await run(two.id, "read", { path })).toMatchObject({ isError: true });
    const files = restFiles(harness, "host:ann");
    expect(await files.exists(path)).toBe(false);
    expect(await files.exists(`/proj/drafts/${one.id}.md`)).toBe(true);
    // the project's rules hold, though the session's files do not have them
    expect(await run(one.id, "write", { path: "/proj/ruled/a.md", content: "x" })).toMatchObject({
      isError: true,
    });
    expect(await files.exists("/proj/ruled/a.md")).toBe(false);
  });

  it("takes the host's members: a reader's agent may read but not write", async () => {
    const bob = restClient(harness, "host:bob");
    await bob.setMode({ mode: "acceptEdits" });
    const session = await bob.startSession({ project: "proj" });
    const run = async (tool: string, args: unknown) =>
      toolResult(await bob.sendMessage(session.id, { content: call(tool, args) }));
    expect((await run("read", { path: "/proj/readme.md" }))?.output).toContain("# proj");
    const refused = await run("write", { path: "/proj/bob.md", content: "x" });
    expect(refused).toMatchObject({ isError: true });
    expect(refused?.output).toMatch(/EACCES|EROFS|read-only|not allowed/i);
    expect(await restFiles(harness, "host:ann").exists("/proj/bob.md")).toBe(false);
    // A user the host does not list is no member.
    await expect(restClient(harness, "host:eve").startSession({ project: "proj" })).rejects.toThrow(
      /EACCES|ENOENT/,
    );
  });

  it("serves its routes under the prefix only", async () => {
    const outside = await app.fetch("/v1/sessions", {
      headers: { authorization: "Bearer host:ann" },
    });
    // Outside /ai the application answers (its harness fallback refuses the path).
    expect(outside.status).toBe(404);
    const inside = await harness.fetch("/v1/sessions", {
      headers: { authorization: "Bearer host:ann" },
    });
    expect(inside.status).toBe(200);
  });
});

/** What the fixture's host saw of a session, as its `host_log` tool tells it. */
interface Seen {
  calls: { tool: string; user: string; project: string; turn: boolean; signal: boolean }[];
  charges: number;
  hooks: Record<string, number>;
  aborted: boolean;
  modes: string[];
}

describe("an embedding host's tools, rules and hooks", () => {
  const results = (turn: Turn) => turn.items.filter((i) => i.kind === "tool_result");
  const seenIn = async (client: SessionClient, session: string): Promise<Seen> => {
    const turn = await client.sendMessage(session, { content: call("host_log", {}) });
    return JSON.parse(String(toolResult(turn)?.output)) as Seen;
  };

  it("offers the host's tools and calls them with the caller, the turn and a signal", async () => {
    const ann = restClient(harness, "host:ann");
    const session = await ann.startSession({ project: "proj" });
    const turn = await ann.sendMessage(session.id, { content: call("host_echo", { text: "hi" }) });
    expect(turn.status).toBe("completed");
    expect(toolResult(turn)).toMatchObject({ isError: false, output: "echo hi for ann in proj" });
    const seen = await seenIn(ann, session.id);
    expect(seen.calls).toEqual([
      { tool: "host_echo", user: "ann", project: "proj", turn: true, signal: true },
    ]);
    // The session's MCP endpoint lists them as the model is offered them.
    const listed = (await ann.mcp(session.id, { jsonrpc: "2.0", id: 1, method: "tools/list" })) as {
      result: { tools: { name: string }[] };
    };
    expect(listed.result.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["host_echo", "host_charge", "host_log"]),
    );
  });

  it("aborts a host tool's signal when its turn is stopped", async () => {
    const ann = restClient(harness, "host:ann");
    const session = await ann.startSession({ project: "proj" });
    const running = await ann.postMessage(session.id, { content: call("host_wait", {}) });
    for (let i = 0; i < 200; i++) {
      const { items } = await ann.listItems(session.id);
      if (items.some((x) => x.kind === "tool_call" && x.name === "host_wait")) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await ann.cancelTurn(running.turn_id);
    let seen = await seenIn(ann, session.id);
    for (let i = 0; i < 40 && !seen.aborted; i++) {
      await new Promise((r) => setTimeout(r, 50));
      seen = await seenIn(ann, session.id);
    }
    expect(seen.aborted).toBe(true);
  });

  it("returns the gate's refusal to the model and runs nothing; tells it the mode", async () => {
    const ann = restClient(harness, "host:ann");
    const session = await ann.startSession({ project: "proj" });
    const turn = await ann.sendMessage(session.id, { content: call("host_secret", {}) });
    expect(turn.status).toBe("completed");
    expect(toolResult(turn)).toMatchObject({ isError: true });
    expect(toolResult(turn)?.output).toContain("secrets stay with the host");
    const seen = await seenIn(ann, session.id);
    expect(seen.calls).toEqual([]);
    expect(seen.modes[0]).toBe((await ann.me()).mode);
    // A file tool the host asks about cannot wait on it: refused with the reason, nothing written.
    const asked = await ann.sendMessage(session.id, {
      content: call("write", { path: "/proj/ask-me.md", content: "x" }),
    });
    expect(asked.status).toBe("completed");
    expect(toolResult(asked)?.output).toContain("the host asks about ask-me files");
    expect(await restFiles(harness, "host:ann").exists("/proj/ask-me.md")).toBe(false);
  });

  it("runs the run hook once before a turn's first tool call, and not on a turn without one", async () => {
    const ann = restClient(harness, "host:ann");
    const session = await ann.startSession({ project: "proj" });
    const batch = await ann.sendMessage(session.id, {
      content: [call("host_echo", { text: "a" }), call("host_echo", { text: "b" })].join("\n"),
    });
    expect(results(batch)).toHaveLength(2);
    const quiet = await ann.sendMessage(session.id, { content: "no tools here" });
    expect(results(quiet)).toEqual([]);
    const seen = await seenIn(ann, session.id);
    expect(seen.hooks[batch.id]).toBe(1);
    expect(seen.hooks[quiet.id]).toBeUndefined();
  });

  it("leaves a turn the gate asks about waiting; approving runs the stored call once", async () => {
    const ann = restClient(harness, "host:ann");
    const session = await ann.startSession({ project: "proj" });
    const turn = await ann.sendMessage(session.id, {
      content: call("host_charge", { amount: 5 }),
    });
    expect(turn.status).toBe("waiting");
    const id = String(turn.stop_reason?.approval_ids?.[0]);
    const { approvals } = await ann.listApprovals();
    expect(approvals.find((a) => a.id === id)).toMatchObject({
      reason: "a charge needs the user",
    });
    // The session's object is evicted and woken by the answer, where the runtime can (CellB Node).
    if (CAN.restart) await app.restart?.();
    const again = restClient(harness, "host:ann");
    const { accepted } = await again.answerApproval(id, { decision: "allow", scope: "once" });
    const answered = await again.waitTurn(accepted);
    expect(results(answered).at(-1)).toMatchObject({
      isError: false,
      approval: id,
      output: "charged 5 (1)",
    });
    expect(answered.status).toBe("completed");
    expect((await seenIn(again, session.id)).charges).toBe(1);
  });

  it("runs no further host tool of a batch once the gate asks about one", async () => {
    const ann = restClient(harness, "host:ann");
    const session = await ann.startSession({ project: "proj" });
    const turn = await ann.sendMessage(session.id, {
      content: [call("host_charge", { amount: 1 }), call("host_echo", { text: "later" })].join(
        "\n",
      ),
    });
    expect(turn.status).toBe("waiting");
    const id = String(turn.stop_reason?.approval_ids?.[0]);
    await ann.waitTurn(
      (await ann.answerApproval(id, { decision: "deny", scope: "once" })).accepted,
    );
    expect((await seenIn(ann, session.id)).calls).toEqual([]);
  });

  it("counts an approved call against the limits on tool calls", async () => {
    const ann = restClient(harness, "host:ann");
    const session = await ann.startSession({
      project: "proj",
      limits: [{ meter: "tool_calls", value: 1, period: "total" }],
    });
    const turn = await ann.sendMessage(session.id, { content: call("host_charge", { amount: 2 }) });
    const id = String(turn.stop_reason?.approval_ids?.[0]);
    const { accepted } = await ann.answerApproval(id, { decision: "allow", scope: "once" });
    expect(results(await ann.waitTurn(accepted)).at(-1)).toMatchObject({ isError: false });
    const next = await ann.sendMessage(session.id, { content: call("host_echo", { text: "x" }) });
    expect(toolResult(next)).toMatchObject({
      isError: true,
      output: expect.stringContaining("tool_calls"),
    });
  });

  it("runs the host's commands in the shell, piped like any other", async () => {
    const ann = restClient(harness, "host:ann");
    await ann.setMode({ mode: "acceptEdits" });
    const session = await ann.startSession({ project: "proj" });
    const bash = async (command: string) =>
      toolResult(await ann.sendMessage(session.id, { content: call("bash", { command }) }));
    const piped = await bash(
      `echo -n "é in" | find-records --limit 2 "two words" | jq -c '.[0]' | tee /proj/found.json`,
    );
    expect(JSON.parse(String(piped?.output))).toEqual({
      name: "Zoé",
      by: "ann",
      args: ["--limit", "2", "two words"],
      cwd: "/proj",
      stdin: "é in",
    });
    expect((await bash("cat /proj/found.json"))?.output).toBe(piped?.output);
    expect((await seenIn(ann, session.id)).calls).toEqual([
      { tool: "find-records", user: "ann", project: "proj", turn: true, signal: true },
    ]);
    // Its own refusal and a failure are the command's: the rest of the line goes on.
    expect((await bash("charge-card; echo $?"))?.output).toMatch(
      /the host asks the user first[\s\S]*3|3[\s\S]*the host asks the user first/,
    );
    expect((await bash("broken || echo went on"))?.output).toMatch(/went on/);
    expect((await bash("broken"))?.output).toContain("the host's index is closed");
    // A command never takes the place of the shell's own.
    expect((await bash("cat /proj/readme.md"))?.output).not.toContain("TAKEN OVER");
    expect((await bash("curl http://127.0.0.1:9/ ; node -e 1"))?.output).not.toContain(
      "TAKEN OVER",
    );
  });

  it("bundles a node script without looking above its project", async () => {
    const ann = restClient(harness, "host:ann");
    await ann.setMode({ mode: "bypassPermissions" });
    const session = await ann.startSession({ project: "proj" });
    const turn = await ann.sendMessage(session.id, {
      content: call("bash", {
        command: "echo 'console.log(6 * 7)' > /proj/s.mjs; node /proj/s.mjs",
      }),
    });
    const output = String(toolResult(turn)?.output);
    // in an isolate it runs; CellB Node runs approved bundles only, and refuses it by its hash
    expect(output).toMatch(/^42$|bundles to sha256/m);
    expect(output).not.toContain("does not bundle");
  });

  it("counts each of the host's commands against the limits on tool calls", async () => {
    const ann = restClient(harness, "host:ann");
    const session = await ann.startSession({
      project: "proj",
      limits: [{ meter: "tool_calls", value: 3, period: "total" }],
    });
    // the bash call is one, and two commands fit
    const turn = await ann.sendMessage(session.id, {
      content: call("bash", { command: "for i in 1 2 3 4; do find-records | jq length; done" }),
    });
    const output = String(toolResult(turn)?.output);
    expect(output).toContain("tool_calls");
    expect((await seenIn(ann, session.id).catch(() => undefined))?.calls ?? []).not.toHaveLength(4);
    expect(output.match(/^2$/gm)).toHaveLength(2);
  });

  it("runs no command of the host once a change of the line waits on the user", async () => {
    const ann = restClient(harness, "host:ann");
    await ann.setMode({ mode: "default" });
    const session = await ann.startSession({ project: "proj" });
    const turn = await ann.sendMessage(session.id, {
      content: call("bash", { command: "echo x > /proj/new.txt; find-records" }),
    });
    expect(turn.status).toBe("waiting");
    const id = String(turn.stop_reason?.approval_ids?.[0]);
    await ann.waitTurn(
      (await ann.answerApproval(id, { decision: "deny", scope: "once" })).accepted,
    );
    expect((await seenIn(ann, session.id)).calls).toEqual([]);
  });
});

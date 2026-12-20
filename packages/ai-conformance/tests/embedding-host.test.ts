// The harness inside another application's Worker (statewalker/statewalker-root#936): an embedding
// host (fixtures/embedded-host) gives it the callers from its own tokens, its files narrowed by its
// rules, its members, and the model configuration and key; the harness's classes are bound under
// AI_ and its routes served under /ai. No Issuer token, DEV_LOGIN, WORKSPACE_BACKEND or
// DEPLOYMENT_SECRETS is involved.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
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

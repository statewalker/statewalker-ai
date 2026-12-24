// The scripted model (statewalker/statewalker-root#938) answering the gateway's `local` provider in
// process: no server, no network, no key. The conformance suite drives the same script over HTTP
// on every deployment runtime; here it is reached the way an embedding host's tests reach it.
import { normalizeContext } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { checkModelsConfig, ModelGateway, type ModelUsage, resolveModels } from "../src/index.js";
import { scriptedModel } from "../src/scripted-model.js";

const { catalog } = resolveModels([
  {
    level: "deployment",
    config: checkModelsConfig({
      providers: [{ id: "local", api: "local" }],
      models: [{ id: "local/scripted", maxTokens: 512 }],
    }),
  },
]);
const pinned = { catalog, model: "local/scripted", fallbacks: [] };
const meta = { session: "s-1", user: "ann", project: "home" };
const tools = [{ name: "read", description: "Read a file", parameters: { type: "object" } }];

type Msg = Record<string, unknown>;
function context(messages: Msg[]) {
  return normalizeContext({ systemPrompt: "SYSTEM", messages, tools } as never) as never;
}

function setup() {
  const model = scriptedModel();
  const usage: ModelUsage[] = [];
  const gateway = new ModelGateway({
    secrets: async () => undefined,
    meter: { record: (u) => void usage.push(u) },
    local: model,
  });
  const ask = (messages: Msg[]) =>
    gateway.request(pinned, { context: context(messages), maxTokens: 100 }, () => true, meta);
  return { model, usage, ask };
}

describe("the scripted model", () => {
  it("answers a turn in process: one tool call, then a final answer from its result", async () => {
    const { model, ask, usage } = setup();
    const user = { role: "user", content: 'CALL read {"path":"/a.txt"}', timestamp: 0 };
    const first = await ask([user]);
    expect(first.message.stopReason).toBe("toolUse");
    const call = (first.message.content as Msg[]).find((c) => c.type === "toolCall");
    expect(call).toMatchObject({ name: "read", arguments: { path: "/a.txt" } });

    const second = await ask([
      user,
      first.message as never,
      {
        role: "toolResult",
        toolCallId: call?.id,
        toolName: "read",
        content: [{ type: "text", text: "hello" }],
        isError: false,
        timestamp: 0,
      },
    ]);
    expect(second.message.stopReason).toBe("stop");
    expect(second.message.content).toEqual([{ type: "text", text: "RESULT: hello" }]);

    expect(model.requests.map((r) => r.tools)).toEqual([["read"], ["read"]]);
    expect(model.requests[0]?.system).toContain("SYSTEM");
    expect(model.requests[0]?.authorization).toBeUndefined();
    expect(usage).toHaveLength(2);
  });

  it("answers OK to anything else, and fails a model it was told to fail", async () => {
    const { model, ask } = setup();
    const ok = await ask([{ role: "user", content: "hello", timestamp: 0 }]);
    expect(ok.message.content).toEqual([{ type: "text", text: "OK" }]);

    model.fail("scripted", 503);
    const failed = await ask([{ role: "user", content: "hello", timestamp: 0 }]);
    expect(failed.message.stopReason).toBe("error");
    model.heal("scripted");
    const healed = await ask([{ role: "user", content: "hello", timestamp: 0 }]);
    expect(healed.message.stopReason).toBe("stop");
  });

  it("says what SAY tells it to, word for word", async () => {
    const { ask } = setup();
    const said = await ask([
      {
        role: "user",
        content: "SAY Set it up first [[/guide.md#setup]].\nThen run.",
        timestamp: 0,
      },
    ]);
    expect(said.message.content).toEqual([
      { type: "text", text: "Set it up first [[/guide.md#setup]].\nThen run." },
    ]);
    expect(said.message.stopReason).toBe("stop");
  });

  it("holds a turn until the test releases it", async () => {
    const { model, ask } = setup();
    let done = false;
    const turn = ask([{ role: "user", content: "HOLD h1", timestamp: 0 }]).then((r) => {
      done = true;
      return r;
    });
    await model.held("h1");
    expect(done).toBe(false);
    model.release("h1");
    expect((await turn).message.content).toEqual([{ type: "text", text: "OK" }]);
  });

  it("lists its models, as a provider's discovery endpoint", async () => {
    const model = scriptedModel();
    model.listed.push("a", "b");
    const res = await model.fetch(new Request("http://scripted.invalid/v1/models"));
    expect(((await res.json()) as { data: { id: string }[] }).data.map((m) => m.id)).toEqual([
      "a",
      "b",
    ]);
  });
});

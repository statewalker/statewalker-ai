// The model gateway and the turn's loop over each API a provider speaks: Claude's Messages, OpenAI's
// Responses and Chat Completions (src/providers.ts), from the session API to what reaches the
// provider. The rest of the suite runs on Chat Completions alone; the nightly smoke tests ask a
// real model.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CAN,
  type Deployment,
  type FakeProviders,
  fakeProviders,
  type Item,
  login,
  modelUsage,
  PIECE,
  PROVIDER_APIS,
  type ProviderApi,
  type ProviderRequest,
  restClient,
  type SessionClient,
  seed,
  startDeployment,
  type Turn,
} from "../src/index.js";

const HOST = new URL("../../ai-host-do/", import.meta.url);
const ADMIN_KEY = "conformance-admin-key";
const KEY = "provider-key-7d1f";
const PRICES = { input: 1_000_000, output: 2_000_000, cacheRead: 500_000, cacheWrite: 0 };
const AP = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";

/** The provider of each API, and the model the tests ask it for. */
const PROVIDER: Record<ProviderApi, { id: string; model: string }> = {
  "anthropic-messages": { id: "claude", model: "claude-opus-5-5" },
  "openai-responses": { id: "openai", model: "gpt-fake" },
  "openai-completions": { id: "compat", model: "llama-fake" },
};
const modelOf = (api: ProviderApi) => `${PROVIDER[api].id}/${PROVIDER[api].model}`;
const CLAUDE = modelOf("anthropic-messages");
const OPENAI = modelOf("openai-responses");
/** The header each API's key goes in. */
const keyHeader = (api: ProviderApi): Record<string, string> =>
  api === "anthropic-messages" ? { "x-api-key": KEY } : { authorization: `Bearer ${KEY}` };

const agent = (name: string, models: string[]) =>
  ["---", `name: ${name}`, `models: [${models.join(", ")}]`, "---", "Be brief.", ""].join("\n");

let providers: FakeProviders;
let deployment: Deployment;
let ann: SessionClient;

beforeAll(async () => {
  providers = await fakeProviders();
  deployment = await startDeployment(HOST, {
    DEV_LOGIN: "true",
    ADMIN_KEY,
    // A browser page holds no deployment-held key: there the provider's own headers carry it.
    ...(CAN.deploymentSecrets
      ? {
          PROVIDER_KEY: KEY,
          DEPLOYMENT_SECRETS: JSON.stringify({
            PROVIDER_KEY: { plugins: ["model-gateway"], hosts: ["127.0.0.1"] },
          }),
        }
      : {}),
    CATALOG: JSON.stringify({
      "/core/plugin.json": JSON.stringify({ $schema: AP, name: "core", version: "1.0.0" }),
      "/core/dev.cellb.harness/agents/plain.md": agent("plain", [CLAUDE]),
      "/core/dev.cellb.harness/agents/claude-first.md": agent("claude-first", [CLAUDE, OPENAI]),
      "/core/dev.cellb.harness/agents/openai-first.md": agent("openai-first", [OPENAI, CLAUDE]),
    }),
    DEFAULT_AGENT: "core/plain",
    MODELS: JSON.stringify({
      providers: PROVIDER_APIS.map((api) => ({
        id: PROVIDER[api].id,
        api,
        baseUrl: providers.baseUrl(api),
        ...(CAN.deploymentSecrets ? { secret: "PROVIDER_KEY" } : { headers: keyHeader(api) }),
      })),
      models: PROVIDER_APIS.map((api) => ({ id: modelOf(api), cost: PRICES })),
      default: CLAUDE,
    }),
  });
  await seed(deployment, ADMIN_KEY, {
    "/proj/a.md": "alpha\n",
    "/proj/b.md": "beta\n",
    "/proj/.system/access": JSON.stringify({ ann: "owner" }),
  });
  ann = restClient(deployment, await login(deployment, "ann"));
}, 120_000);
afterAll(async () => {
  await deployment?.close();
  await providers?.close();
});

const read = (path: string) => `CALL read ${JSON.stringify({ path })}`;
const answers = (turn: Turn): (string | undefined)[] =>
  turn.items.filter((i: Item) => i.kind === "message" && i.role === "assistant").map((i) => i.text);
/** Runs `content` as a turn, with the requests it made. */
async function run(session: string, content: string) {
  const from = providers.sent.length;
  const turn = await ann.sendMessage(session, { content });
  return { turn, sent: providers.sent.slice(from) };
}
/** The thinking blocks of a Claude request's messages. */
const thinkingIn = (request: ProviderRequest | undefined): string[] =>
  (request?.body.messages ?? []).flatMap((m: { content: unknown }) =>
    (Array.isArray(m.content) ? m.content : [])
      .filter((b: { type: string }) => b.type === "thinking")
      .map((b: { thinking: string; signature?: string }) => {
        expect(b.signature).toBeTruthy();
        return b.thinking;
      }),
  );

describe.each(PROVIDER_APIS)("a session on %s", (api) => {
  const start = () => ann.startSession({ project: "proj", model: modelOf(api) });

  it("answers, sends the key where the API wants it, and meters the usage", async () => {
    const s = await start();
    const { turn, sent } = await run(s.id, "SAY one two three four");
    expect(turn).toMatchObject({ status: "completed", model: modelOf(api) });
    expect(answers(turn)).toEqual(["one two three four"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      api,
      headers: keyHeader(api),
      body: { model: PROVIDER[api].model, stream: true },
    });
    const usage = (await modelUsage(deployment, ADMIN_KEY)).filter((r) => r.session === s.id);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      model: modelOf(api),
      // The cached tokens are counted apart, whatever the API's own count says.
      input_tokens: 8,
      cached_tokens: 4,
      output_tokens: 3,
      outcome: "ok",
    });
  });

  it("runs several steps of tools, several calls in one, and tells the results to the model", async () => {
    const s = await start();
    const { turn, sent } = await run(
      s.id,
      `${read("a.md")}\n${read("b.md")}\nTHEN ${read("a.md")}\nTHEN SAY both read`,
    );
    expect(turn.status).toBe("completed");
    expect(answers(turn)).toEqual(["both read"]);
    expect(turn.items.filter((i) => i.kind === "tool_result").map((i) => i.output)).toEqual([
      expect.stringContaining("alpha"),
      expect.stringContaining("beta"),
      expect.stringContaining("alpha"),
    ]);
    expect(sent).toHaveLength(3);
    const told = providers.requests.at(-1)?.messages.filter((m) => m.role === "tool");
    expect(told?.map((m) => /alpha|beta/.exec(m.text)?.[0])).toEqual(["alpha", "beta", "alpha"]);
  });

  it("shows the text while the model writes it, and keeps it when the user cancels", async () => {
    const s = await start();
    const partial = (id: string) =>
      expect.poll(async () => (await ann.getTurn(id)).partial?.text, { timeout: 10_000 });
    const text = "one two three four";
    const shown = await ann.postMessage(s.id, { content: `PART shown-${api} ${text}` });
    await partial(shown.turn_id).toBe(text.slice(0, PIECE));
    providers.release(`shown-${api}`);
    expect(answers(await ann.waitTurn(shown))).toEqual([text]);

    const cut = await ann.postMessage(s.id, { content: `PART cut-${api} ${text}` });
    await partial(cut.turn_id).toBe(text.slice(0, PIECE));
    await ann.cancelTurn(cut.turn_id);
    const turn = await ann.waitTurn(cut);
    providers.release(`cut-${api}`);
    expect(turn.status).toBe("cancelled");
    expect(turn.items.at(-1)).toMatchObject({ text: text.slice(0, PIECE), incomplete: true });
    expect((await run(s.id, "hello")).turn.status).toBe("completed");
  });

  it("fails the turn when the provider refuses the request or drops the answer", async () => {
    const s = await start();
    expect((await run(s.id, "FAIL")).turn.status).toBe("failed");
    const { turn } = await run(s.id, "BREAK one two three four");
    expect(turn.status).toBe("failed");
    expect(answers(turn)).toEqual([]);
    // The session goes on.
    expect(answers((await run(s.id, "SAY back")).turn)).toEqual(["back"]);
  });

  it("goes on after an answered approval", async () => {
    const s = await start();
    const { turn } = await run(
      s.id,
      `CALL write ${JSON.stringify({ path: `new-${PROVIDER[api].id}.md`, content: "x" })}`,
    );
    expect(turn.status).toBe("waiting");
    const [approval] = turn.stop_reason?.approval_ids ?? [];
    const { accepted } = await ann.answerApproval(String(approval), {
      decision: "allow",
      scope: "once",
    });
    expect((await ann.waitTurn(accepted)).status).toBe("completed");
  });

  it("discovers the provider's models", async () => {
    const { models } = await ann.listModels({ project: "proj", discover: true });
    const found = models.filter((m) => m.provider === PROVIDER[api].id && m.discovered);
    expect(found.length).toBeGreaterThan(0);
  });
});

describe("fallback between providers of different APIs", () => {
  it.each([
    [529, "overloaded"],
    [429, "rate_limited"],
    [503, "unavailable"],
  ])("moves on when the first answers %i", async (status, reason) => {
    for (const [name, from, to] of [
      ["claude-first", CLAUDE, OPENAI],
      ["openai-first", OPENAI, CLAUDE],
    ] as const) {
      const failing = from.slice(from.indexOf("/") + 1);
      const s = await ann.startSession({ project: "proj", agent: `core/${name}` });
      providers.fail(failing, status);
      try {
        const { turn } = await run(s.id, `SAY from ${to}`);
        expect(turn.status).toBe("completed");
        expect(answers(turn)).toEqual([`from ${to}`]);
        expect(turn.items.find((i) => i.kind === "model_fallback")).toMatchObject({
          from,
          to,
          reason,
        });
      } finally {
        providers.heal(failing);
      }
    }
  });
});

// Claude signs its thinking for the conversation it was made in and wants it back, unchanged, with
// the results of the tools it called (statewalker/statewalker-ai#147).
describe("Claude's thinking", () => {
  it("goes back with the tools' results, step after step, and not in the next turn", async () => {
    const s = await ann.startSession({ project: "proj", model: CLAUDE });
    const { turn, sent } = await run(
      s.id,
      `THINK first\n${read("a.md")}\nTHEN THINK second\n${read("b.md")}\nTHEN THINK third\nSAY done`,
    );
    expect(turn.status).toBe("completed");
    expect(answers(turn)).toEqual(["done"]);
    expect(sent.map(thinkingIn)).toEqual([[], ["first"], ["first", "second"]]);
    const next = await run(s.id, "hello");
    expect(next.turn.status).toBe("completed");
    expect(next.sent.map(thinkingIn)).toEqual([[]]);
  });

  it("stays out of another model's requests after a fallback, and comes back with its own", async () => {
    const s = await ann.startSession({ project: "proj", agent: "core/claude-first" });
    const { turn, sent } = await run(
      s.id,
      [
        `THINK first\n${read("a.md")}`,
        `THEN FAIL ${PROVIDER["anthropic-messages"].model} 529\n${read("b.md")}`,
        "THEN SAY done",
      ].join("\n"),
    );
    expect(turn.status).toBe("completed");
    expect(answers(turn)).toEqual(["done"]);
    const claude = sent.filter((r) => r.api === "anthropic-messages");
    expect(claude.map(thinkingIn)).toEqual([[], ["first"], ["first"]]);
    const openai = sent.filter((r) => r.api === "openai-responses");
    expect(openai).toHaveLength(1);
    expect(openai[0]?.body.input.some((i: { type?: string }) => i.type === "reasoning")).toBe(
      false,
    );
  });
});

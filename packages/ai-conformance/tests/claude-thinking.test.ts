// Claude signs its thinking for the conversation it was made in, and wants it back unchanged with
// the results of the tools it called (statewalker/statewalker-ai#147). From the session API to what
// reaches Claude's Messages API.
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ClaudeBlock,
  type ClaudeRequest,
  type Deployment,
  type FakeClaude,
  fakeClaude,
  login,
  restClient,
  type SessionClient,
  seed,
  startDeployment,
} from "../src/index.js";

const HOST = new URL("../../ai-host-do/", import.meta.url);
const ADMIN_KEY = "conformance-admin-key";
const FIRST = "claude/claude-first";
const SECOND = "claude/claude-second";
const AP = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";

let claude: FakeClaude;
let deployment: Deployment;
let ann: SessionClient;

beforeAll(async () => {
  claude = await fakeClaude();
  deployment = await startDeployment(HOST, {
    DEV_LOGIN: "true",
    ADMIN_KEY,
    CATALOG: JSON.stringify({
      "/core/plugin.json": JSON.stringify({ $schema: AP, name: "core", version: "1.0.0" }),
      "/core/dev.cellb.harness/agents/both.md": `---\nname: both\nmodels: [${FIRST}, ${SECOND}]\n---\nBe brief.\n`,
    }),
    DEFAULT_AGENT: "core/both",
    MODELS: JSON.stringify({
      providers: [{ id: "claude", api: "anthropic-messages", baseUrl: claude.url }],
      models: [{ id: FIRST }, { id: SECOND }],
      default: FIRST,
    }),
  });
  await seed(deployment, ADMIN_KEY, {
    "/proj/a.md": "alpha\n",
    "/proj/.system/access": JSON.stringify({ ann: "owner" }),
  });
  ann = restClient(deployment, await login(deployment, "ann"));
}, 120_000);
afterAll(async () => {
  await deployment?.close();
  await claude?.close();
});

let calls = 0;
const read = (): ClaudeBlock => ({
  type: "tool_use",
  id: `toolu_${++calls}`,
  name: "read",
  input: { path: "a.md" },
});
const thought = (thinking: string): ClaudeBlock => ({
  type: "thinking",
  thinking,
  signature: `signed-${thinking || "empty"}`,
});
const isThinking = (b: ClaudeBlock) => b.type === "thinking" || b.type === "redacted_thinking";
/** The thinking of each of a request's answers that has any. */
const thinkingIn = (request: ClaudeRequest | undefined) =>
  (request?.messages ?? [])
    .map((m) => (Array.isArray(m.content) ? m.content.filter(isThinking) : []))
    .filter((blocks) => blocks.length);

async function run(session: string, content: string) {
  const from = claude.requests.length;
  const turn = await ann.sendMessage(session, { content });
  expect(turn.status).toBe("completed");
  return claude.requests.slice(from);
}

it("sends Claude's thinking back unchanged at every step of the turn, and not in the next", async () => {
  const s = await ann.startSession({ project: "proj" });
  // What current models give by default is the signature alone, with no text.
  const first: ClaudeBlock[] = [thought(""), { type: "text", text: "Looking." }, read()];
  const second: ClaudeBlock[] = [
    thought("again"),
    { type: "redacted_thinking", data: "sealed" },
    read(),
  ];
  claude.script(first, second, [thought("enough"), { type: "text", text: "done" }]);
  const sent = await run(s.id, "read it twice");
  expect(sent.map(thinkingIn)).toEqual([
    [],
    [first.filter(isThinking)],
    [first.filter(isThinking), second.filter(isThinking)],
  ]);
  // The answer goes back whole, its blocks in their order.
  const back = sent[1]?.messages.find((m) => m.role === "assistant");
  expect(back?.content).toMatchObject(first);
  expect((await run(s.id, "hello")).map(thinkingIn)).toEqual([[]]);
});

it("leaves it out for another model after a fallback", async () => {
  const s = await ann.startSession({ project: "proj" });
  const first = [thought("first"), read()];
  claude.script(first, 529, [thought("second"), read()], [{ type: "text", text: "done" }]);
  const sent = await run(s.id, "read it twice");
  const seen = sent.map((r) => [r.model, thinkingIn(r)]);
  expect(seen).toEqual([
    ["claude-first", []],
    ["claude-first", [[first[0]]]],
    ["claude-second", []],
    // Back to the first model: its own thinking, not the other's.
    ["claude-first", [[first[0]]]],
  ]);
});

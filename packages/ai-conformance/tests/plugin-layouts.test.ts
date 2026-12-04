// More plugin layouts (statewalker/statewalker-root#102): a Gemini CLI extension in the deployment's
// catalog, an OpenCode project layout in the workspace's system folder and a pi package among a
// project's plugins, each converted into the standard layout and shown in an agent session's
// `<project>/.agents/` view. Their runnable tools (OpenCode V1 scripts, pi `registerTool` calls)
// are called through Flue and through the session's MCP endpoint; the Gemini extension's
// Streamable HTTP MCP server is offered, its SSE and stdio servers are not. Against the harness's
// own deployment on CellB Node in-process, with the scripted model.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CAN,
  type Deployment,
  type FakeMcp,
  type FakeModel,
  fakeMcp,
  fakeModel,
  login,
  type McpResponse,
  restClient,
  type SessionClient,
  seed,
  startDeployment,
  type Turn,
} from "../src/index.js";

const HOST = new URL("../../ai-host-do/", import.meta.url);
const ADMIN_KEY = "conformance-admin-key";
const TOKEN = "layouts-token-81c2";
/** A `${NAME}` reference, as a plugin file writes it. */
const ref = (name: string) => `$${"{"}${name}}`;
const skill = (name: string) => `---\nname: ${name}\ndescription: ${name}.\n---\nDo ${name}.\n`;

/** The deployment's catalog: a Gemini CLI extension. */
const catalog = (base: string) => ({
  "/gem/gemini-extension.json": JSON.stringify({
    name: "gem",
    version: "1.0.0",
    mcpServers: {
      tracker: { httpUrl: `${base}/mcp`, headers: { Authorization: `Bearer ${ref("GEM_TOKEN")}` } },
      events: { url: `${base}/sse` },
      local: { command: "node", args: ["server.js"] },
    },
    tools: { discoveryCommand: "bin/discover", callCommand: "bin/call" },
  }),
  "/gem/GEMINI.md": "Be brief.",
  "/gem/skills/lint/SKILL.md": skill("lint"),
  "/gem/agents/helper.md": "---\nname: helper\ndescription: Helps.\n---\nGEM-HELPER\n",
  "/gem/commands/sync.toml": 'prompt = "sync"\n',
});

/** The workspace's plugin: an OpenCode project layout. */
const WORKSPACE = {
  "/.system/plugins/oc/.opencode/agents/review.md":
    "---\ndescription: Reviews.\nmode: subagent\n---\nOC-REVIEW\n",
  "/.system/plugins/oc/.opencode/skills/release/SKILL.md": skill("release"),
  "/.system/plugins/oc/.opencode/tools/shout.ts":
    'export default { description: "Shouts", args: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, async execute(a: { text: string }) { return a.text.toUpperCase() + "!"; } };',
  "/.system/plugins/oc/.opencode/commands/test.md": "Run the tests.\n",
};

/** A project's plugin: a pi package, held to the acceptance check. */
const piPackage = (root: string) => ({
  [`${root}/pip/package.json`]: JSON.stringify({
    name: "@acme/pi-tools",
    version: "0.1.0",
    pi: { extensions: ["./extensions"] },
  }),
  [`${root}/pip/extensions/greet.ts`]: `
    import { hello } from "../lib/hello";
    export default function (pi: any) {
      pi.on("session_start", () => {});
      pi.registerTool({
        name: "greet",
        label: "Greet",
        description: "Greets someone",
        parameters: { type: "object", properties: { who: { type: "string" } }, required: ["who"] },
        async execute(_id: string, params: { who: string }) {
          return { content: [{ type: "text", text: hello(params.who) }], details: {} };
        },
      });
    }`,
  [`${root}/pip/lib/hello.ts`]: "export const hello = (who: string) => 'Hello, ' + who + '!';",
  [`${root}/pip/skills/explain/SKILL.md`]: skill("explain"),
  [`${root}/pip/prompts/review.md`]: "Review this.\n",
});

const PROJECT = "layouts";

let model: FakeModel;
let server: FakeMcp;
let deployment: Deployment;

beforeAll(async () => {
  model = await fakeModel();
  server = await fakeMcp(TOKEN);
  deployment = await startDeployment(HOST, {
    MODELS: model.deploymentModels(),
    DEV_LOGIN: "true",
    ADMIN_KEY,
    CATALOG: JSON.stringify(catalog(server.url)),
    DEFAULT_AGENT: "gem/helper",
    SECRETS_KEY: "conformance-secrets-key",
    GEM_TOKEN: TOKEN,
    DEPLOYMENT_SECRETS: JSON.stringify({ GEM_TOKEN: { plugins: ["gem"], hosts: ["127.0.0.1"] } }),
  });
  await seed(deployment, ADMIN_KEY, {
    ...WORKSPACE,
    ...piPackage(`/${PROJECT}/.system/plugins`),
    [`/${PROJECT}/.system/access`]: JSON.stringify({ ann: "owner" }),
  });
}, 120_000);
afterAll(async () => {
  await deployment?.close();
  await model?.close();
  await server?.close();
});

const call = (tool: string, args: unknown) => `CALL ${tool} ${JSON.stringify(args)}`;
const result = (turn: Turn) => turn.items.find((i) => i.kind === "tool_result");

describe("plugins in the Gemini CLI, OpenCode and pi layouts", () => {
  let ann: SessionClient;
  let rpcId = 0;
  const mcp = (session: string, method: string, params?: unknown) =>
    ann.mcp(session, {
      jsonrpc: "2.0",
      id: ++rpcId,
      method,
      ...(params !== undefined ? { params } : {}),
    }) as Promise<McpResponse>;
  const run = async (session: string, tool: string, args: unknown) =>
    result(await ann.sendMessage(session, { content: call(tool, args) }));
  const ls = async (session: string, path: string) =>
    String((await run(session, "bash", { command: `ls ${path}` }))?.output ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .sort();

  beforeAll(async () => {
    ann = restClient(deployment, await login(deployment, "ann"));
    // Converted tools carry no action: they write, and the mode would ask.
    await ann.setMode({ mode: "bypassPermissions" });
  });

  it("shows each layout's skills, agents and tools in the session's .agents/ view", async () => {
    const s = await ann.startSession({ project: PROJECT });
    const root = `/${PROJECT}/.agents`;
    expect(await ls(s.id, `${root}/skills`)).toEqual(["gem", "oc", "pi-tools"]);
    expect(await ls(s.id, `${root}/skills/gem`)).toEqual(["lint"]);
    expect(await ls(s.id, `${root}/skills/oc`)).toEqual(["release"]);
    expect(await ls(s.id, `${root}/skills/pi-tools`)).toEqual(["explain"]);
    expect(await ls(s.id, `${root}/agents`)).toEqual(["gem__helper.md", "oc__review.md"]);
    expect(await ls(s.id, `${root}/tools`)).toEqual([
      "oc__shout.openapi.json",
      "pi-tools__greet.openapi.json",
    ]);
    const doc = await run(s.id, "read", { path: `${root}/tools/pi-tools__greet.openapi.json` });
    expect(String(doc?.output)).toContain('"who"');
  });

  it("calls an OpenCode V1 tool and a pi tool through Flue and the MCP endpoint", async () => {
    const s = await ann.startSession({ project: PROJECT });
    expect(await run(s.id, "oc__shout", { text: "hi" })).toMatchObject({
      isError: false,
      output: "HI!",
    });
    expect(await run(s.id, "pi-tools__greet", { who: "Ann" })).toMatchObject({
      isError: false,
      output: "Hello, Ann!",
    });
    const viaMcp = await mcp(s.id, "tools/call", {
      name: "pi-tools__greet",
      arguments: { who: "Bo" },
    });
    expect(viaMcp.result).toMatchObject({
      isError: false,
      content: [{ type: "text", text: "Hello, Bo!" }],
    });
  });

  it.runIf(CAN.deploymentSecrets)(
    "offers the Gemini extension's Streamable HTTP MCP server's tools, not its SSE or stdio servers'",
    async () => {
      const s = await ann.startSession({ project: PROJECT });
      const listed = await mcp(s.id, "tools/list");
      const names = (listed.result as { tools: { name: string }[] }).tools.map((x) => x.name);
      expect(names.filter((n) => n.startsWith("gem__")).sort()).toEqual([
        "gem__echo_auth",
        "gem__lookup",
        "gem__stamp",
      ]);
      expect(await run(s.id, "gem__lookup", { query: "tides" })).toMatchObject({
        isError: false,
        output: "found: tides",
      });
      expect(server.requests.every((r) => r.url === "/mcp")).toBe(true);
    },
  );
});

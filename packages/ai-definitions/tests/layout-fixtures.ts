// Fixture plugins of the layouts converted since statewalker/statewalker-root#102, one per
// layout, after each tool's primary docs (cited in the package README).
export const SKILL = (name: string) =>
  `---\nname: ${name}\ndescription: The ${name} skill.\n---\nDo ${name}.\n`;

/** A Gemini CLI extension (google-gemini/gemini-cli docs/extensions/reference.md). */
export const GEMINI = {
  "/gem/gemini-extension.json": JSON.stringify({
    name: "gem",
    version: "1.2.0",
    description: "A Gemini extension",
    contextFileName: "GEMINI.md",
    excludeTools: ["run_shell_command"],
    mcpServers: {
      docs: { httpUrl: "https://docs.example.com/mcp", headers: { "X-Team": "a" } },
      events: { url: "https://events.example.com/sse" },
      local: { command: "node", args: ["${extensionPath}${/}server.js"], cwd: "${extensionPath}" },
    },
    tools: { discoveryCommand: "bin/discover", callCommand: "bin/call" },
  }),
  "/gem/GEMINI.md": "Always be brief.",
  "/gem/skills/lint/SKILL.md": SKILL("lint"),
  "/gem/agents/reviewer.md":
    "---\nname: reviewer\ndescription: Reviews code.\nkind: local\ntools: [read_file, mcp_docs_*]\nmodel: gemini-2.5-pro\ntemperature: 0.2\nmax_turns: 10\n---\nReview carefully.\n",
  "/gem/agents/helper.md": "---\nname: helper\ndescription: Helps.\n---\nHelp.\n",
  "/gem/agents/far.md": "---\nname: far\ndescription: Remote.\nkind: remote\n---\n",
  "/gem/commands/gcs/sync.toml": 'prompt = "Sync the bucket"\n',
  "/gem/hooks/hooks.json": "{}",
};

/** An OpenCode project layout (opencode.ai/docs/agents, /docs/skills, /docs/mcp-servers). */
export const OPENCODE = {
  "/oc/opencode.jsonc": `{
    // V1 form: servers directly under "mcp"
    "mcp": {
      "search": { "type": "remote", "url": "https://search.example.com/mcp", "headers": { "Authorization": "Bearer {env:SEARCH_TOKEN}" } },
      "fs": { "type": "local", "command": ["npx", "-y", "fs-mcp"], "environment": { "ROOT": "/" } },
      "off": { "type": "remote", "url": "https://off.example.com/mcp", "enabled": false }
    },
    "agent": { "planner": { "description": "Plans.", "prompt": "Plan first.", "model": "anthropic/claude-x" } }
  }`,
  "/oc/AGENTS.md": "Project rules.",
  "/oc/.opencode/agents/review.md":
    "---\ndescription: Reviews.\nmode: subagent\nmodel: anthropic/claude-x\ntools:\n  write: false\n  bash: false\n---\nReview the diff.\n",
  "/oc/.opencode/agents/team/lead.md":
    "---\ndescription: Leads.\npermissions:\n  - action: edit\n    resource: '*'\n    effect: deny\n---\nLead.\n",
  "/oc/.opencode/skills/release/SKILL.md": SKILL("release"),
  "/oc/.opencode/tools/shout.ts":
    'export default { description: "Shouts", args: { type: "object", properties: { text: { type: "string" } } }, async execute(a: { text: string }) { return a.text.toUpperCase(); } };',
  "/oc/.opencode/commands/test.md": "---\ndescription: Runs tests.\n---\nRun the tests.\n",
  "/oc/.opencode/plugins/acme.ts":
    "export default { id: 'acme', setup(ctx) { ctx.tool.transform((e) => e.add({ name: 'greet' })); } };",
};

/** A pi package (badlogic/pi-mono packages/coding-agent/docs/packages.md, extensions.md). */
export const PI = {
  "/pip/package.json": JSON.stringify({
    name: "@acme/pi-tools",
    version: "0.3.0",
    description: "pi tools",
    keywords: ["pi-package"],
    pi: { extensions: ["./extensions"], skills: ["./skills"], prompts: ["./prompts"] },
  }),
  "/pip/extensions/greet.ts": `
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
  "/pip/extensions/multi/index.ts": `
    export default async function (pi: any) {
      for (const n of ["one", "two"])
        pi.registerTool({ name: "count_" + n, description: "Says " + n, parameters: { type: "object", properties: {} },
          async execute() { return { content: [{ type: "text", text: n }], details: undefined }; } });
    }`,
  "/pip/lib/hello.ts": "export const hello = (who: string) => `Hello, ${who}!`;",
  "/pip/skills/explain/SKILL.md": SKILL("explain"),
  "/pip/prompts/review.md": "Review this: $@",
};

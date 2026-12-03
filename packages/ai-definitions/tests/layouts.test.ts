// More plugin layouts (statewalker/statewalker-root#102): Gemini CLI extensions, OpenCode project
// layouts and pi packages, each converted into the standard layout. What can't be converted or run
// is listed as unavailable, with a reason, never dropped silently.
import { readText, writeText } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import {
  catalogAgents,
  catalogMcpServers,
  catalogSkills,
  catalogUnavailable,
  loadPlugins,
  parseAgent,
  readPlugin,
} from "../src/index.js";
import { GEMINI, OPENCODE, PI, SKILL } from "./layout-fixtures.js";
import { STABLE_AP, STABLE_CC } from "./stable-fixtures.js";

async function sources(files: Record<string, string>): Promise<MemFilesApi> {
  const fs = new MemFilesApi();
  for (const [path, text] of Object.entries(files)) await writeText(fs, path, text);
  return fs;
}

async function filesOf(fs: MemFilesApi, dir = "/"): Promise<string[]> {
  const out: string[] = [];
  for await (const e of fs.list(dir, { recursive: true })) if (e.kind === "file") out.push(e.path);
  return out.sort();
}

describe("Gemini CLI extensions", () => {
  it("loads into the catalog in the standard layout", async () => {
    const catalog = new MemFilesApi();
    const { plugins, problems } = await loadPlugins(await sources(GEMINI), catalog);
    expect(plugins.map((p) => p.name)).toEqual(["gem"]);
    expect((await readPlugin(await sources(GEMINI), "/gem")).plugin?.layout).toBe("gemini");
    expect(JSON.parse(await readText(catalog, "/gem/plugin.json"))).toEqual({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "gem",
      version: "1.2.0",
      description: "A Gemini extension",
    });
    expect(await catalogSkills(catalog)).toEqual(["gem/lint"]);
    expect(await catalogAgents(catalog)).toEqual(["gem/helper", "gem/reviewer"]);
    const reviewer = parseAgent(
      "gem",
      "reviewer",
      await readText(catalog, "/gem/dev.cellb.harness/agents/reviewer.md"),
    );
    expect(reviewer).toMatchObject({
      description: "Reviews code.",
      models: ["gemini-2.5-pro"],
      tools: ["gem/*"],
      instructions: "Review carefully.\n",
    });
    // Without `tools`, a Gemini sub-agent inherits every tool.
    const helper = parseAgent(
      "gem",
      "helper",
      await readText(catalog, "/gem/dev.cellb.harness/agents/helper.md"),
    );
    expect(helper.tools).toEqual(["*"]);
    expect(problems.join("\n")).toMatch(/excludeTools/);
  });

  it("writes its MCP servers into mcp.json: Streamable HTTP runs, SSE and stdio answer ENOSYS", async () => {
    const catalog = new MemFilesApi();
    await loadPlugins(await sources(GEMINI), catalog);
    const mcp = JSON.parse(await readText(catalog, "/gem/mcp.json"));
    expect(mcp.mcpServers.docs).toEqual({
      type: "streamable-http",
      url: "https://docs.example.com/mcp",
      headers: { "X-Team": "a" },
    });
    expect(mcp.mcpServers.events).toMatchObject({ type: "sse" });
    // `${extensionPath}` is the plugin's root: Agent Plugins' `${PLUGIN_ROOT}`.
    expect(mcp.mcpServers.local).toEqual({
      type: "stdio",
      command: "node",
      args: ["${PLUGIN_ROOT}/server.js"],
      cwd: "${PLUGIN_ROOT}",
    });
    const servers = await catalogMcpServers(catalog);
    expect(servers.find((s) => s.server === "docs")?.problem).toBeUndefined();
    expect(servers.find((s) => s.server === "events")?.problem).toMatch(/ENOSYS/);
    expect(servers.find((s) => s.server === "local")?.problem).toMatch(/ENOSYS/);
  });

  it("lists what can't run as unavailable, with plugin, component and reason", async () => {
    const catalog = new MemFilesApi();
    const { problems } = await loadPlugins(await sources(GEMINI), catalog);
    const unavailable = await catalogUnavailable(catalog);
    const byKind = (kind: string) => unavailable.filter((u) => u.kind === kind);
    expect(byKind("tool")).toEqual([
      expect.objectContaining({
        plugin: "gem",
        name: "discovered tools",
        reason: expect.stringMatching(/process executor/),
      }),
    ]);
    expect(byKind("command").map((u) => u.name)).toEqual(["gcs:sync"]);
    expect(byKind("context").map((u) => u.name)).toEqual(["GEMINI.md"]);
    expect(byKind("agent").map((u) => u.name)).toEqual(["far"]);
    expect(byKind("hook").map((u) => u.name)).toEqual(["hooks/hooks.json"]);
    for (const u of unavailable)
      expect(problems).toContain(`gem: ${u.kind} '${u.name}' is unavailable: ${u.reason}`);
  });
});

describe("OpenCode project layouts", () => {
  it("loads agents, skills, tools and remote MCP servers into the standard layout", async () => {
    const catalog = new MemFilesApi();
    const { plugins } = await loadPlugins(await sources(OPENCODE), catalog);
    expect(plugins.map((p) => p.name)).toEqual(["oc"]);
    expect((await readPlugin(await sources(OPENCODE), "/oc")).plugin?.layout).toBe("opencode");
    expect(await catalogSkills(catalog)).toEqual(["oc/release"]);
    // Nested agent paths flattened into a valid name; JSON agents read too.
    expect(await catalogAgents(catalog)).toEqual(["oc/planner", "oc/review", "oc/team-lead"]);
    const review = parseAgent(
      "oc",
      "review",
      await readText(catalog, "/oc/dev.cellb.harness/agents/review.md"),
    );
    expect(review).toMatchObject({
      description: "Reviews.",
      models: ["anthropic/claude-x"],
      tools: ["*"],
      instructions: "Review the diff.\n",
    });
    expect(review.mode).toBeUndefined();
    const planner = parseAgent(
      "oc",
      "planner",
      await readText(catalog, "/oc/dev.cellb.harness/agents/planner.md"),
    );
    expect(planner.instructions).toBe("Plan first.\n");
    // V1 tools: the file name is the tool's name, built by the builder as OpenCode-style tools.
    expect(await filesOf(catalog, "/oc/dev.cellb.harness/tools")).toEqual([
      "/oc/dev.cellb.harness/tools/shout.ts",
    ]);
    const mcp = JSON.parse(await readText(catalog, "/oc/mcp.json"));
    expect(mcp.mcpServers.search).toEqual({
      type: "streamable-http",
      url: "https://search.example.com/mcp",
      headers: { Authorization: "Bearer ${SEARCH_TOKEN}" },
    });
    expect(mcp.mcpServers.fs).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "fs-mcp"],
      env: { ROOT: "/" },
    });
    expect(mcp.mcpServers.off).toBeUndefined();
    const servers = await catalogMcpServers(catalog);
    expect(servers.find((s) => s.server === "search")?.problem).toBeUndefined();
    expect(servers.find((s) => s.server === "fs")?.problem).toMatch(/ENOSYS/);
  });

  it("reads the V2 `mcp.servers` form", async () => {
    const src = await sources({
      "/v2/opencode.json": JSON.stringify({
        mcp: { servers: { api: { type: "remote", url: "https://api.example.com/mcp" } } },
      }),
      "/v2/.opencode/skills/a/SKILL.md": SKILL("a"),
    });
    const catalog = new MemFilesApi();
    await loadPlugins(src, catalog);
    expect(JSON.parse(await readText(catalog, "/v2/mcp.json")).mcpServers).toEqual({
      api: { type: "streamable-http", url: "https://api.example.com/mcp" },
    });
  });

  it("lists commands, code-registered plugins, context and disabled servers as unavailable", async () => {
    const catalog = new MemFilesApi();
    const { problems } = await loadPlugins(await sources(OPENCODE), catalog);
    const unavailable = await catalogUnavailable(catalog);
    expect(unavailable.map((u) => `${u.kind}:${u.name}`).sort()).toEqual([
      "command:test",
      "context:AGENTS.md",
      "mcp-server:off",
      "plugin:acme",
    ]);
    expect(unavailable.find((u) => u.kind === "plugin")?.reason).toMatch(/setup\(ctx\)/);
    for (const u of unavailable)
      expect(problems).toContain(`oc: ${u.kind} '${u.name}' is unavailable: ${u.reason}`);
  });
});

describe("pi packages", () => {
  it("loads skills, and the extensions' sources for the builder to discover their tools", async () => {
    const catalog = new MemFilesApi();
    const { plugins } = await loadPlugins(await sources(PI), catalog);
    // The npm scope is dropped from the name.
    expect(plugins.map((p) => p.name)).toEqual(["pi-tools"]);
    expect((await readPlugin(await sources(PI), "/pip")).plugin?.layout).toBe("pi");
    expect(JSON.parse(await readText(catalog, "/pi-tools/plugin.json"))).toMatchObject({
      name: "pi-tools",
      version: "0.3.0",
      description: "pi tools",
    });
    expect(await catalogSkills(catalog)).toEqual(["pi-tools/explain"]);
    expect(JSON.parse(await readText(catalog, "/pi-tools/dev.cellb.harness/pi.json"))).toEqual({
      extensions: ["extensions/greet.ts", "extensions/multi/index.ts"],
    });
    expect(await filesOf(catalog, "/pi-tools/dev.cellb.harness/tools")).toEqual([
      "/pi-tools/dev.cellb.harness/tools/pi/extensions/greet.ts",
      "/pi-tools/dev.cellb.harness/tools/pi/extensions/multi/index.ts",
      "/pi-tools/dev.cellb.harness/tools/pi/lib/hello.ts",
      "/pi-tools/dev.cellb.harness/tools/pi/package.json",
    ]);
    const unavailable = await catalogUnavailable(catalog);
    expect(unavailable.map((u) => `${u.kind}:${u.name}`)).toEqual(["prompt:review"]);
  });

  it("finds a package by its conventional folders, without a manifest", async () => {
    const src = await sources({
      "/bare/extensions/x.js": "export default function (pi) {}",
      "/bare/extensions/notes.md": "not code",
    });
    const read = await readPlugin(src, "/bare");
    expect(read.plugin?.layout).toBe("pi");
    expect(read.plugin?.name).toBe("bare");
    expect(new TextDecoder().decode(read.plugin?.files.get("dev.cellb.harness/pi.json"))).toContain(
      '"extensions/x.js"',
    );
  });
});

describe("the layouts loaded before", () => {
  it("keep their detection: a folder with only skills is still a Claude Code plugin", async () => {
    const read = await readPlugin(await sources({ "/t/skills/a/SKILL.md": SKILL("a") }), "/t");
    expect(read.plugin?.layout).toBe("claude-code");
  });
});

describe("the plugin hash of the layouts loaded before", () => {
  it.each([
    [
      "Agent Plugins 1.0",
      STABLE_AP,
      "/notes",
      "e77cc1dc0f66e95fc3b6cff71d0a6427d04bd01e5daa94c6c61fa13f012ef3a9",
    ],
    [
      "Claude Code",
      STABLE_CC,
      "/review",
      "2d67f000ffbf835f6cf29576837706c12c7268415f6116a8aa6b3ab83efc75a8",
    ],
  ])("is unchanged for %s", async (_layout, files, dir, hash) => {
    const read = await readPlugin(await sources(files), dir);
    expect(read.problems).toEqual([]);
    expect(read.plugin?.hash).toBe(hash);
  });
});

describe("detection between the layouts (merge-gate finding on statewalker-ai#111)", () => {
  it("keeps a manifest-less Claude Code plugin with a prompts/ folder a Claude Code plugin", async () => {
    const src = await sources({
      "/p/agents/rev.md": "---\nname: rev\ndescription: Reviews.\n---\nReview.\n",
      "/p/skills/s/SKILL.md": SKILL("s"),
      "/p/.mcp.json": JSON.stringify({
        mcpServers: { x: { type: "http", url: "https://x.example.com/mcp" } },
      }),
      "/p/prompts/README.md": "notes",
    });
    const read = await readPlugin(src, "/p");
    expect(read.plugin?.layout).toBe("claude-code");
    expect([...(read.plugin?.files.keys() ?? [])].sort()).toEqual([
      "dev.cellb.harness/agents/rev.md",
      "mcp.json",
      "plugin.json",
      "skills/s/SKILL.md",
    ]);
  });

  it("reads or lists the Claude Code parts at the root of an OpenCode project, never drops them", async () => {
    const src = await sources({
      "/q/.opencode/skills/a/SKILL.md": SKILL("a"),
      "/q/skills/b/SKILL.md": SKILL("b"),
      "/q/agents/rev.md": "---\nname: rev\n---\nReview.\n",
      "/q/.mcp.json": "{}",
    });
    const read = await readPlugin(src, "/q");
    expect(read.plugin?.layout).toBe("opencode");
    const files = [...(read.plugin?.files.keys() ?? [])];
    expect(files).toEqual(expect.arrayContaining(["skills/a/SKILL.md", "skills/b/SKILL.md"]));
    expect(read.problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^q: agent 'agents\/' is unavailable: /),
        expect.stringMatching(/^q: mcp-server '\.mcp\.json' is unavailable: /),
      ]),
    );
  });
});

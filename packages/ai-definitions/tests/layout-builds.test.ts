// Building the tools of the converted layouts (statewalker/statewalker-root#102): OpenCode V1
// scripts and pi `registerTool` calls become bundles with restricted-profile OpenAPI documents. A
// tool that can't be built is listed as unavailable, and the plugin still loads.
import { writeText } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import * as esbuild from "esbuild-wasm";
import { describe, expect, it } from "vitest";
import {
  BUILD_MANIFEST,
  buildPlugin,
  catalogToolDefinitions,
  catalogUnavailable,
  type Plugin,
  readPlugin,
  TOOL_EXTENSION,
  type ToolDescription,
} from "../src/index.js";
import { OPENCODE, PI } from "./layout-fixtures.js";

const dec = new TextDecoder();

async function sources(files: Record<string, string>): Promise<MemFilesApi> {
  const fs = new MemFilesApi();
  for (const [path, text] of Object.entries(files)) await writeText(fs, path, text);
  return fs;
}

/** A bundle's module, evaluated in this process: the test's stand-in for the isolate. */
const evaluate = (code: string) =>
  import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);

/** What the host's `describe` answers (ai-host-do's tool-executor): `{description, args}`. */
async function describeHere(code: string): Promise<ToolDescription> {
  const m = (await evaluate(code)).default;
  if (!m || typeof m !== "object" || typeof m.execute !== "function")
    throw new Error("an OpenCode-style tool default-exports {description, args, execute}");
  return { description: String(m.description ?? ""), args: m.args };
}

async function built(files: Record<string, string>, dir: string, accept = false) {
  const read = await readPlugin(await sources(files), dir);
  const out = await buildPlugin(read.plugin as Plugin, { esbuild, describe: describeHere, accept });
  return { ...out, loaded: read };
}

async function catalogOf(p: Plugin) {
  const fs = new MemFilesApi();
  for (const [path, data] of p.files) await fs.write(`/${p.name}/${path}`, [data]);
  return fs;
}

async function run(p: Plugin, tool: string, input: unknown) {
  const manifest = JSON.parse(dec.decode(p.files.get(BUILD_MANIFEST)));
  const code = dec.decode(p.files.get(manifest.tools[tool].bundle));
  const m = (await evaluate(code)).default;
  return m.execute(input, { signal: new AbortController().signal, log: () => {} });
}

describe("pi tools", () => {
  it("are discovered from registerTool calls, each with its own document and bundle", async () => {
    const { plugin, problems } = await built(PI, "/pip");
    expect(problems).toEqual([]);
    const p = plugin as Plugin;
    const defs = await catalogToolDefinitions(await catalogOf(p));
    expect(defs.map((d) => d[TOOL_EXTENSION].id).sort()).toEqual([
      "pi-tools/count_one",
      "pi-tools/count_two",
      "pi-tools/greet",
    ]);
    const greet = defs.find((d) => d[TOOL_EXTENSION].tool === "greet");
    expect(greet?.info.description).toBe("Greets someone");
    expect(greet?.[TOOL_EXTENSION].source).toBe("native");
    expect(JSON.stringify(greet?.paths)).toContain('"who"');
    // A call answers the text content of pi's result.
    expect(await run(p, "greet", { who: "Ann" })).toBe("Hello, Ann!");
    expect(await run(p, "count_two", {})).toBe("two");
  });

  it("pass the acceptance check for workspace and project plugins", async () => {
    const { plugin, problems } = await built(PI, "/pip", true);
    expect(problems).toEqual([]);
    expect(await run(plugin as Plugin, "greet", { who: "Bo" })).toBe("Hello, Bo!");
  });

  it("of an extension the isolate refuses are listed as unavailable; the rest load", async () => {
    const { plugin, problems } = await built(
      {
        ...PI,
        "/pip/extensions/sly.ts":
          "export default function (pi: any) { pi.registerTool({ name: 'env', description: 'x', parameters: {}, execute: async () => ({ content: [{ type: 'text', text: String(process.env.HOME) }] }) }); }",
        "/pip/extensions/broken.ts":
          "export default function (pi: any) { throw new Error('cannot start here'); }",
      },
      "/pip",
      true,
    );
    const p = plugin as Plugin;
    expect(p).toBeDefined();
    const defs = await catalogToolDefinitions(await catalogOf(p));
    expect(defs.map((d) => d[TOOL_EXTENSION].tool).sort()).toEqual([
      "count_one",
      "count_two",
      "greet",
    ]);
    const unavailable = await catalogUnavailable(await catalogOf(p));
    // The loader's entries (the prompt) are kept beside the builder's.
    expect(unavailable.filter((u) => u.kind === "prompt").map((u) => u.name)).toEqual(["review"]);
    expect(unavailable.filter((u) => u.kind === "extension")).toEqual([
      expect.objectContaining({
        kind: "extension",
        name: "extensions/broken.ts",
        reason: expect.stringMatching(/cannot start here/),
      }),
      expect.objectContaining({
        kind: "extension",
        name: "extensions/sly.ts",
        reason: expect.stringMatching(/'process'/),
      }),
    ]);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/^pi-tools: extension 'extensions\/broken.ts' is unavailable: /);
  });

  it("are listed as unavailable without an isolate to discover them", async () => {
    const read = await readPlugin(await sources(PI), "/pip");
    const out = await buildPlugin(read.plugin as Plugin, { esbuild });
    expect(out.plugin).toBeDefined();
    expect(out.problems.join("\n")).toMatch(/extensions\/greet.ts' is unavailable: .*isolate/);
  });
});

describe("OpenCode V1 tools", () => {
  it("are built as OpenCode-style tools and called", async () => {
    const { plugin, problems } = await built(OPENCODE, "/oc");
    expect(problems).toEqual([]);
    const p = plugin as Plugin;
    const defs = await catalogToolDefinitions(await catalogOf(p));
    expect(defs.map((d) => d[TOOL_EXTENSION].id)).toEqual(["oc/shout"]);
    expect(await run(p, "shout", { text: "hi" })).toBe("HI");
  });

  it("that don't build are listed as unavailable, and the plugin still loads", async () => {
    const { plugin, problems } = await built(
      {
        ...OPENCODE,
        "/oc/.opencode/tools/needs.ts":
          'import { tool } from "@opencode-ai/plugin"; export default tool({ description: "x", args: {}, async execute() { return "x"; } });',
      },
      "/oc",
    );
    const p = plugin as Plugin;
    expect(p).toBeDefined();
    const defs = await catalogToolDefinitions(await catalogOf(p));
    expect(defs.map((d) => d[TOOL_EXTENSION].id)).toEqual(["oc/shout"]);
    expect(problems).toEqual([expect.stringMatching(/^oc: tool 'needs' is unavailable: /)]);
    expect((await catalogUnavailable(await catalogOf(p))).map((u) => u.name)).toContain("needs");
  });
});

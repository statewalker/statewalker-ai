// More plugin layouts (statewalker/statewalker-root#102), each converted into the standard layout
// (./loader.ts). The facts per layout are in statewalker-root's
// `subjects/ai-harness/research/plugin-and-tool-layouts.md`, from each tool's own docs:
//
// - Gemini CLI extensions (google-gemini/gemini-cli `docs/extensions/reference.md`,
//   `docs/core/subagents.md`, `docs/tools/mcp-server.md`): `gemini-extension.json` at the root,
//   `skills/`, `agents/*.md`, inline `mcpServers` (`httpUrl` is Streamable HTTP, `url` SSE,
//   `command` stdio), `commands/**/*.toml`, `hooks/hooks.json`, a context file (`GEMINI.md`).
// - OpenCode (opencode.ai/docs/agents, /docs/skills, /docs/mcp-servers, /v1/docs/custom-tools): a
//   project's `.opencode/` with `agents/` (a nested path is the id), `skills/<id>/SKILL.md`,
//   `tools/<name>.ts|js` (V1: the file name is the tool's name), `commands/`, `plugins/` (code),
//   and `opencode.json[c]`'s `mcp` (V1: servers under `mcp`; V2: under `mcp.servers`).
// - pi packages (badlogic/pi-mono `packages/coding-agent/docs/packages.md`, `extensions.md`): a
//   `package.json` `pi` key naming `extensions`, `skills`, `prompts`, `themes`, or those
//   conventional folders; extensions are `*.ts|js` or `*/index.ts|js`, each default-exporting
//   `(pi) => …` that calls `pi.registerTool({name, description, parameters, execute})`. Their tools
//   are discovered by the builder (./builder.ts), which evaluates them in its isolate.
//
// What can't be converted or run is listed as unavailable (./unavailable.ts) with the reason.
import type { FilesApi } from "@statewalker/webrun-files";
import { formatFrontMatter } from "./front-matter.js";
import {
  AGENT_PLUGINS_SCHEMA,
  addSkill,
  addSkills,
  type Builder,
  bytesOf,
  children,
  EXTENSION,
  filesUnder,
  inside,
  isDir,
  isFile,
  isItemName,
  isPluginName,
  join,
  json,
  listOf,
  MCP_SCHEMA,
  manifestFields,
  mcpOf,
  parseFrontMatterSafe,
  Rejected,
  readJson,
} from "./loader.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

// Literals, not built from EXTENSION: ./loader.ts imports this module, so its constants may not be
// set yet while this one is evaluated.
/** Where pi extensions' sources go, under the tools folder, so the builder can bundle them. */
export const PI_SOURCES = "dev.cellb.harness/tools/pi";
/** The pi extensions of a plugin, by path relative to PI_SOURCES. */
export const PI_MANIFEST = "dev.cellb.harness/pi.json";

/** A name made into a valid item name (a-z 0-9 -), or undefined when nothing is left. */
export function itemNameOf(raw: string): string | undefined {
  const name = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return name && isItemName(name) ? name : undefined;
}

/** Every string in a JSON value, rewritten by `f`. */
function mapStrings(v: unknown, f: (s: string) => string): unknown {
  if (typeof v === "string") return f(v);
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, f));
  if (v && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, f)]));
  return v;
}

/** An agent's tool list in the harness's terms: Flue's tools stand for the host's own. */
function agentFile(name: string, data: Record<string, unknown>, body: string): Uint8Array {
  return enc.encode(formatFrontMatter({ name, ...data }, body));
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/** `mcp.json`, written when there are servers. */
function addMcp(servers: Record<string, unknown>, b: Builder) {
  if (Object.keys(servers).length)
    b.add("mcp.json", json({ $schema: MCP_SCHEMA, mcpServers: mcpOf(servers, b) }));
}

/** The plugin's `plugin.json`, from what its own manifest says. */
function addManifest(fields: Record<string, unknown>, b: Builder) {
  b.add("plugin.json", json({ $schema: AGENT_PLUGINS_SCHEMA, name: b.name, ...fields }));
}

/**
 * Copies a folder of packages (`node_modules`) the plugin's scripts import, when it fits the
 * plugin's limits; otherwise it is left out and reported (the scripts that need it then don't
 * build, and are listed as unavailable).
 */
async function addPackages(fs: FilesApi, from: string, to: string, b: Builder) {
  const files = await filesUnder(fs, from);
  if (!files.length) return;
  let bytes = 0;
  for (const rel of files)
    bytes += ((await fs.stats(join(from, rel))) as { size?: number } | undefined)?.size ?? 0;
  const room = b.room();
  if (files.length > room.files || bytes > room.bytes) {
    b.problem(`${from.split("/").pop()} is too large to carry (${bytes} bytes); left out`);
    return;
  }
  for (const rel of files) {
    try {
      b.add(`${to}/${rel}`, await bytesOf(fs, join(from, rel)));
    } catch (e) {
      if (!(e instanceof Rejected)) throw e;
      b.problem(`${from.split("/").pop()}/${rel}: ${e.message}; left out`);
    }
  }
}

// --- Gemini CLI ---------------------------------------------------------------------------------

/** A Gemini MCP server in the standard form: `httpUrl` Streamable HTTP, `url` SSE, `command` stdio. */
function geminiServer(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof raw.httpUrl === "string") {
    out.type = "streamable-http";
    out.url = raw.httpUrl;
  } else if (typeof raw.url === "string") {
    out.type = "sse";
    out.url = raw.url;
  } else if (typeof raw.command === "string") {
    out.type = "stdio";
    out.command = raw.command;
    if (raw.args !== undefined) out.args = raw.args;
    if (raw.env !== undefined) out.env = raw.env;
    if (raw.cwd !== undefined) out.cwd = raw.cwd;
  }
  if (out.type !== "stdio" && isObject(raw.headers)) out.headers = raw.headers;
  // `${extensionPath}` is the plugin's root (Agent Plugins' `${PLUGIN_ROOT}`), `${/}` the separator.
  return mapStrings(out, (s) =>
    s.replaceAll("${extensionPath}", "${PLUGIN_ROOT}").replaceAll("${/}", "/"),
  ) as Record<string, unknown>;
}

/** A Gemini sub-agent's front matter in the harness's terms. */
function convertGeminiAgent(data: Record<string, unknown>, plugin: string) {
  const out: Record<string, unknown> = {};
  if (typeof data.description === "string") out.description = data.description;
  if (typeof data.model === "string" && data.model !== "inherit") out.models = [data.model];
  // Without `tools`, a sub-agent inherits every tool. Gemini's own tools (read_file, …) are
  // Flue's, always there; its MCP tools (`mcp_*`) are this plugin's.
  if (data.tools === undefined) out.tools = ["*"];
  else {
    const tools = listOf(data.tools).map((t) => String(t).trim());
    const kept: string[] = [];
    if (tools.includes("*")) kept.push("*");
    if (tools.some((t) => t.startsWith("mcp_"))) kept.push(`${plugin}/*`);
    out.tools = kept;
  }
  return out;
}

export async function readGemini(
  fs: FilesApi,
  dir: string,
  manifest: Record<string, unknown>,
  b: Builder,
) {
  const known = ["name", "version", "description", "mcpServers", "contextFileName", "tools"];
  for (const key of Object.keys(manifest))
    if (!known.includes(key)) b.problem(`manifest field '${key}' ignored`);
  const fields = manifestFields({
    ...(manifest.version !== undefined ? { version: manifest.version } : {}),
    ...(manifest.description !== undefined ? { description: manifest.description } : {}),
  });
  addManifest(fields, b);
  await addSkills(fs, join(dir, "skills"), b);
  for (const file of await children(fs, join(dir, "agents"), "file")) {
    if (!file.endsWith(".md")) continue;
    const path = join(dir, `agents/${file}`);
    const { data, body } = parseFrontMatterSafe(dec.decode(await bytesOf(fs, path)), path, b);
    if (!data) continue;
    const raw = typeof data.name === "string" ? data.name : file.slice(0, -3);
    const name = itemNameOf(raw);
    if (!name) {
      b.problem(`agent '${raw}' is not a valid name; skipped`);
      continue;
    }
    if (data.kind === "remote") {
      b.unavailableItem("agent", name, "remote (A2A) Gemini agents are not supported");
      continue;
    }
    if (data.mcpServers !== undefined)
      b.problem(`agent '${name}': its own mcpServers are not read; the plugin's are`);
    b.add(
      `${EXTENSION}/agents/${name}.md`,
      agentFile(name, convertGeminiAgent(data, b.name), body),
    );
  }
  const servers: Record<string, unknown> = {};
  if (isObject(manifest.mcpServers))
    for (const [name, raw] of Object.entries(manifest.mcpServers))
      servers[name] = isObject(raw) ? geminiServer(raw) : raw;
  addMcp(servers, b);
  // Tools discovered and called by shell commands need a process to run them.
  const tools = manifest.tools as Record<string, unknown> | undefined;
  if (isObject(tools) && (tools.discoveryCommand !== undefined || tools.callCommand !== undefined))
    b.unavailableItem(
      "tool",
      "discovered tools",
      "needs a process executor: Gemini CLI runs tools.discoveryCommand and tools.callCommand as shell commands, which the harness's code executors don't run",
    );
  for (const rel of await filesUnder(fs, join(dir, "commands")))
    if (rel.endsWith(".toml"))
      b.unavailableItem(
        "command",
        rel.slice(0, -5).split("/").join(":"),
        "the catalog has no slot for commands",
      );
  for (const file of listOf(manifest.contextFileName ?? "GEMINI.md")) {
    const path = inside(dir, String(file), b);
    if (path && (await isFile(fs, path)))
      b.unavailableItem("context", String(file), "the catalog has no slot for context files");
  }
  if (await isFile(fs, join(dir, "hooks/hooks.json")))
    b.unavailableItem("hook", "hooks/hooks.json", "the harness does not run plugin hooks");
}

// --- OpenCode -----------------------------------------------------------------------------------

/** JSONC as JSON: comments and trailing commas removed, strings kept as written. */
export function stripJsonc(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i++;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** OpenCode's `{env:NAME}` as the gateway's `${NAME}`. */
const envRefs = (v: unknown) =>
  mapStrings(v, (s) => s.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, "${$1}"));

/** An OpenCode MCP server in the standard form, or why it is left out. */
function openCodeServer(raw: Record<string, unknown>): Record<string, unknown> | string {
  if (raw.disabled === true || raw.enabled === false) return "it is disabled";
  if (raw.type === "remote" && typeof raw.url === "string") {
    const out: Record<string, unknown> = { type: "streamable-http", url: raw.url };
    if (isObject(raw.headers)) out.headers = raw.headers;
    return envRefs(out) as Record<string, unknown>;
  }
  if (raw.type === "local" && Array.isArray(raw.command) && typeof raw.command[0] === "string") {
    const [command, ...args] = raw.command.map(String);
    const out: Record<string, unknown> = { type: "stdio", command, args };
    if (isObject(raw.environment)) out.env = raw.environment;
    if (typeof raw.cwd === "string") out.cwd = raw.cwd;
    return envRefs(out) as Record<string, unknown>;
  }
  return "it is neither a remote server with a url nor a local one with a command";
}

/** OpenCode's own tools (V1 names): Flue's stand for them. */
const OPENCODE_BUILT_IN = new Set([
  "bash",
  "edit",
  "write",
  "read",
  "grep",
  "glob",
  "list",
  "patch",
  "multiedit",
  "todowrite",
  "todoread",
  "webfetch",
  "websearch",
  "skill",
  "task",
  "question",
]);

/** An OpenCode agent's front matter (V1 or V2 field names) in the harness's terms. */
function convertOpenCodeAgent(data: Record<string, unknown>, plugin: string) {
  const out: Record<string, unknown> = {};
  if (typeof data.description === "string") out.description = data.description;
  if (typeof data.model === "string") out.models = [data.model];
  // Agents have every tool unless V1's `tools` map turns all off (`"*": false`); then only the
  // tools it turns on, this plugin's own (`<server>_*` MCP tools: the plugin's).
  const tools = data.tools;
  if (isObject(tools) && tools["*"] === false) {
    const kept = new Set<string>();
    for (const [name, on] of Object.entries(tools)) {
      if (on !== true || name === "*" || OPENCODE_BUILT_IN.has(name)) continue;
      kept.add(name.includes("*") || name.includes("_") ? `${plugin}/*` : `${plugin}/${name}`);
    }
    out.tools = [...kept];
  } else out.tools = ["*"];
  return out;
}

/** The first of `names` that is a folder under `dir` (OpenCode reads `agents/` and `agent/`). */
async function firstDir(fs: FilesApi, dir: string, names: string[]) {
  for (const n of names) if (await isDir(fs, join(dir, n))) return join(dir, n);
  return undefined;
}

export async function readOpenCode(fs: FilesApi, dir: string, b: Builder) {
  const oc = join(dir, ".opencode");
  addManifest({}, b);
  let config: Record<string, unknown> = {};
  for (const path of [
    "opencode.jsonc",
    "opencode.json",
    ".opencode/opencode.jsonc",
    ".opencode/opencode.json",
  ]) {
    if (!(await isFile(fs, join(dir, path)))) continue;
    try {
      const v = JSON.parse(stripJsonc(dec.decode(await bytesOf(fs, join(dir, path)))));
      if (isObject(v)) config = { ...config, ...v };
    } catch {
      b.problem(`${path} is not JSON; ignored`);
    }
  }
  // Skills: `.opencode/skills/`, and a root `skills/` (OpenCode also reads `.agents/skills`, and a
  // project can be a Claude Code plugin too).
  const skills = await firstDir(fs, oc, ["skills", "skill"]);
  if (skills) await addSkills(fs, skills, b);
  await addSkills(fs, join(dir, "skills"), b);
  // A Claude Code plugin's other parts at the root are not read in an OpenCode project: listed.
  if (await isDir(fs, join(dir, "agents")))
    b.unavailableItem(
      "agent",
      "agents/",
      "a Claude Code agents folder is not read in an OpenCode project; use .opencode/agents/",
    );
  if (await isFile(fs, join(dir, ".mcp.json")))
    b.unavailableItem(
      "mcp-server",
      ".mcp.json",
      "a Claude Code .mcp.json is not read in an OpenCode project; use opencode.json's mcp",
    );
  // Agents: Markdown files (a nested path is the id) and the config's `agent` entries.
  const agents = new Map<string, Uint8Array>();
  const addAgent = (raw: string, data: Record<string, unknown>, body: string) => {
    const name = itemNameOf(raw);
    if (!name) return b.problem(`agent '${raw}' is not a valid name; skipped`);
    if (data.disabled === true || data.disable === true)
      return b.problem(`agent '${name}' is disabled; skipped`);
    const instructions =
      body.trim() || typeof (data.system ?? data.prompt) !== "string"
        ? body
        : `${String(data.system ?? data.prompt)}\n`;
    agents.set(name, agentFile(name, convertOpenCodeAgent(data, b.name), instructions));
  };
  const agentDir = await firstDir(fs, oc, ["agents", "agent"]);
  if (agentDir)
    for (const rel of await filesUnder(fs, agentDir)) {
      if (!rel.endsWith(".md")) continue;
      const path = join(agentDir, rel);
      const { data, body } = parseFrontMatterSafe(dec.decode(await bytesOf(fs, path)), path, b);
      if (!data) continue;
      addAgent(typeof data.name === "string" ? data.name : rel.slice(0, -3), data, body);
    }
  if (isObject(config.agent))
    for (const [raw, data] of Object.entries(config.agent))
      if (isObject(data) && !agents.has(itemNameOf(raw) ?? "")) {
        const prompt = data.prompt ?? data.system;
        if (typeof prompt === "string" && /^\{file:.*\}$/.test(prompt)) {
          const path = inside(dir, prompt.slice(6, -1), b);
          const text = path && (await isFile(fs, path)) ? dec.decode(await bytesOf(fs, path)) : "";
          addAgent(raw, data, text);
        } else addAgent(raw, data, "");
      }
  for (const [name, data] of [...agents].sort(([a], [z]) => (a < z ? -1 : 1)))
    b.add(`${EXTENSION}/agents/${name}.md`, data);
  // V1 tools: `tools/<name>.ts|js`, the file name the tool's name; the builder builds them as
  // OpenCode-style tools. Their helpers and packages come along.
  const tools = await firstDir(fs, oc, ["tools", "tool"]);
  if (tools)
    for (const rel of await filesUnder(fs, tools))
      b.add(`${EXTENSION}/tools/${rel}`, await bytesOf(fs, join(tools, rel)));
  if (tools) await addPackages(fs, join(oc, "node_modules"), `${EXTENSION}/tools/node_modules`, b);
  // MCP servers: V1 under `mcp`, V2 under `mcp.servers`.
  const mcp = isObject(config.mcp) ? config.mcp : {};
  const entries = isObject(mcp.servers) ? mcp.servers : mcp;
  const servers: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(entries)) {
    if (!isObject(raw)) continue;
    const server = openCodeServer(raw);
    if (typeof server === "string") b.unavailableItem("mcp-server", name, server);
    else servers[name] = server;
  }
  addMcp(servers, b);
  // What has no slot, or registers itself in code.
  const commands = await firstDir(fs, oc, ["commands", "command"]);
  if (commands)
    for (const rel of await filesUnder(fs, commands))
      if (rel.endsWith(".md"))
        b.unavailableItem("command", rel.slice(0, -3), "the catalog has no slot for commands");
  if (isObject(config.command))
    for (const name of Object.keys(config.command))
      b.unavailableItem("command", name, "the catalog has no slot for commands");
  const plugins = await firstDir(fs, oc, ["plugins", "plugin"]);
  if (plugins)
    for (const rel of await filesUnder(fs, plugins))
      if (/\.(ts|js|mjs|mts)$/.test(rel))
        b.unavailableItem(
          "plugin",
          rel.replace(/\.(ts|js|mjs|mts)$/, ""),
          "tools, agents and hooks registered in code (setup(ctx)) are not read: the harness can't run an OpenCode plugin's setup",
        );
  for (const file of ["AGENTS.md", ".opencode/AGENTS.md"])
    if (await isFile(fs, join(dir, file)))
      b.unavailableItem("context", file, "the catalog has no slot for context files");
}

// --- pi -----------------------------------------------------------------------------------------

/** A pi package's manifest and name, when the folder is one (a `pi` key, or its folders). */
export async function readPiManifest(
  fs: FilesApi,
  dir: string,
  folder: string,
): Promise<{ manifest: Record<string, unknown>; name: string } | undefined> {
  let pkg: Record<string, unknown> | undefined;
  if (await isFile(fs, join(dir, "package.json"))) {
    try {
      pkg = await readJson(fs, join(dir, "package.json"));
    } catch {
      pkg = undefined;
    }
  }
  // Without a `pi` key, the conventional folders make a pi package only when no Claude Code part
  // (`agents/`, `.mcp.json`) says the folder is a manifest-less Claude Code plugin.
  const conventional =
    ((await isDir(fs, join(dir, "extensions"))) || (await isDir(fs, join(dir, "prompts")))) &&
    !(await isDir(fs, join(dir, "agents"))) &&
    !(await isFile(fs, join(dir, ".mcp.json")));
  if (!isObject(pkg?.pi) && !conventional) return undefined;
  const manifest = pkg ?? {};
  // An npm name: the scope dropped, made a plugin name; else the folder's.
  const npm = typeof manifest.name === "string" ? manifest.name.replace(/^@[^/]+\//, "") : "";
  const name = itemNameOf(npm) ?? (isPluginName(folder) ? folder : (itemNameOf(folder) ?? folder));
  return { manifest, name };
}

/** A glob of the `pi` key (`*` within a name, `**` across folders) as a test of a relative path. */
function globTest(pattern: string): (rel: string) => boolean {
  const re = pattern
    .replace(/^\.\//, "")
    .split("/")
    .map((seg) =>
      seg === "**"
        ? "(?:.*)"
        : seg
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replace(/\*/g, "[^/]*")
            .replace(/\?/g, "[^/]"),
    )
    .join("/")
    .replace(/\(\?:\.\*\)\//g, "(?:.*/)?");
  const r = new RegExp(`^${re}$`);
  return (rel) => r.test(rel);
}

/** The paths (relative to the package) an entry of the `pi` key names: a file, a folder or a glob. */
async function piEntries(fs: FilesApi, dir: string, entry: unknown, b: Builder) {
  if (typeof entry !== "string") return { files: [] as string[], dirs: [] as string[] };
  if (/[*?]/.test(entry)) {
    const test = globTest(entry);
    return { files: (await filesUnder(fs, dir)).filter(test), dirs: [] };
  }
  const path = inside(dir, entry, b);
  if (!path) return { files: [], dirs: [] };
  const rel = path === dir ? "" : path.slice(dir.length + 1);
  if (await isFile(fs, path)) return { files: [rel], dirs: [] };
  if (await isDir(fs, path)) return { files: [], dirs: [rel] };
  return { files: [], dirs: [] };
}

/** pi's extension discovery in a folder: `*.ts|js`, and `*\/index.ts|js`. */
async function extensionsIn(fs: FilesApi, dir: string, rel: string): Promise<string[]> {
  const at = rel ? join(dir, rel) : dir;
  const out: string[] = [];
  const prefix = rel ? `${rel}/` : "";
  for (const f of await children(fs, at, "file"))
    if (/\.(ts|js|mjs|mts)$/.test(f)) out.push(`${prefix}${f}`);
  for (const d of await children(fs, at, "directory"))
    for (const index of ["index.ts", "index.js"])
      if (await isFile(fs, join(at, `${d}/${index}`))) {
        out.push(`${prefix}${d}/${index}`);
        break;
      }
  return out;
}

const PI_SOURCE = /\.(ts|js|mjs|cjs|mts|cts|json)$/;

export async function readPi(
  fs: FilesApi,
  dir: string,
  manifest: Record<string, unknown>,
  b: Builder,
) {
  const pi = isObject(manifest.pi) ? manifest.pi : {};
  const author =
    typeof manifest.author === "string"
      ? { name: manifest.author.replace(/\s*[<(].*$/, "") }
      : manifest.author;
  const fields: Record<string, unknown> = {};
  for (const key of ["version", "description", "homepage", "license", "keywords", "repository"])
    if (manifest[key] !== undefined) fields[key] = manifest[key];
  if (author !== undefined) fields.author = author;
  try {
    addManifest(manifestFields(fields), b);
  } catch (e) {
    if (!(e instanceof Rejected)) throw e;
    b.problem(`package.json: ${e.message}; its fields ignored`);
    addManifest({}, b);
  }
  // Skills: the `pi.skills` entries (a skill folder, or a folder of skills), else `skills/`.
  if (pi.skills === undefined) await addSkills(fs, join(dir, "skills"), b);
  for (const entry of listOf(pi.skills)) {
    const { dirs } = await piEntries(fs, dir, entry, b);
    for (const rel of dirs) {
      const path = rel ? join(dir, rel) : dir;
      if (await isFile(fs, join(path, "SKILL.md")))
        await addSkill(fs, path, rel ? (rel.split("/").pop() ?? "") : b.name, b);
      else await addSkills(fs, path, b);
    }
  }
  // Extensions: the `pi.extensions` entries, else `extensions/`.
  const extensions = new Set<string>();
  const entries = pi.extensions === undefined ? ["extensions"] : listOf(pi.extensions);
  for (const entry of entries) {
    const { files, dirs } = await piEntries(fs, dir, entry, b);
    for (const f of files) if (/\.(ts|js|mjs|mts)$/.test(f)) extensions.add(f);
    for (const d of dirs) for (const f of await extensionsIn(fs, dir, d)) extensions.add(f);
  }
  if (extensions.size) {
    // The package's code comes along (extensions import their helpers), and its packages.
    const skip = /^(?:node_modules|skills|prompts|themes|\.git)\//;
    for (const rel of await filesUnder(fs, dir))
      if (PI_SOURCE.test(rel) && !skip.test(rel))
        b.add(`${PI_SOURCES}/${rel}`, await bytesOf(fs, join(dir, rel)));
    await addPackages(fs, join(dir, "node_modules"), `${PI_SOURCES}/node_modules`, b);
    b.add(PI_MANIFEST, json({ extensions: [...extensions].sort() }));
  }
  // Prompts and themes: no slot in the catalog.
  const listed = async (key: string, folder: string, ext: RegExp) => {
    const out: string[] = [];
    const list = pi[key] === undefined ? [folder] : listOf(pi[key]);
    for (const entry of list) {
      const { files, dirs } = await piEntries(fs, dir, entry, b);
      out.push(...files.filter((f) => ext.test(f)));
      for (const d of dirs)
        for (const f of await filesUnder(fs, d ? join(dir, d) : dir))
          if (ext.test(f)) out.push(d ? `${d}/${f}` : f);
    }
    return out.sort();
  };
  for (const f of await listed("prompts", "prompts", /\.md$/))
    b.unavailableItem(
      "prompt",
      (f.split("/").pop() ?? f).replace(/\.md$/, ""),
      "the catalog has no slot for prompt templates",
    );
  for (const f of await listed("themes", "themes", /\.json$/))
    b.unavailableItem("theme", f, "the harness has no themes");
}

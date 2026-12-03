# @statewalker/ai-definitions

## What it is

Plugin sources in, definitions out: the plugin loader (Agent Plugins 1.0, Claude Code, Gemini CLI,
OpenCode and pi layouts), the catalog of agents, skills and tools, each role's `.agents/` view, and tool
definitions (one OpenAPI 3.1 operation each, REST imports included), and the pieces of the host-side
gateway to remote MCP servers (a plugin's `mcp.json` servers, their tools as definitions, and the
stateless Streamable HTTP requests and answers).

Part of the AI harness (statewalker/statewalker-root#111): see the
[repository's README](https://github.com/statewalker/statewalker-ai#readme), its
[glossary](https://github.com/statewalker/statewalker-ai/blob/main/GLOSSARY.md) and its
[threat table](https://github.com/statewalker/statewalker-ai/blob/main/docs/security.md).

## Plugin layouts

`readPlugin` detects a source's layout and converts it into the standard layout (Agent Plugins 1.0
plus the `dev.cellb.harness/` extension directory). What it can't convert or run is listed, with
the reason, in `problems` and in the plugin's `dev.cellb.harness/unavailable.json`
(`catalogUnavailable`), never dropped silently.

| Layout | Detected by | Read | Listed as unavailable |
|---|---|---|---|
| Agent Plugins 1.0 / 1.1 | root `plugin.json` naming the schema | everything | |
| Claude Code | `.claude-plugin/plugin.json`, or `skills/`, `agents/`, `.mcp.json` | skills, agents, `.mcp.json` | |
| Gemini CLI extension | `gemini-extension.json` | name, version, description; `skills/`; `agents/*.md` (`model`, `tools`); `mcpServers` (`httpUrl` Streamable HTTP; `url` SSE and `command` stdio answer ENOSYS; `${extensionPath}` is `${PLUGIN_ROOT}`) | `tools.discoveryCommand`/`callCommand` tools (no process executor), remote agents, `commands/*.toml`, the context file, `hooks/hooks.json` |
| OpenCode project | a `.opencode/` folder | `.opencode/agents/**/*.md` (a nested path flattened, V1 and V2 fields) and `opencode.json[c]` `agent` entries; `.opencode/skills/`; V1 `.opencode/tools/<name>.ts\|js` (OpenCode-style tools); `opencode.json[c]` `mcp` (V1) or `mcp.servers` (V2), `{env:NAME}` as `${NAME}` | `.opencode/plugins/` (registered in code by `setup(ctx)`), commands, disabled MCP servers, `AGENTS.md`, a tool that doesn't build |
| pi package | `package.json` with a `pi` key, or `extensions/` / `prompts/` | name (npm scope dropped), version, description; `skills/` or `pi.skills`; tools registered by `pi.registerTool` in `extensions/` or `pi.extensions` (`*.ts\|js`, `*/index.ts\|js`), discovered by the builder in its isolate | an extension the isolate can't evaluate or that fails the acceptance check, prompts, themes |

The builder (`buildPlugin`) discovers a pi extension's tools by evaluating it, through `describe`,
with a `pi` stand-in that records `registerTool` calls (its other calls do nothing), then bundles
one wrapper per tool that calls pi's `execute(toolCallId, params, signal, onUpdate, ctx)` and
answers the text content of its result. Bare imports resolve from the package's own
`node_modules`, carried when it fits the plugin's limits.

Sources for the layouts (the facts are collected in statewalker-root's
[`plugin-and-tool-layouts`](https://github.com/statewalker/statewalker-root/blob/main/subjects/ai-harness/research/plugin-and-tool-layouts.md) research note):

- Gemini CLI: [`docs/extensions/reference.md`](https://github.com/google-gemini/gemini-cli/blob/main/docs/extensions/reference.md),
  [`docs/core/subagents.md`](https://github.com/google-gemini/gemini-cli/blob/main/docs/core/subagents.md),
  [`docs/tools/mcp-server.md`](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md),
  [`packages/core/src/tools/tool-registry.ts`](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/tools/tool-registry.ts)
- OpenCode: [agents](https://opencode.ai/docs/agents/), [skills](https://opencode.ai/docs/skills/),
  [MCP servers](https://opencode.ai/docs/mcp-servers/), [V1 custom tools](https://opencode.ai/v1/docs/custom-tools/),
  [plugins](https://opencode.ai/docs/plugins/)
- pi: [`packages/coding-agent/docs/packages.md`](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/packages.md),
  [`extensions.md`](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/extensions.md)

## How to use it

```sh
npm install @statewalker/ai-definitions
```

```ts
import { toolDefinition, catalogTools } from "@statewalker/ai-definitions";
```

The harness is reached by clients through the session API of a running deployment, not through
these packages; they are the deployment's parts.

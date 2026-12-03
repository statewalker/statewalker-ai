// Fixtures of the layouts read before statewalker/statewalker-root#102, with their plugin hashes
// pinned: new layouts must not change how these load.
import { AGENT_PLUGINS_SCHEMA } from "../src/index.js";

const SKILL =
  "---\nname: summarize\ndescription: Summarizes a file.\n---\nRead it, then summarize.\n";

export const STABLE_AP: Record<string, string> = {
  "/notes/plugin.json": JSON.stringify({
    $schema: AGENT_PLUGINS_SCHEMA,
    name: "notes",
    version: "1.0.0",
    description: "Note tools",
  }),
  "/notes/skills/summarize/SKILL.md": SKILL,
  "/notes/mcp.json": JSON.stringify({
    mcpServers: { search: { type: "streamable-http", url: "https://mcp.example.com/" } },
  }),
  "/notes/dev.cellb.harness/agents/writer.md": "---\nname: writer\n---\nWrite notes.\n",
  "/notes/dev.cellb.harness/tools/word_count.ts": "export default async () => 1;",
};

export const STABLE_CC: Record<string, string> = {
  "/review/.claude-plugin/plugin.json": JSON.stringify({ name: "review", version: "0.2.0" }),
  "/review/agents/security.md":
    "---\nname: security\ndescription: Reviews for security.\nmodel: sonnet\ntools: Read, mcp__review__scan\n---\nLook for holes.\n",
  "/review/skills/checklist/SKILL.md": SKILL,
  "/review/.mcp.json": JSON.stringify({
    mcpServers: { scan: { type: "http", url: "https://scan.example.com/mcp" } },
  }),
  "/review/hooks/hooks.json": "{}",
};

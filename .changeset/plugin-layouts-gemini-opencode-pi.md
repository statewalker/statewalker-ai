---
"@statewalker/ai-definitions": minor
---

The plugin loader also reads Gemini CLI extensions, OpenCode project layouts and pi packages
(statewalker/statewalker-root#102), converting each into the standard catalog layout: skills,
agents, remote MCP servers, OpenCode V1 tool scripts, and pi tools discovered from
`pi.registerTool` calls in the builder's isolate. What can't be converted or run (Gemini
discovery-command tools, OpenCode plugins registered in code, pi extensions the isolate refuses,
commands, prompts, context files) is listed in `problems` and in the plugin's
`dev.cellb.harness/unavailable.json` (`catalogUnavailable`), never dropped silently. Agent Plugins
1.0 and Claude Code plugins load exactly as before.

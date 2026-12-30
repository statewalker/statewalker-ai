---
"@statewalker/ai-flue": minor
"@statewalker/ai-host-do": minor
---

An embedding host gives the `bash` tool commands of its own (`EmbeddingHost.commands`): they run in the host, pipe into the shell's other commands, and count against the limits on tool calls (statewalker/statewalker-root#1190).

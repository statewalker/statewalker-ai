---
"@statewalker/ai-host-do": minor
"@statewalker/ai-flue": minor
"@statewalker/ai-definitions": minor
"@statewalker/ai-environment": minor
"@statewalker/ai-sessions": minor
---

An embedding host gives the agent its own tools (each call gets the caller and the turn's signal), decides every tool call before the harness's own checks (allow, deny with a reason, or ask: the turn waits on the user's approval and the approved call runs once), and runs hooks before a turn's first tool call. `admitTool` gets the call's arguments; tool documents may have the `host` source and route; approvals may stand for a `host` call.

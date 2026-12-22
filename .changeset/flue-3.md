---
"@statewalker/ai-flue": minor
"@statewalker/ai-host-do": minor
"@statewalker/ai-sessions": minor
---

Agent sessions run on Flue 3 (3.0.0-beta.4) and the Cloudflare Agents SDK. The session's Durable Object is the base of Flue's agent class. Sessions of earlier versions keep their items, turns and pending approvals; a turn running during the upgrade continues. `ai-flue` exports `hostFlue`, `SessionHost` and `FLUE_TABLES` in place of `purgeFlue` and `FlueHostState`. A project's CLAUDE.md is now read beside its AGENTS.md, and the `edit` tool takes a list of replacements.

A turn its host's restart cuts short continues instead of failing, from its stored items: no stored model answer is asked for again, and a tool call with no stored result is told to the model as cut short, never run again. After three restarts it fails with the reason `restart`, as before.

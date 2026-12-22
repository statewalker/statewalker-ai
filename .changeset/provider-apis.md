---
"@statewalker/ai-environment": minor
"@statewalker/ai-flue": patch
---

Claude gets its thinking back with the results of the tools it called, for the whole turn: the harness left it out of every step after the first. It is left out for another model (a fallback) and once the prompt or the tools changed, as Claude refuses thinking made in another conversation. Model discovery asks an `anthropic-messages` provider for `/v1/models`, where its base URL has no version. The scripted model has the commands `THEN` (several steps in one message), `THINK`, `FAIL <model> <status>`, `LENGTH` and `BREAK`.

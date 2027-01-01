---
"@statewalker/ai-environment": minor
"@statewalker/ai-sessions": minor
"@statewalker/ai-flue": minor
"@statewalker/ai-host-do": minor
"@statewalker/ai-openai-compat": patch
"@statewalker/ai-uhp": patch
---

A turn's usage counts all that was read for it. The requests that shorten a long session's history
before a turn are in that turn's `usage` (and the session's), and the tokens written to the
provider's prompt cache are told as `cache_write_tokens`, on each request and in the totals. A limit
in tokens counts them; the OpenAI and UHP projections have them among the input tokens.

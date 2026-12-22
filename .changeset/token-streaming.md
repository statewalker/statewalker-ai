---
"@statewalker/ai-environment": minor
"@statewalker/ai-sessions": minor
"@statewalker/ai-host-do": minor
"@statewalker/ai-openai-compat": minor
"@statewalker/ai-uhp": minor
---

An answer's text can be read while the model writes it. A running turn's view holds it as `partial` (`GET /v1/turns/{id}`), the event stream sends it as `message.delta` events with `?partial=true`, `readEvents` answers it when asked with `partial`, and the AI SDK UI message stream (`useChat`) sends it as text deltas, as do the streamed Responses and Chat Completions of the OpenAI-compatible API and the UHP task stream. The written message keeps the id its text was read under. It is kept in memory only: the log still holds whole items. A turn cancelled or interrupted while the model writes keeps the text so far as a message marked `incomplete`. The scripted model has a `PART <name> <text>` command, answering in two chunks.

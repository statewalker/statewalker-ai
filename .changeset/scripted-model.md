---
"@statewalker/ai-environment": minor
---

The scripted model is published as `@statewalker/ai-environment/scripted-model`: `scriptedModel()` answers OpenAI chat-completions requests in process (CALL, FAIL, HOLD, BIG, the summarizer and the risk classifier), with only the web platform's Request and Response, so tests run offline on Node, Bun, workerd and in a page. It is a `LocalEngine`: give it to the gateway as `local`, or install it with `installLocalEngine`, and the `local` provider's models answer from it.

---
"@statewalker/ai-host-do": minor
---

The harness can run inside another application's Worker (statewalker/statewalker-root#936). `installEmbeddingHost` gives it the application's callers (its own tokens), a workspace's files (already narrowed by the application's rules), a project's members, and the model configuration and keys at deployment level (in a browser page too, where a deployment holds no keys of its own). `BINDING_PREFIX` prefixes the six Durable Object bindings' names, and `ROUTE_PREFIX` serves every route under a path. Without a host and with neither var set, a deployment behaves as before.

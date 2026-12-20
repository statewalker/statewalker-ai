# @statewalker/ai-host-do

## What it is

The deployment: the Durable Object classes (Issuer, Workspace, User, Profiles, AgentSession,
Database) and the Worker serving the session API (REST, SSE, RPC on WebSockets), the same code on
CellB (browser and Node), CellD and Cloudflare Workers. `@statewalker/ai-host-do/browser` builds a
browser deployment's configuration: it holds no deployment key (`SECRETS_KEY`,
`DEPLOYMENT_SECRETS`) and keeps only its users' own secrets.

Part of the AI harness (statewalker/statewalker-root#111): see the
[repository's README](https://github.com/statewalker/statewalker-ai#readme), its
[glossary](https://github.com/statewalker/statewalker-ai/blob/main/GLOSSARY.md) and its
[threat table](https://github.com/statewalker/statewalker-ai/blob/main/docs/security.md).

## How to use it

```sh
npm install @statewalker/ai-host-do
```

A Worker project re-exports the classes and the Worker:

```ts
// src/worker.ts
export { AgentSession, Database, Issuer, Profiles, User, Workspace } from "@statewalker/ai-host-do";
export { worker as default } from "@statewalker/ai-host-do";
```

Its `wrangler.jsonc` binds the six classes (ISSUER, WORKSPACE, USER, PROFILES, AGENT, DATABASE)
and sets the variables this package's `wrangler.jsonc` documents. One deployment-level provider is
a `MODELS` with one provider, its key a deployment secret bound to the `model-gateway` plugin and
the provider's host:

```jsonc
"vars": {
  "MODELS": "{\"providers\":[{\"id\":\"anthropic\",\"api\":\"anthropic-messages\",\"baseUrl\":\"https://api.anthropic.com\",\"secret\":\"ANTHROPIC_KEY\"}],\"models\":[{\"id\":\"anthropic/claude-haiku-5-5\",\"alias\":\"default\"}],\"default\":\"default\"}"
}
// runtime secrets: SECRETS_KEY, ANTHROPIC_KEY, and
// DEPLOYMENT_SECRETS = {"ANTHROPIC_KEY": {"plugins": ["model-gateway"], "hosts": ["api.anthropic.com"]}}
```

The harness is reached by clients through the session API of a running deployment, not through
these packages; they are the deployment's parts.

### Inside another application's Worker

An application can run the harness inside its own deployment (statewalker/statewalker-root#936).
It binds the six classes under a prefix of its choosing (`BINDING_PREFIX`), serves the harness's
routes under a path (`ROUTE_PREFIX`), and installs an **embedding host** in its Worker's module
scope. Through the host, the application supplies what a standalone deployment would read from its
Issuer, its vars and its store:

- the caller, identified by the application's own tokens;
- a workspace's files, already narrowed by the application's rules (the harness's gate still
  applies its ignore rules on top);
- a project's members and their roles;
- the model configuration and the provider keys, at deployment level, each key bound to its
  plugins and hosts.

Every part of the host is optional. Whatever the host leaves out, the deployment's own
configuration supplies. A host that identifies callers owns them all: the Issuer's tokens
(and its service accounts' API keys) no longer open sessions, and a caller's name may not take a
service account's form (`<name>@<workspace>.svc`). The paths the harness answers with (a turn's
`stream_url`, `Location` headers, a webhook's `hook_path`) are relative to `ROUTE_PREFIX`, like the
paths its clients send.

```ts
// src/worker.ts of the application
import { installEmbeddingHost, worker as harness } from "@statewalker/ai-host-do";
export { AgentSession, Database, Issuer, Profiles, User, Workspace } from "@statewalker/ai-host-do";

installEmbeddingHost({
  identify: async (token, env) => myRuntime(env).verify(token), // { user, workspace, expires? }
  files: async (workspace, env) => myRuntime(env).filesForAgents(workspace),
  members: async (workspace, project, env) => myRuntime(env).members(workspace, project),
  models: async (workspace, env) => myRuntime(env).modelSettings(workspace),
  secrets: async (workspace, env) => ({
    MODEL_KEY: { value: await myRuntime(env).vault("MODEL_KEY"), plugins: ["model-gateway"], hosts: ["api.anthropic.com"] },
  }),
});

export default {
  fetch: (request: Request, env: unknown) =>
    new URL(request.url).pathname.startsWith("/ai/") ? harness.fetch(request, env as never) : myRoutes(request, env),
};
// wrangler.jsonc: AI_ISSUER, AI_WORKSPACE, AI_USER, AI_PROFILES, AI_AGENT, AI_DATABASE bound to
// the six classes; vars BINDING_PREFIX = "AI_", ROUTE_PREFIX = "/ai".
```

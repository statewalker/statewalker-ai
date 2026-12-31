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

`files` gets a third argument for an agent session's own reads and writes: the id of the session the
user talks to (its sub-agents' too). A host may then give that session files of its own, for example
a draft that the user accepts later. Without it, the files are the workspace's: members' views, the
harness's settings, roles and definitions.

The host can also give the agent its own tools, decide every tool call by its own rules, and run
hooks before a turn's first tool call (statewalker/statewalker-root#937):

- `tools(session, env)` lists the host's tools for a session, asked at every turn. Each call runs
  in the session's Durable Object and gets the caller (user, workspace, project, session, turn)
  and a signal that aborts when the turn is stopped.
- `commands(session, env)` lists the host's own commands of the `bash` tool, asked at every turn:
  `{name, run({args, stdin, cwd, env}, context)}`, answering `{stdout, stderr, exitCode}`. Their
  output pipes into the shell's others (`find-records late | jq -r '.[].id'`) with no request of
  the model between. A name the shell has already is left out. Each run counts against the limits
  on tool calls, and none runs once the line waits on the user's approval. The host decides each
  run itself, since `gate` sees the `bash` call alone, and tells the model of the commands in its
  `instructions`.
- `gate(call, env)` answers each tool call before the harness's own checks, whoever's tool it is:
  `allow` (or nothing) leaves it to the harness; `deny` refuses it, and the model reads the reason;
  `ask` ends the turn waiting on the user's approval, like the harness's own approvals, and
  approving runs the stored call once, even after the session's object was evicted. The call
  carries the session's mode, which the host may follow. File and shell tools cannot wait on the
  host's approval, so an `ask` refuses them with the reason (their changes still wait on the
  harness's own approvals). An unattended session's `ask` is refused too.
- `beforeTools(turn, env)` runs once before a turn's first tool call, and not at all on a turn
  without one. A hook that throws refuses that call with its message.
- `instructions(session, env)` gives text the model gets after the agent's own instructions,
  asked at every turn (so it may change between turns). Nothing adds nothing; a throw fails the
  turn with its message.

```ts
installEmbeddingHost({
  tools: async (session, env) => [
    {
      name: "app_search",
      description: "Searches the application's records.",
      parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
      execute: async ({ q }, call) => ({ output: await myRuntime(env).search(String(q), call.user, call.signal) }),
    },
  ],
  gate: async (call, env) => myRuntime(env).rule(call.user, call.tool), // { decision: "allow" | "deny" | "ask", reason }
  beforeTools: async (turn, env) => myRuntime(env).beforeRun(turn),
  instructions: async (session, env) => myRuntime(env).rulesFor(session.user, session.project),
});
```

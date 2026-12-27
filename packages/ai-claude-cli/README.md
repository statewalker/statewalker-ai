# @statewalker/ai-claude-cli

## What it is

The Claude CLI as an OpenAI-compatible endpoint on your machine, so that a test or a trial asks a
real Claude model with no provider's key: each request runs one `claude -p`, on the sign-in of
whoever started the endpoint. Any client that takes an OpenAI base URL can use it: the harness's
gateway (`openai-completions`), a StateWalker application, OpenAI's own library.

It is for your own tests on your own machine. Never serve other people through it: Anthropic does
not allow [routing requests through a plan's credentials on behalf of
others](https://code.claude.com/docs/en/legal-and-compliance). On a plan, its requests count against
the plan's usage limits.

## How to use it

With Node 24 and a `claude` that is signed in, from this repository:

```sh
pnpm install
pnpm --filter @statewalker/ai-claude-cli start            # http://127.0.0.1:8790/v1, Sonnet, at most $5
pnpm --filter @statewalker/ai-claude-cli start --help     # port, model, budget, how many at once, key
```

```sh
curl http://127.0.0.1:8790/v1/chat/completions -H 'content-type: application/json' \
  -d '{"model": "haiku", "messages": [{"role": "user", "content": "Hello"}]}'
```

In a StateWalker application, set the assistant's provider to `openai`, its endpoint to
`http://127.0.0.1:8790/v1`, any key, and `sonnet` as the model. The application's runtime must run on
the same machine and outside a page: the endpoint refuses web pages.

In a test:

```ts
import { claudeEndpoint } from "@statewalker/ai-claude-cli";

const endpoint = await claudeEndpoint({ model: "haiku", budget: 1 });
// ... point the code under test at endpoint.url
console.log(endpoint.spent); // { requests, dollars }: the CLI's own estimate
await endpoint.close();
```

What it answers:

| | |
|---|---|
| `POST /v1/chat/completions` | Text, streamed or not; `tools`, `tool_choice` and `parallel_tool_calls`; `response_format` (`json_object`, `json_schema`); `stream_options.include_usage` |
| `GET /v1/models` | `haiku`, `sonnet`, `opus`, `fable`; a request may name any `claude-…` model too, and any other name gets the endpoint's usual one |

What it does not do:

- images and files, `n` above 1, and tools together with a JSON `response_format`: refused;
- `temperature`, `max_tokens`, `stop` and the other sampling options: ignored;
- a stream of tool calls or JSON: it arrives in one piece, when the CLI ends;
- the Responses, Embeddings and other APIs: there is no such address.

`pnpm test` uses a stand-in for the CLI and spends nothing. `CLAUDE_CLI=1 pnpm test` also asks the
real one a few short questions, on Haiku (`CLAUDE_MODEL` names another).

## Why it is the way it is

- **The caller runs the tools.** The CLI is an agent with tools of its own. Here it has none: the
  request's tools become a JSON Schema of the calls it may answer with (`--json-schema`), and they go
  back to the caller as any provider's do.
- **A prompt is only text.** The CLI reads a file named `@/path` in a prompt and runs a prompt that
  starts with `/` as a command, even with its tools off. A document could use either, so both are
  off, and its settings, memory and MCP servers are not loaded. It adds a few lines of its own to the
  system prompt (the folder, the date).
- **It guards what it spends.** It listens on 127.0.0.1, refuses requests that come from a web page
  (one open in your browser reaches the port too), and refuses every request once the CLI's
  estimates reach the budget. Requests already running may go over it. A request cut off (its
  client left, or ten minutes passed) never tells its cost: it counts as the dearest so far, $0.10
  at least.
- **Not published.** It is a tool of this repository's checkout, private until a package elsewhere
  needs it from npm.

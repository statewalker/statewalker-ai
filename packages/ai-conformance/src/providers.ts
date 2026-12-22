// The scripted model behind the providers' own APIs: Claude's Messages, OpenAI's Responses and Chat
// Completions, each spoken as its provider does (events, usage, errors, required headers, and the
// checks Claude makes of the thinking blocks sent back to it) by `@copilotkit/aimock`. What is
// answered is the script's (`@statewalker/ai-environment/scripted-model`): the same commands, holds,
// failures and request log on the three APIs. For deployments that reach providers over the network.
import {
  type ChatCompletionRequest,
  type FixtureResponse,
  LLMock,
  type SentRequest,
} from "@copilotkit/aimock";
import { type ScriptedModel, scriptedModel } from "@statewalker/ai-environment/scripted-model";

export type ProviderApi = "anthropic-messages" | "openai-responses" | "openai-completions";
export const PROVIDER_APIS: ProviderApi[] = [
  "anthropic-messages",
  "openai-responses",
  "openai-completions",
];

/** A request as the provider got it: its own API's body and headers, nothing normalized. */
export interface ProviderRequest {
  api: ProviderApi;
  headers: Record<string, string>;
  // biome-ignore lint/suspicious/noExplicitAny: three APIs' bodies, read by tests.
  body: any;
}

export interface FakeProviders
  extends Pick<ScriptedModel, "requests" | "held" | "release" | "fail" | "heal"> {
  /** The base URL a provider of this API is configured with, as its documentation gives it. */
  baseUrl(api: ProviderApi): string;
  /** Every model request, oldest first, as sent. */
  sent: ProviderRequest[];
  close(): Promise<void>;
}

/** The characters of one streamed text piece: `PART` pauses, and `BREAK` ends, after the first. */
export const PIECE = 8;

const apiOf = (path: string): ProviderApi =>
  path.includes("/messages")
    ? "anthropic-messages"
    : path.includes("/responses")
      ? "openai-responses"
      : "openai-completions";

/** The stream frames up to the first piece of text, that piece included. */
const FIRST_PIECE: Record<ProviderApi, number> = {
  "openai-completions": 2,
  "anthropic-messages": 3,
  "openai-responses": 5,
};

/** Each API's name for a failure of this status. */
function errorType(api: ProviderApi, status: number): string {
  if (status === 429) return api === "anthropic-messages" ? "rate_limit_error" : "rate_limit";
  if (status === 529) return "overloaded_error";
  if (status >= 500) return api === "anthropic-messages" ? "api_error" : "server_error";
  return "invalid_request_error";
}

interface Completion {
  choices: {
    message: {
      content?: string;
      reasoning_content?: string;
      tool_calls?: { id: string; function: { name: string; arguments: string } }[];
    };
    finish_reason: string;
  }[];
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    prompt_tokens_details: { cached_tokens: number };
  };
}

/** Usage as each API counts it: Claude's input leaves the cached tokens out. */
function usageOf(api: ProviderApi, u: Completion["usage"]): Record<string, unknown> {
  const cached = u.prompt_tokens_details.cached_tokens;
  if (api === "openai-completions") return { ...u };
  if (api === "openai-responses")
    return {
      input_tokens: u.prompt_tokens,
      output_tokens: u.completion_tokens,
      input_tokens_details: { cached_tokens: cached },
    };
  return {
    input_tokens: u.prompt_tokens - cached,
    output_tokens: u.completion_tokens,
    cache_read_input_tokens: cached,
  };
}

const lastUserText = (req: ChatCompletionRequest) => {
  const content = req.messages.findLast((m) => m.role === "user")?.content;
  return typeof content === "string"
    ? content
    : (content ?? []).map((p) => (p as { text?: string }).text ?? "").join("");
};

export async function fakeProviders(): Promise<FakeProviders> {
  const script = scriptedModel();
  const sent: ProviderRequest[] = [];
  const mock = new LLMock({
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
    chunkSize: PIECE,
    policy: { requiredHeaders: "enforce", authErrors: "native", modelCatalog: "native" },
  });

  /** The script's answer to a request of any of the APIs. */
  const answer = async (
    req: ChatCompletionRequest,
    from: SentRequest | undefined,
  ): Promise<FixtureResponse> => {
    if (!from) throw new Error("the request as sent is missing");
    const api = apiOf(from.path);
    sent.push({ api, headers: from.headers, body: from.body });
    const key = from.headers["x-api-key"];
    const authorization = key ? `Bearer ${key}` : from.headers.authorization;
    const res = await script.fetch(
      new Request("http://scripted/v1/chat/completions", {
        method: "POST",
        headers: authorization ? { authorization } : {},
        body: JSON.stringify({ ...req, stream: false }),
      }),
    );
    if (!res.ok) {
      const { error } = (await res.json()) as { error: { message: string } };
      return {
        status: res.status,
        error: { message: error.message, type: errorType(api, res.status) },
      };
    }
    const { choices, usage } = (await res.json()) as Completion;
    const { message, finish_reason } = choices[0] as Completion["choices"][number];
    return {
      ...(message.reasoning_content ? { reasoning: message.reasoning_content } : {}),
      ...(message.tool_calls
        ? {
            toolCalls: message.tool_calls.map((c) => ({
              id: c.id,
              name: c.function.name,
              arguments: c.function.arguments,
            })),
          }
        : { content: message.content ?? "" }),
      finishReason: finish_reason,
      usage: usageOf(api, usage),
    } as FixtureResponse;
  };

  // `PART <name>`: aimock pauses the stream after its first piece, until the test releases <name>.
  const part = () => ({
    arrived: Promise.withResolvers<void>(),
    let: Promise.withResolvers<void>(),
  });
  const parts = new Map<string, ReturnType<typeof part>>();
  const partOf = (name: string) => {
    const p = parts.get(name) ?? part();
    parts.set(name, p);
    return p;
  };
  const claimed = new Set<string>();
  let closed = false;
  const pause = async (name: string) => {
    let id: string | undefined;
    while (!id) {
      await new Promise((ok) => setTimeout(ok, 5));
      if (closed) return;
      id = mock.streams({ state: "held" }).find((s) => !claimed.has(s.id))?.id;
    }
    claimed.add(id);
    partOf(name).arrived.resolve();
    await partOf(name).let.promise;
    // The client may have gone in the meantime (a cancelled turn).
    if (mock.streams({ id, state: "held" }).length) mock.releaseStream(id, { all: true });
  };

  // A pause and a break are a fixture's, not an answer's: one of each per API, where the first
  // piece of text comes after a different number of frames.
  const asks = (command: RegExp, api: ProviderApi) => ({
    predicate: (req: ChatCompletionRequest, from?: SentRequest) =>
      from !== undefined &&
      apiOf(from.path) === api &&
      req.messages.at(-1)?.role === "user" &&
      command.test(lastUserText(req)),
  });
  for (const api of PROVIDER_APIS) {
    mock.on(
      asks(/^PART\s/, api),
      (req, from) => {
        const reply = answer(req, from);
        void pause(String(/^PART\s+(\S+)/.exec(lastUserText(req))?.[1]));
        return reply;
      },
      { hold: { afterFrames: FIRST_PIECE[api], timeoutMs: 60_000 } },
    );
    mock.on(asks(/^BREAK\s/, api), answer, { truncateAfterChunks: FIRST_PIECE[api] });
  }
  mock.on({ predicate: () => true }, answer);
  const origin = await mock.start();
  return {
    requests: script.requests,
    sent,
    held: (name) => Promise.race([script.held(name), partOf(name).arrived.promise]),
    release: (name) => {
      script.release(name);
      partOf(name).let.resolve();
    },
    fail: script.fail,
    heal: script.heal,
    baseUrl: (api) => (api === "anthropic-messages" ? origin : `${origin}/v1`),
    close: async () => {
      closed = true;
      script.releaseAll();
      for (const p of parts.values()) p.let.resolve();
      await mock.stop();
    },
  };
}

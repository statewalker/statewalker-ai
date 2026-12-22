// The fake providers (src/providers.ts) themselves: the script's commands answered on Claude's
// Messages, OpenAI's Responses and Chat Completions, as a client of each API reads them (pi-ai's,
// the one the model gateway uses).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type FakeProviders,
  fakeProviders,
  PROVIDER_APIS,
  type ProviderApi,
} from "../src/index.js";

let providers: FakeProviders;
beforeAll(async () => {
  providers = await fakeProviders();
});
afterAll(() => providers?.close());

const HEADERS: Record<ProviderApi, Record<string, string>> = {
  "anthropic-messages": { "x-api-key": "k", "anthropic-version": "2023-06-01" },
  "openai-responses": { authorization: "Bearer k" },
  "openai-completions": { authorization: "Bearer k" },
};
const PATHS: Record<ProviderApi, string> = {
  "anthropic-messages": "/v1/messages",
  "openai-responses": "/responses",
  "openai-completions": "/chat/completions",
};
const ask = (api: ProviderApi, content: string, more: Record<string, unknown> = {}) =>
  fetch(`${providers.baseUrl(api)}${PATHS[api]}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...HEADERS[api] },
    body: JSON.stringify({
      model: api === "anthropic-messages" ? "claude-opus-5-5" : "gpt-fake",
      stream: true,
      ...(api === "anthropic-messages" ? { max_tokens: 1000 } : {}),
      [api === "openai-responses" ? "input" : "messages"]: [{ role: "user", content }],
      ...more,
    }),
  });
/** The answer's text deltas, whatever the API names them. */
const deltas = (sse: string) =>
  sse
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)))
    .map((e) =>
      e.type === "response.output_text.delta"
        ? e.delta
        : (e.delta?.text ?? e.choices?.[0]?.delta?.content),
    )
    .filter((d): d is string => typeof d === "string" && d !== "");
const END = /message_stop|response\.completed|\[DONE\]/;

describe.each(PROVIDER_APIS)("the fake provider of %s", (api) => {
  it("answers the script's words, streamed in pieces", async () => {
    const sse = await (await ask(api, "SAY one two three four")).text();
    expect(deltas(sse)).toEqual(["one two ", "three fo", "ur"]);
    expect(sse).toMatch(END);
  });

  it("pauses a PART answer after its first piece until it is released", async () => {
    const res = await ask(api, `PART ${api} one two three four`);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let sse = "";
    while (deltas(sse.slice(0, sse.lastIndexOf("\n"))).length < 1) {
      const { value } = await reader.read();
      sse += decoder.decode(value);
    }
    await providers.held(api);
    expect(deltas(sse)).toEqual(["one two "]);
    providers.release(api);
    for (let r = await reader.read(); !r.done; r = await reader.read())
      sse += decoder.decode(r.value);
    expect(deltas(sse).join("")).toBe("one two three four");
    expect(sse).toMatch(END);
  });

  it("drops a BREAK answer after its first piece", async () => {
    const res = await ask(api, "BREAK one two three four");
    let sse = "";
    const decoder = new TextDecoder();
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>)
        sse += decoder.decode(chunk);
    } catch {
      // The connection dropped.
    }
    expect(deltas(sse)).toEqual(["one two "]);
    expect(sse).not.toMatch(END);
  });

  it("holds an answer, refuses one, and fails a model with its status", async () => {
    const held = ask(api, `HOLD hold-${api}`);
    await providers.held(`hold-${api}`);
    providers.release(`hold-${api}`);
    expect(deltas(await (await held).text())).toEqual(["OK"]);
    expect((await ask(api, "FAIL")).status).toBe(400);
    providers.fail("busy", 529);
    const busy = await ask(api, "hello", { model: "busy" });
    expect(busy.status).toBe(529);
    expect(await busy.json()).toMatchObject({ error: { type: "overloaded_error" } });
  });

  it("keeps each request as it was sent", async () => {
    await (await ask(api, "hello")).text();
    expect(providers.sent.at(-1)).toMatchObject({ api, headers: HEADERS[api] });
    expect(providers.requests.at(-1)).toMatchObject({
      lastUserText: "hello",
      authorization: "Bearer k",
    });
  });
});

it("refuses a Claude request without its version header, and lists nothing outside /v1", async () => {
  const base = providers.baseUrl("anthropic-messages");
  const body = JSON.stringify({
    model: "claude-opus-5-5",
    max_tokens: 9,
    messages: [{ role: "user", content: "hi" }],
  });
  const headers = { "content-type": "application/json", "x-api-key": "k" };
  expect((await fetch(`${base}/v1/messages`, { method: "POST", headers, body })).status).toBe(400);
  expect((await fetch(`${base}/models`)).status).toBe(404);
});

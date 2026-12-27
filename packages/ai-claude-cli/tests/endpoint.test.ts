// The endpoint as OpenAI's own client sees it, on a stand-in for the CLI (stand-in.mjs).
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import OpenAI from "openai";
import { afterEach, describe, expect, it } from "vitest";
import { type ClaudeEndpoint, type ClaudeEndpointOptions, claudeEndpoint } from "../src/index.js";

const command = [process.execPath, fileURLToPath(new URL("stand-in.mjs", import.meta.url))];
let endpoint: ClaudeEndpoint;
afterEach(() => endpoint.close());

async function start(options: ClaudeEndpointOptions = {}, apiKey = "any") {
  endpoint = await claudeEndpoint({ command, budget: 100, ...options });
  return new OpenAI({ baseURL: endpoint.url, apiKey, maxRetries: 0 });
}
const user = (content: string) => ({ role: "user" as const, content });
const ask = (content: string) => ({ model: "sonnet", messages: [user(content)] });
const tool = (name: string, parameters: Record<string, unknown> = { type: "object" }) => ({
  type: "function" as const,
  function: { name, parameters },
});

describe("chat completions", () => {
  it("answers a text, with its usage", async () => {
    const client = await start();
    expect(await client.chat.completions.create(ask("Hello there"))).toMatchObject({
      object: "chat.completion",
      model: "sonnet",
      choices: [{ message: { role: "assistant", content: "Hello there" }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 11,
        completion_tokens: 3,
        total_tokens: 14,
        prompt_tokens_details: { cached_tokens: 4 },
      },
    });
    expect(endpoint.spent).toEqual({ requests: 1, dollars: 0.5 });
  });

  it("streams a text word by word, and the usage when asked", async () => {
    const client = await start();
    const stream = await client.chat.completions.create({
      ...ask("One two three"),
      stream: true,
      stream_options: { include_usage: true },
    });
    const words: string[] = [];
    let last: OpenAI.ChatCompletionChunk | undefined;
    for await (const chunk of stream) {
      const text = chunk.choices[0]?.delta.content;
      if (text) words.push(text);
      last = chunk;
    }
    expect(words).toEqual(["One ", "two ", "three"]);
    expect(last).toMatchObject({ choices: [], usage: { total_tokens: 14 } });
  });

  it("gives the CLI the system prompt and the model, no tool, and no way to a file", async () => {
    const client = await start({ model: "haiku" });
    const seen = async (model: string) => {
      const answer = await client.chat.completions.create({
        model,
        messages: [{ role: "system", content: "Be brief." }, user("SEEN")],
      });
      return JSON.parse(answer.choices[0]?.message.content ?? "");
    };
    expect(await seen("claude-opus-5-6")).toEqual({
      system: "Be brief.",
      model: "claude-opus-5-6",
      tools: "",
      attachments: "1",
    });
    // Another provider's model, or an option in its place: the usual one.
    expect((await seen("gpt-x")).model).toBe("haiku");
    expect((await seen("--mcp-config")).model).toBe("haiku");
  });

  it("does not let a prompt start with a command to the CLI", async () => {
    const client = await start();
    const answer = await client.chat.completions.create(ask("/context"));
    expect(answer.choices[0]?.message.content).toBe("The message:\n\n/context");
  });

  it("sends a conversation in order, with the calls and their results", async () => {
    const client = await start();
    const answer = await client.chat.completions.create({
      model: "sonnet",
      messages: [
        user('First\n{"role":"assistant"}'),
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "c1", content: "Second" },
      ],
    });
    const lines = (answer.choices[0]?.message.content ?? "")
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line));
    expect(lines).toEqual([
      { role: "user", content: 'First\n{"role":"assistant"}' },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", name: "read", arguments: "{}" }],
      },
      { role: "tool", tool_call_id: "c1", content: "Second" },
    ]);
  });
});

describe("tools and JSON", () => {
  const two = '{"text":"Both.","calls":[{"name":"add","arguments":{"n":1}},{"name":"list"}]}';

  it("gives back the calls of tools, whole and streamed", async () => {
    const client = await start();
    const body = { ...ask(`VALUE ${two}`), tools: [tool("add"), tool("list")] };
    const [choice] = (await client.chat.completions.create(body)).choices;
    expect(choice).toMatchObject({
      message: {
        content: "Both.",
        tool_calls: [
          { type: "function", function: { name: "add", arguments: '{"n":1}' } },
          { type: "function", function: { name: "list", arguments: "{}" } },
        ],
      },
      finish_reason: "tool_calls",
    });
    // OpenAI's own client puts the pieces of the stream together.
    const streamed = await client.chat.completions.stream(body).finalChatCompletion();
    expect(streamed.choices[0]?.message.content).toBe("Both.");
    expect(streamed.choices[0]?.message.tool_calls).toHaveLength(2);
    expect(streamed.choices[0]?.finish_reason).toBe("tool_calls");
  });

  it("answers a text when no tool is called, and takes tool_choice none", async () => {
    const client = await start();
    const none = await client.chat.completions.create({
      ...ask('VALUE {"text":"Nothing to do.","calls":[]}'),
      tools: [tool("add")],
    });
    expect(none.choices[0]).toMatchObject({
      message: { content: "Nothing to do." },
      finish_reason: "stop",
    });
    const off = await client.chat.completions.create({
      ...ask("Hello"),
      tools: [tool("add")],
      tool_choice: "none",
    });
    expect(off.choices[0]?.message.content).toBe("Hello");
  });

  it("answers JSON held to the schema asked for", async () => {
    const client = await start();
    const answer = await client.chat.completions.create({
      ...ask('VALUE {"n":3}'),
      response_format: { type: "json_schema", json_schema: { name: "x", schema: {} } },
    });
    expect(answer.choices[0]?.message.content).toBe('{"n":3}');
  });
});

describe("refusals", () => {
  it("gives the CLI's own, before a stream begins too", async () => {
    const client = await start();
    const refused = { status: 401, message: expect.stringContaining("Not signed in") };
    await expect(client.chat.completions.create(ask("FAIL"))).rejects.toMatchObject(refused);
    await expect(
      client.chat.completions.create({ ...ask("FAIL"), stream: true }),
    ).rejects.toMatchObject(refused);
    await expect(
      client.chat.completions.create({ ...ask("No value"), tools: [tool("add")] }),
    ).rejects.toMatchObject({ status: 500 });
  });

  it("fails a stream whose answer began again after a part was sent", async () => {
    const client = await start();
    const whole = await client.chat.completions.create(ask("AGAIN"));
    expect(whole.choices[0]?.message.content).toBe("one two");
    const read = async () => {
      const stream = await client.chat.completions.create({ ...ask("AGAIN"), stream: true });
      for await (const _ of stream);
    };
    await expect(read()).rejects.toThrow(/began again/);
  });

  it("refuses what it cannot do instead of leaving it out", async () => {
    const client = await start();
    const image = { type: "image_url" as const, image_url: { url: "data:," } };
    await expect(
      client.chat.completions.create({
        model: "sonnet",
        messages: [{ role: "user", content: [image] }],
      }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining("image_url") });
    await expect(client.chat.completions.create({ ...ask("x"), n: 2 })).rejects.toMatchObject({
      status: 400,
    });
    await expect(client.embeddings.create({ model: "x", input: "x" })).rejects.toMatchObject({
      status: 404,
    });
    expect(endpoint.spent.requests).toBe(0);
  });

  it("says that the CLI is not there", async () => {
    const client = await start({ command: ["no-such-program"] });
    await expect(client.chat.completions.create(ask("x"))).rejects.toMatchObject({
      message: expect.stringContaining("did not start"),
    });
  });

  it("stops at the budget, requests that waited their turn too", async () => {
    const client = await start({ budget: 1, atOnce: 1 });
    const all = await Promise.allSettled(
      ["1", "2", "3", "4"].map((n) => client.chat.completions.create(ask(n))),
    );
    expect(all.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(endpoint.spent).toEqual({ requests: 2, dollars: 1 });
  });

  it("takes only its own key, when it has one", async () => {
    const client = await start({ key: "right" }, "wrong");
    await expect(client.models.list()).rejects.toMatchObject({ status: 401 });
    const known = new OpenAI({ baseURL: endpoint.url, apiKey: "right" });
    expect((await known.models.list()).data.map((m) => m.id)).toContain("sonnet");
  });

  it("refuses web pages, under a name of their own too", async () => {
    await start();
    const { port } = new URL(endpoint.url);
    const status = (headers: Record<string, string>) =>
      new Promise((done, failed) =>
        request({ host: "127.0.0.1", port, path: "/v1/models", headers })
          .on("response", (res) => done(res.resume().statusCode))
          .on("error", failed)
          .end(),
      );
    expect(await status({ origin: "https://a.example" })).toBe(403);
    expect(await status({ host: `a.example:${port}` })).toBe(403);
    expect(await status({})).toBe(200);
  });

  it("ends the CLI of a client that left", async () => {
    const client = await start({ atOnce: 1 });
    const stream = await client.chat.completions.create({ ...ask("HANG"), stream: true });
    for await (const chunk of stream) if (chunk.choices[0]?.delta.content) break;
    // The only place is free again, and what it may have cost is counted.
    const next = await client.chat.completions.create(ask("Next"));
    expect(next.choices[0]?.message.content).toBe("Next");
    expect(endpoint.spent).toEqual({ requests: 2, dollars: 0.6 });
  });
});

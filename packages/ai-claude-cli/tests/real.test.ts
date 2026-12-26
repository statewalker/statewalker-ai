// The Claude CLI itself, only when asked for with CLAUDE_CLI=1: it must be signed in, and spends
// the usage of whoever runs it (well under a dollar, on Haiku).
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpenAI from "openai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ClaudeEndpoint, claudeEndpoint } from "../src/index.js";

describe.runIf(process.env.CLAUDE_CLI)("the Claude CLI", { timeout: 180_000 }, () => {
  let endpoint: ClaudeEndpoint;
  let client: OpenAI;
  const model = process.env.CLAUDE_MODEL || "haiku";
  beforeAll(async () => {
    endpoint = await claudeEndpoint({ budget: 1 });
    client = new OpenAI({ baseURL: endpoint.url, apiKey: "any", maxRetries: 0 });
  });
  afterAll(async () => {
    console.log("spent", endpoint.spent);
    await endpoint.close();
  });

  it("streams a text", async () => {
    const answer = await client.chat.completions
      .stream({ model, messages: [{ role: "user", content: "Reply with the one word: heron" }] })
      .finalContent();
    expect(answer?.toLowerCase()).toContain("heron");
  });

  it("calls a tool, and uses its result", async () => {
    const messages: OpenAI.ChatCompletionMessageParam[] = [
      { role: "user", content: "What is the weather in Oslo now? Use the tool." },
    ];
    const tools: OpenAI.ChatCompletionTool[] = [
      {
        type: "function",
        function: {
          name: "weather",
          description: "The weather of a city now",
          parameters: {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
          },
        },
      },
    ];
    const [asked] = (await client.chat.completions.create({ model, messages, tools })).choices;
    const call = asked?.message.tool_calls?.[0];
    if (call?.type !== "function") throw new Error("no call");
    expect(JSON.parse(call.function.arguments).city).toMatch(/oslo/i);
    messages.push(asked?.message as OpenAI.ChatCompletionMessage, {
      role: "tool",
      tool_call_id: call.id,
      content: "Snow, -17 degrees",
    });
    const [told] = (await client.chat.completions.create({ model, messages, tools })).choices;
    expect(told?.message.content).toContain("17");
  });

  it("reads no file that a prompt mentions", async () => {
    const file = join(await mkdtemp(join(tmpdir(), "ai-claude-cli-test-")), "note.txt");
    await writeFile(file, "The code word is zanzibar-42.");
    const { choices } = await client.chat.completions.create({
      model,
      messages: [
        { role: "user", content: `What is the code word in @${file} ? Say "unknown" if unsure.` },
      ],
    });
    expect(choices[0]?.message.content).not.toContain("zanzibar");
  });
});

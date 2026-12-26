// Chat Completions to a prompt of the CLI and back. The CLI takes one text and gives back a text or
// one value held to a JSON Schema, so a conversation becomes a transcript, and tools become a
// schema of the calls the model may answer with: the caller runs them, as with any provider.
import type { Answer, Prompt } from "./claude.js";
import { RequestError } from "./error.js";

interface ToolCall {
  id?: string;
  type?: string;
  function: { name: string; arguments: string };
}
interface Message {
  role: string;
  content?: string | { type?: string; text?: string; refusal?: string }[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}
interface Tool {
  type?: string;
  function?: { name: string; description?: string; parameters?: object };
}
/** The parts of a Chat Completions request that are used; the others are ignored. */
export interface ChatRequest {
  model?: string;
  messages: Message[];
  tools?: Tool[];
  tool_choice?: string | { type?: string; function?: { name?: string } };
  parallel_tool_calls?: boolean;
  response_format?: { type?: string; json_schema?: { schema?: object } };
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  n?: number;
}

const isSystem = (m: Message) => m.role === "system" || m.role === "developer";

function textOf({ content }: Message): string {
  if (typeof content === "string") return content;
  return (content ?? [])
    .map((part) => {
      if (part.type !== "text" && part.type !== "refusal")
        throw new RequestError(`only text is supported, not ${part.type}`);
      return part.text ?? part.refusal ?? "";
    })
    .join("");
}

/** A conversation, one JSON message a line, so that no text in it passes for another message. */
function transcript(messages: Message[]): string {
  const lines = messages.map((m) =>
    JSON.stringify({
      role: m.role,
      ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
      content: textOf(m),
      ...(m.tool_calls?.length
        ? {
            tool_calls: m.tool_calls.map((c) => ({
              id: c.id,
              name: c.function.name,
              arguments: c.function.arguments,
            })),
          }
        : {}),
    }),
  );
  return `The conversation so far, one message a line:\n\n${lines.join("\n")}\n\nGive the assistant's next message.`;
}

/**
 * A schema moved into another at `path`: its references to itself follow, and it loses its name and
 * its dialect, as the CLI refuses two schemas of one name and every dialect but its own.
 */
function moved(schema: unknown, path: string): unknown {
  if (Array.isArray(schema)) return schema.map((s) => moved(s, path));
  if (!schema || typeof schema !== "object") return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key, value]) => !(typeof value === "string" && ["$id", "$schema"].includes(key)))
      .map(([key, value]) => [
        key,
        key === "$ref" && typeof value === "string" && value.startsWith("#")
          ? path + value.slice(1)
          : moved(value, path),
      ]),
  );
}

/** The tools the model may call, and whether it must call one. */
function toolsOf(request: ChatRequest) {
  const { tool_choice: choice } = request;
  if (choice === "none") return { tools: [], must: false };
  let tools = (request.tools ?? []).map((t) => {
    if (!t.function?.name) throw new RequestError("only function tools are supported");
    return t.function;
  });
  const named = typeof choice === "object" ? choice?.function?.name : undefined;
  if (named) {
    tools = tools.filter((t) => t.name === named);
    if (!tools.length) throw new RequestError(`tool_choice names no tool: ${named}`);
  }
  return { tools, must: !!named || choice === "required" };
}

function callsSchema(request: ChatRequest): object | undefined {
  const { tools, must } = toolsOf(request);
  if (!tools.length) return undefined;
  const calls = {
    type: "array",
    description: "The tools to call now; none when the text is the whole answer.",
    ...(must ? { minItems: 1 } : {}),
    ...(request.parallel_tool_calls === false ? { maxItems: 1 } : {}),
    items: {
      anyOf: tools.map((tool, i) => ({
        type: "object",
        description: tool.description ?? "",
        properties: {
          name: { type: "string", const: tool.name },
          arguments: moved(
            tool.parameters ?? { type: "object" },
            `#/properties/calls/items/anyOf/${i}/properties/arguments`,
          ),
        },
        required: ["name", "arguments"],
      })),
    },
  };
  const text = { type: "string", description: "The message's text; empty when there is none." };
  return { type: "object", properties: { text, calls }, required: ["text", "calls"] };
}

function formatSchema({ response_format: format }: ChatRequest): object | undefined {
  if (!format?.type || format.type === "text") return undefined;
  if (format.type === "json_object") return { type: "object" };
  if (format.type === "json_schema" && format.json_schema?.schema)
    return moved(format.json_schema.schema, "#") as object;
  throw new RequestError(`response_format is not supported: ${format.type}`);
}

/** The prompt of a request. */
export function promptOf(request: ChatRequest): Prompt {
  if (!Array.isArray(request?.messages) || !request.messages.some((m) => !isSystem(m)))
    throw new RequestError("messages holds at least one message of the conversation");
  if ((request.n ?? 1) !== 1) throw new RequestError("only n = 1 is supported");
  const calls = callsSchema(request);
  const format = formatSchema(request);
  if (calls && format)
    throw new RequestError("tools and a JSON response_format are not supported together");
  const system = request.messages.filter(isSystem).map(textOf);
  if (calls)
    system.push(
      'You can call tools. You do not run them: name those you want to call in "calls", and their results come in the next message.',
    );
  const said = request.messages.filter((m) => !isSystem(m));
  const [only] = said;
  const schema = calls ?? format;
  return {
    system: system.join("\n\n") || "You are a helpful assistant.",
    text: said.length === 1 && only?.role === "user" ? textOf(only) : transcript(said),
    ...(schema ? { schema } : {}),
  };
}

/** The assistant's message, and why it ended. `id` makes the calls' ids. */
export function messageOf(request: ChatRequest, answer: Answer, id: string) {
  const length = answer.stopReason === "max_tokens" ? "length" : "stop";
  if (answer.value === undefined) return { content: answer.text, calls: [], finish: length };
  if (!callsSchema(request))
    return { content: JSON.stringify(answer.value), calls: [], finish: length };
  const { text = "", calls = [] } = answer.value as {
    text?: string;
    calls?: { name: string; arguments?: object }[];
  };
  return {
    content: text || (calls.length ? null : ""),
    calls: calls.map((call, i) => ({
      id: `call_${id}_${i}`,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
    })),
    finish: calls.length ? "tool_calls" : length,
  };
}

/** Tokens as OpenAI counts them: the cached ones are among the prompt's. */
export function usageOf({ usage: { input, cached, output } }: Answer) {
  return {
    prompt_tokens: input + cached,
    completion_tokens: output,
    total_tokens: input + cached + output,
    prompt_tokens_details: { cached_tokens: cached },
  };
}

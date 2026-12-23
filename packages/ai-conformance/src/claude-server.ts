// A Claude endpoint for the conformance suite: the Messages API, streamed, answering from a script.
// It serves what the fake model (model.ts, Chat Completions) cannot: signed thinking.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export type ClaudeBlock =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown };

/** One answer: its content blocks, or the HTTP status of a refusal. */
export type ClaudeAnswer = ClaudeBlock[] | number;

export interface ClaudeRequest {
  model: string;
  messages: { role: string; content: string | ClaudeBlock[] }[];
}

export interface FakeClaude {
  /** The base URL as Claude's SDKs take it: without `/v1`. */
  url: string;
  /** The requests of the Messages API, in order. */
  requests: ClaudeRequest[];
  /** The next answers, in order; without one a request is answered "done". */
  script(...answers: ClaudeAnswer[]): void;
  close(): Promise<void>;
}

/** A block as it opens, and the delta that fills it. */
function streamed(block: ClaudeBlock): [unknown, unknown[]] {
  if (block.type === "text")
    return [{ ...block, text: "" }, [{ type: "text_delta", text: block.text }]];
  if (block.type === "thinking")
    return [
      { ...block, thinking: "", signature: "" },
      [
        ...(block.thinking ? [{ type: "thinking_delta", thinking: block.thinking }] : []),
        { type: "signature_delta", signature: block.signature },
      ],
    ];
  if (block.type === "tool_use")
    return [
      { ...block, input: {} },
      [{ type: "input_json_delta", partial_json: JSON.stringify(block.input) }],
    ];
  return [block, []];
}

export async function fakeClaude(): Promise<FakeClaude> {
  const requests: ClaudeRequest[] = [];
  const answers: ClaudeAnswer[] = [];
  const server = createServer(async (req, res) => {
    // A deployment in a browser asks from another origin.
    const cors = { "access-control-allow-origin": "*" };
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        ...cors,
        "access-control-allow-headers": String(req.headers["access-control-request-headers"] ?? ""),
      });
      return res.end();
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const refuse = (status: number, type: string) => {
      res.writeHead(status, { ...cors, "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type, message: type } }));
    };
    if (req.method !== "POST" || new URL(req.url ?? "/", "http://x").pathname !== "/v1/messages")
      return refuse(404, "not_found_error");
    const request = JSON.parse(body) as ClaudeRequest;
    requests.push(request);
    const answer = answers.shift() ?? [{ type: "text" as const, text: "done" }];
    if (typeof answer === "number") return refuse(answer, "overloaded_error");
    res.writeHead(200, { ...cors, "content-type": "text/event-stream" });
    const send = (type: string, data: object) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send("message_start", {
      message: {
        id: `msg_${requests.length}`,
        type: "message",
        role: "assistant",
        model: request.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    for (const [index, block] of answer.entries()) {
      const [content_block, deltas] = streamed(block);
      send("content_block_start", { index, content_block });
      for (const delta of deltas) send("content_block_delta", { index, delta });
      send("content_block_stop", { index });
    }
    const stop_reason = answer.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn";
    send("message_delta", {
      delta: { stop_reason, stop_sequence: null },
      usage: { output_tokens: 1 },
    });
    send("message_stop", {});
    res.end();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    script: (...next) => {
      answers.splice(0, answers.length, ...next);
    },
    close: () =>
      new Promise<void>((ok) => {
        server.close(() => ok());
        server.closeAllConnections();
      }),
  };
}

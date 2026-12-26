// The endpoint: `/v1/chat/completions` and `/v1/models` on this machine only. It spends the sign-in
// of whoever started it, so it refuses web pages (a page open in this machine's browser reaches the
// port too), asks for a key when it has one, and stops at a budget.
import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { type ChatRequest, messageOf, promptOf, usageOf } from "./chat.js";
import { type Ask, claudeCli } from "./claude.js";
import { RequestError } from "./error.js";

export interface ClaudeEndpointOptions {
  /** The port on 127.0.0.1; a free one when absent. */
  port?: number;
  /** The model of a request that names none of Claude's. Default `sonnet`. */
  model?: string;
  /** Requests are refused once the CLI's own estimates reach this many dollars. Default 5. */
  budget?: number;
  /** How many CLIs run at once. Default 3. */
  atOnce?: number;
  /** The key requests must carry (`Authorization: Bearer`); any is taken when absent. */
  key?: string;
  /** The CLI: the program and its first arguments. Default `["claude"]`. */
  command?: string[];
}

export interface ClaudeEndpoint {
  /** The base URL OpenAI's clients take: `http://127.0.0.1:<port>/v1`. */
  url: string;
  /** What it was asked so far, and the CLI's estimate of the cost. */
  spent: { requests: number; dollars: number };
  close(): Promise<void>;
}

const ALIASES = ["haiku", "sonnet", "opus", "fable"];
const isClaude = (name: string) => ALIASES.includes(name) || /^claude-[\w.-]+$/.test(name);
const MAX_BODY = 32 * 1024 * 1024;
/** What a run cut off counts for at least, in dollars. */
const CUT_OFF = 0.1;

async function bodyOf(req: IncomingMessage): Promise<ChatRequest> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new RequestError("the request is too large", 413);
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError("the body is not JSON");
  }
}

function same(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Starts the endpoint. */
export async function claudeEndpoint(options: ClaudeEndpointOptions = {}): Promise<ClaudeEndpoint> {
  const { model: usual = "sonnet", budget = 5, atOnce = 3, key, command = ["claude"] } = options;
  if (!(budget > 0)) throw new Error(`the budget is not an amount of dollars: ${budget}`);
  if (!Number.isInteger(atOnce) || atOnce < 1) throw new Error(`atOnce is not a count: ${atOnce}`);
  if (!isClaude(usual)) throw new Error(`not a model of Claude: ${usual}`);
  const cli = await claudeCli(command, atOnce);
  const spent = { requests: 0, dollars: 0 };
  let dearest = CUT_OFF;

  /** Asks within the budget, and counts what it cost. */
  const ask: Ask = (model, prompt, how) =>
    cli(model, prompt, {
      ...how,
      onStart() {
        if (spent.dollars >= budget)
          throw new RequestError(`the budget of $${budget} is spent`, 403, "insufficient_quota");
        spent.requests++;
      },
      onCost(dollars) {
        // A run cut off was paid for too: as much as the dearest so far.
        dearest = Math.max(dearest, dollars ?? 0);
        spent.dollars += dollars ?? dearest;
      },
    });

  function admit(req: IncomingMessage) {
    // A page's own name can lead to this machine, so the name asked for counts too.
    const local = /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? "");
    if (req.headers.origin || !local)
      throw new RequestError("web pages may not use this endpoint", 403, "permission_error");
    if (key && !same(req.headers.authorization ?? "", `Bearer ${key}`))
      throw new RequestError("the key is not this endpoint's", 401, "authentication_error");
  }

  async function complete(req: IncomingMessage, res: ServerResponse) {
    const request = await bodyOf(req);
    const prompt = promptOf(request);
    const model = isClaude(request.model ?? "") ? (request.model as string) : usual;
    const id = randomUUID().replaceAll("-", "");
    const base = {
      id: `chatcmpl-${id}`,
      created: Math.floor(Date.now() / 1000),
      model,
    };
    const send = (more: object) =>
      res.write(
        `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", ...more })}\n\n`,
      );
    const delta = (delta: object, finish_reason: string | null = null) =>
      send({ choices: [{ index: 0, delta, logprobs: null, finish_reason }] });
    // Opened by the first words, so that a request that fails before them has its own status.
    const open = () => {
      if (res.headersSent) return;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      delta({ role: "assistant", content: "" });
    };
    // The client left: its CLI ends.
    const left = new AbortController();
    res.on("close", () => left.abort());

    let written = "";
    const answer = await ask(model, prompt, {
      signal: left.signal,
      ...(request.stream
        ? {
            onText(text: string) {
              open();
              written += text;
              delta({ content: text });
            },
          }
        : {}),
    });
    const { content, calls, finish } = messageOf(request, answer, id);
    const usage = usageOf(answer);
    if (!request.stream) {
      const message = {
        role: "assistant",
        content,
        refusal: null,
        ...(calls.length ? { tool_calls: calls } : {}),
      };
      json(res, 200, {
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, message, logprobs: null, finish_reason: finish }],
        usage,
      });
      return;
    }
    open();
    // The CLI starts its answer again when its connection breaks: what was sent is then wrong.
    if (!(content ?? "").startsWith(written))
      throw new RequestError("the answer began again after a part was sent", 500, "server_error");
    const rest = (content ?? "").slice(written.length);
    if (rest) delta({ content: rest });
    if (calls.length) delta({ tool_calls: calls.map((call, index) => ({ index, ...call })) });
    delta({}, finish);
    if (request.stream_options?.include_usage) send({ choices: [], usage });
    res.end("data: [DONE]\n\n");
  }

  const modelOf = (id: string) => ({ id, object: "model", created: 0, owned_by: "anthropic" });
  const server = createServer(async (req, res) => {
    try {
      admit(req);
      const { pathname } = new URL(req.url ?? "/", "http://localhost");
      const named = /^\/v1\/models\/([^/]+)$/.exec(pathname)?.[1];
      if (req.method === "POST" && pathname === "/v1/chat/completions") await complete(req, res);
      else if (req.method === "GET" && pathname === "/v1/models")
        json(res, 200, { object: "list", data: ALIASES.map(modelOf) });
      else if (req.method === "GET" && named && isClaude(named)) json(res, 200, modelOf(named));
      else throw new RequestError(`there is no ${req.method} ${pathname}`, 404);
    } catch (e) {
      if (res.destroyed) return;
      const { message } = e as Error;
      const [status, type] =
        e instanceof RequestError ? [e.status, e.type] : [500, "server_error" as string];
      const error = { message, type, param: null, code: null };
      // The answer has begun: its stream says the error.
      if (res.headersSent) res.end(`data: ${JSON.stringify({ error })}\n\n`);
      else json(res, status, { error });
    }
  });
  await new Promise<void>((done, failed) => {
    server.once("error", failed);
    server.listen(options.port ?? 0, "127.0.0.1", done);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    spent,
    close: () =>
      new Promise((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

function json(res: ServerResponse, status: number, body: object) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

// The scripted model served over HTTP, for deployments that reach their providers through the
// network: `@statewalker/ai-environment/scripted-model` (which holds the script: CALL, FAIL, HOLD,
// BIG, the summarizer and the risk classifier) behind a Node server on a local port.
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { type ScriptedRequest, scriptedModel } from "@statewalker/ai-environment/scripted-model";

export type ModelRequest = ScriptedRequest;

export interface FakeModel {
  /** The OpenAI-compatible base URL (ends in /v1). */
  url: string;
  requests: ModelRequest[];
  /** Resolves once a `HOLD <name>` request has arrived (it is then held). */
  held(name: string): Promise<void>;
  /** Answers the `HOLD <name>` request (now, or as soon as it arrives). */
  release(name: string): void;
  /** Makes every request naming `model` answer HTTP `status` (until `heal(model)`). */
  fail(model: string, status: number): void;
  heal(model: string): void;
  /** The model names GET /v1/models lists. */
  listed: string[];
  /**
   * The deployment's model configuration (the MODELS var) for this server: one provider,
   * "scripted", and its models (`scripted/default` unless others are given), the first the default.
   */
  /**
   * The MODELS var of a deployment served by this model: the `scripted` provider (with `provider`'s
   * fields added, e.g. its `rate`), any further `providers` (each served here too), and `models`.
   */
  deploymentModels(config?: {
    models?: Record<string, unknown>[];
    default?: string;
    provider?: Record<string, unknown>;
    providers?: Record<string, unknown>[];
  }): string;
  close(): Promise<void>;
}

async function body(req: IncomingMessage): Promise<string> {
  let b = "";
  for await (const chunk of req) b += chunk;
  return b;
}

export async function fakeModel(): Promise<FakeModel> {
  const model = scriptedModel();
  const { requests, listed } = model;
  const server = createServer(async (req, res) => {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const method = req.method ?? "GET";
    const answer = await model.fetch(
      new Request(`http://127.0.0.1${req.url ?? "/"}`, {
        method,
        headers,
        ...(method === "GET" || method === "HEAD" ? {} : { body: await body(req) }),
      }),
    );
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    // As it comes: `PART` answers in two chunks.
    if (answer.body) for await (const chunk of answer.body) res.write(chunk);
    res.end();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/v1`;
  return {
    url,
    requests,
    listed,
    fail: model.fail,
    heal: model.heal,
    deploymentModels: (config = {}) => {
      const models = config.models ?? [{ id: "scripted/default", alias: "default" }];
      return JSON.stringify({
        providers: [
          { id: "scripted", api: "openai-completions", baseUrl: url, ...config.provider },
          ...(config.providers ?? []).map((p) => ({
            api: "openai-completions",
            baseUrl: url,
            ...p,
          })),
        ],
        models,
        default: config.default ?? String(models[0]?.id),
      });
    },
    held: model.held,
    release: model.release,
    close: () =>
      new Promise<void>((ok) => {
        model.releaseAll();
        server.close(() => ok());
        server.closeAllConnections();
      }),
  };
}

// A Worker that runs one scripted turn in its own realm (statewalker/statewalker-root#938): the
// scripted model serves the gateway's `local` provider in process, with no server and no network.
// tests/scripted-model.test.ts calls it on Node and Bun directly, and on workerd through wrangler.
import { normalizeContext } from "@earendil-works/pi-ai";
import { checkModelsConfig, ModelGateway, resolveModels } from "@statewalker/ai-environment";
import { scriptedModel } from "@statewalker/ai-environment/scripted-model";

type Msg = Record<string, unknown>;

export async function scriptedTurn(): Promise<{ answers: Msg[]; requests: number }> {
  const model = scriptedModel();
  const gateway = new ModelGateway({
    secrets: async () => undefined,
    meter: { record: () => {} },
    local: model,
  });
  const { catalog } = resolveModels([
    {
      level: "deployment",
      config: checkModelsConfig({
        providers: [{ id: "local", api: "local" }],
        models: [{ id: "local/scripted", maxTokens: 512 }],
      }),
    },
  ]);
  const pinned = { catalog, model: "local/scripted", fallbacks: [] };
  const meta = { session: "s-1", user: "ann", project: "home" };
  const tools = [{ name: "read", description: "Read a file", parameters: { type: "object" } }];
  const ask = (messages: Msg[]) =>
    gateway.request(
      pinned,
      {
        context: normalizeContext({ systemPrompt: "SYSTEM", messages, tools } as never) as never,
        maxTokens: 100,
      },
      () => true,
      meta,
    );
  const user = { role: "user", content: 'CALL read {"path":"/a.txt"}', timestamp: 0 };
  const first = await ask([user]);
  const call = (first.message.content as Msg[]).find((c) => c.type === "toolCall");
  const second = await ask([
    user,
    first.message as never,
    {
      role: "toolResult",
      toolCallId: call?.id,
      toolName: "read",
      content: [{ type: "text", text: "hello" }],
      isError: false,
      timestamp: 0,
    },
  ]);
  return {
    answers: [first.message as never, second.message as never],
    requests: model.requests.length,
  };
}

export default {
  async fetch(): Promise<Response> {
    return Response.json(await scriptedTurn());
  },
};

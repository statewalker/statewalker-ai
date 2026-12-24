// The published scripted model (@statewalker/ai-environment/scripted-model, statewalker/statewalker-root#938)
// answering a turn in process, inside the runtime itself: on CellB's runtimes (Node, and Bun when
// the suite runs under Bun) the Worker module is called in this realm; on workerd it is started by
// wrangler and asked over HTTP. The turn is one tool call and a final answer from its result.
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RUNTIME } from "../src/deployment.js";

const WORKER = fileURLToPath(new URL("../fixtures/scripted-worker/worker.ts", import.meta.url));

async function turnInRuntime(): Promise<{ answers: Record<string, unknown>[]; requests: number }> {
  if (RUNTIME === "workerd") {
    const { unstable_startWorker } = await import("wrangler");
    const worker = await unstable_startWorker({
      entrypoint: WORKER,
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      dev: { server: { port: 0 }, inspector: false, logLevel: "warn" },
    });
    try {
      const res = await worker.fetch("http://worker/");
      return (await res.json()) as never;
    } finally {
      await worker.dispose();
    }
  }
  const { scriptedTurn } = await import(WORKER);
  return scriptedTurn();
}

describe("the scripted model in the runtime's own realm", () => {
  it.runIf(RUNTIME === "node" || RUNTIME === "workerd")(
    "answers a tool call, then a final answer from its result",
    async () => {
      const { answers, requests } = await turnInRuntime();
      expect(requests).toBe(2);
      expect(answers[0]).toMatchObject({ stopReason: "toolUse" });
      expect(answers[0]?.content).toEqual([
        expect.objectContaining({ type: "toolCall", name: "read", arguments: { path: "/a.txt" } }),
      ]);
      expect(answers[1]).toMatchObject({
        stopReason: "stop",
        content: [{ type: "text", text: "RESULT: hello" }],
      });
    },
  );
});

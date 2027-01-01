// The Workspace DO's record of model requests: what a request wrote to the provider's cache is kept
// (statewalker/statewalker-ai#157), in a store made before that was told too.
import { DatabaseSync } from "node:sqlite";
import type { ModelRequestMeta, ModelUsage, SqlLike } from "@statewalker/ai-environment";
import { expect, it } from "vitest";
import { ModelStore } from "../src/model-store.js";

const META = { session: "s", user: "ann", project: "alpha" } as ModelRequestMeta;
const USAGE: ModelUsage = {
  model: "m",
  provider: "p",
  input_tokens: 1,
  output_tokens: 2,
  cached_tokens: 3,
  cache_write_tokens: 4,
  latency_ms: 5,
  outcome: "ok",
  charged: true,
};

it("keeps the tokens written to the provider's cache, in a store made before they were told too", () => {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec: (query: string, ...bindings: unknown[]) => {
      const rows = db.prepare(query).all(...(bindings as never[]));
      return { toArray: () => rows };
    },
  } as unknown as SqlLike;
  sql.exec(`CREATE TABLE model_usage (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL, turn TEXT, user TEXT NOT NULL,
    project TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cached_tokens INTEGER NOT NULL,
    cost REAL, latency_ms INTEGER NOT NULL, outcome TEXT NOT NULL, charged INTEGER NOT NULL,
    created INTEGER NOT NULL)`);
  sql.exec(`INSERT INTO model_usage (session, user, project, provider, model, input_tokens,
    output_tokens, cached_tokens, latency_ms, outcome, charged, created)
    VALUES ('old', 'ann', 'alpha', 'p', 'm', 1, 2, 3, 5, 'ok', 1, 0)`);
  new ModelStore(sql).record(USAGE, META);
  // Opened again: the column is there.
  expect(new ModelStore(sql).usage()).toMatchObject([
    { session: "old", cache_write_tokens: 0 },
    { ...META, ...USAGE },
  ]);
});

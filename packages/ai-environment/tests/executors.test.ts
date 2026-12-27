// The deployment's executors (statewalker/statewalker-root#142, #418): what EXECUTORS picks over
// what the runtime offers.
import { describe, expect, it } from "vitest";
import type { CodeEngine } from "../src/code-engines.js";
import { parseExecutors, unmetRequirement } from "../src/executors.js";

const pyodide: CodeEngine = {
  programs: ["python", "python3"],
  open: async () => ({ run: async () => ({ stdout: "", stderr: "", exitCode: 0 }), close() {} }),
};

describe("the light container executor", () => {
  it("runs python by default where the runtime offers it, before an engine", () => {
    const plan = parseExecutors(undefined, {
      isolate: true,
      lightContainer: true,
      engines: { pyodide },
    });
    expect(plan.executors.python).toEqual({ kind: "light-container" });
    expect(plan.executors.node).toEqual({ kind: "isolate" });
  });

  it("keeps the engine when the deployment asks for it", () => {
    const plan = parseExecutors(JSON.stringify({ python: "pyodide" }), {
      isolate: true,
      lightContainer: true,
      engines: { pyodide },
    });
    expect(plan.executors.python).toMatchObject({ kind: "engine", engine: "pyodide" });
  });

  it("falls back to the engine where the runtime has no light container", () => {
    const plan = parseExecutors(undefined, {
      isolate: true,
      lightContainer: false,
      engines: { pyodide },
    });
    expect(plan.executors.python).toMatchObject({ kind: "engine", engine: "pyodide" });
  });

  it("reports a light container the runtime does not offer, and refuses an agent requiring python", () => {
    const plan = parseExecutors(JSON.stringify({ python: "light-container" }), {
      isolate: false,
      lightContainer: false,
      engines: {},
    });
    expect(plan.executors.python).toBeUndefined();
    expect(plan.problems).toContain("EXECUTORS.python: no light container here");
    expect(unmetRequirement("code/py", ["python"], plan)).toMatch(/requires python/);
  });
});

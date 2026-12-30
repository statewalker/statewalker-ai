import { MemFilesApi } from "@statewalker/webrun-files-mem";
import * as esbuild from "esbuild-wasm";
import { expect, test, vi } from "vitest";

// the runtime's module, which Node does not have: bundling needs none of it
vi.mock("cloudflare:workers", () => ({ RpcTarget: class {}, WorkerEntrypoint: class {} }));
const { bundleNodeScript } = await import("../src/node-runner.js");

test("a script bundles where the session may not look above its project", async () => {
  const files = new MemFilesApi();
  await files.write("/proj/lib.js", [new TextEncoder().encode("export const n = 42;")]);
  await files.write("/proj/s.mjs", [
    new TextEncoder().encode('import { n } from "./lib.js"; console.log(n);'),
  ]);
  const gated = new Proxy(files, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (!String(args[0]).startsWith("/proj"))
          throw new Error(`EACCES: may not read '${String(args[0])}'`);
        return value.apply(target, args);
      };
    },
  });
  expect(await bundleNodeScript(gated, "/proj/s.mjs", esbuild as never)).toContain("42");
});

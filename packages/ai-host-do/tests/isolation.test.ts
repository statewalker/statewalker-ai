import { expect, test } from "vitest";
import { isolatesApprovedOnly } from "../src/isolation.js";

const realm = (userAgent: string, worker: boolean) => ({
  navigator: { userAgent },
  ...(worker ? { WorkerGlobalScope: class {} } : {}),
});

test("only a runtime whose isolates run in the server's own process needs approved bundles", () => {
  // CellB on Node and Bun: before and since its Workers get workerd's navigator
  expect(isolatesApprovedOnly(realm("Node.js/24", false))).toBe(true);
  expect(isolatesApprovedOnly(realm("Bun/1.3", false))).toBe(true);
  expect(isolatesApprovedOnly(realm("Cloudflare-Workers", false))).toBe(true);
  // workerd and Cloudflare, a page's Worker, CellD
  expect(isolatesApprovedOnly(realm("Cloudflare-Workers", true))).toBe(false);
  expect(isolatesApprovedOnly(realm("Mozilla/5.0", true))).toBe(false);
  expect(isolatesApprovedOnly(realm("Deno/2.5", false))).toBe(false);
});

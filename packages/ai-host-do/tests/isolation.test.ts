import { expect, test } from "vitest";
import { hasPythonWorkers, inHostProcess, isolatesApprovedOnly } from "../src/isolation.js";

const realm = (userAgent: string | undefined, execPath?: string, worker = false) => ({
  ...(userAgent === undefined ? {} : { navigator: { userAgent } }),
  ...(execPath === undefined ? {} : { process: { execPath } }),
  ...(worker ? { WorkerGlobalScope: class {} } : {}),
});

test("a runtime whose isolates run in the server's own process needs approved bundles", () => {
  // CellB on Node and Bun, whatever `navigator` it gives its Workers
  expect(isolatesApprovedOnly(realm("Node.js/24", "/usr/bin/node"))).toBe(true);
  expect(isolatesApprovedOnly(realm("Bun/1.3", "/usr/bin/bun"))).toBe(true);
  expect(isolatesApprovedOnly(realm("Cloudflare-Workers", "/usr/bin/node"))).toBe(true);
  expect(isolatesApprovedOnly(realm(undefined, "/usr/bin/node"))).toBe(true);
  // without its `process`, still held to approved bundles
  expect(isolatesApprovedOnly(realm("Node.js/24"))).toBe(true);
  expect(isolatesApprovedOnly(realm("Cloudflare-Workers"))).toBe(true);
});

test("a runtime that isolates loaded code runs any bundle", () => {
  // workerd and Cloudflare, a page's Worker, CellD 0.6.3 (no WorkerGlobalScope)
  expect(isolatesApprovedOnly(realm("Cloudflare-Workers", "", true))).toBe(false);
  expect(isolatesApprovedOnly(realm("Cloudflare-Workers", undefined, true))).toBe(false);
  expect(isolatesApprovedOnly(realm("Mozilla/5.0", undefined, true))).toBe(false);
  expect(isolatesApprovedOnly(realm("Cloudflare-Workers", ""))).toBe(false);
});

test("only a Node or Bun server's realm sends pinned requests, whatever its user agent", () => {
  expect(inHostProcess(realm("Cloudflare-Workers", "/usr/bin/node"))).toBe(true);
  expect(inHostProcess(realm("Node.js/24"))).toBe(true);
  expect(inHostProcess(realm("Cloudflare-Workers", "", true))).toBe(false);
  expect(inHostProcess(realm("Cloudflare-Workers", ""))).toBe(false);
  expect(inHostProcess(realm("Mozilla/5.0", undefined, true))).toBe(false);
});

test("a Node or Bun server that calls itself workerd offers no Python Workers", () => {
  expect(hasPythonWorkers(realm("Cloudflare-Workers", "/usr/bin/node"))).toBe(false);
  expect(hasPythonWorkers(realm("Cloudflare-Workers", "", true))).toBe(true);
});

import { afterEach, expect, test, vi } from "vitest";
import { egressTransport } from "../src/egress-host.js";
import { lightContainerOffered } from "../src/light-container-runner.js";

afterEach(() => vi.unstubAllGlobals());

// CellB on Node gives its Workers workerd's navigator (statewalker/statewalker-ai#160)
test("pins egress and offers no Python Workers in a Node process that calls itself workerd", async () => {
  vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
  expect((await egressTransport()).pinned).toBe(true);
  expect(lightContainerOffered({})).toBe(false);
});

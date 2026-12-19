---
"@statewalker/ai-host-do": patch
---

CellB on Bun is treated as CellB on Node: `node` scripts run in isolates only once their bundle's hash is in `APPROVED_BUNDLES` (before, Bun ran any bundle, since only Node's user agent was recognized), and egress takes the node:https transport.

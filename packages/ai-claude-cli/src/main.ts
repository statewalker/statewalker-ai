#!/usr/bin/env node
// `ai-claude-cli`: starts the endpoint and says where it is.
import { parseArgs } from "node:util";
import { claudeEndpoint } from "./server.js";

const HELP = `The Claude CLI as an OpenAI-compatible endpoint on this machine, for your own tests.

  --port <n>        its port (8790)
  --model <name>    the model of requests that name none of Claude's (sonnet)
  --budget <usd>    refuse requests once the CLI's estimates reach it (5)
  --at-once <n>     how many CLIs run at once (3)
  --key <key>       the key requests must carry (any)`;

const { values } = parseArgs({
  // pnpm passes the "--" on.
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    port: { type: "string", default: "8790" },
    model: { type: "string", default: "sonnet" },
    budget: { type: "string", default: "5" },
    "at-once": { type: "string", default: "3" },
    key: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) console.log(HELP);
else {
  const endpoint = await claudeEndpoint({
    port: Number(values.port),
    model: values.model,
    budget: Number(values.budget),
    atOnce: Number(values["at-once"]),
    ...(values.key ? { key: values.key } : {}),
  });
  console.log(`OpenAI-compatible endpoint: ${endpoint.url}`);
  console.log(`Model ${values.model}, at most about $${values.budget}. Ctrl+C stops it.`);
  process.once("SIGINT", async () => {
    const { requests, dollars } = endpoint.spent;
    console.log(`\n${requests} requests, about $${dollars.toFixed(2)} by the CLI's estimate.`);
    await endpoint.close();
    process.exit(0);
  });
}

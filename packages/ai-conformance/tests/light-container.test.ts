// The light container (statewalker/statewalker-root#418, decided in #400 and its amendment): the
// default code executor for `python`, a Worker Loader isolate per run whose only files are the
// session's gated view, called back per operation. On CellB the runtime's host installs the
// engine (CPython for WASI, `installLightContainerEngines`); on workerd the isolate runs workerd's
// own Python. A file the session can't see answers `PermissionError`; each run is charged as
// `executor_cpu_ms:light-container`. Against the harness's own deployment, with the scripted
// model, over REST and RPC.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CAN,
  type Deployment,
  exportUsage,
  type FakeModel,
  fakeModel,
  login,
  restClient,
  rpcClient,
  type SessionClient,
  seed,
  startDeployment,
  type Turn,
} from "../src/index.js";

const HOST = new URL("../../ai-host-do/", import.meta.url);
const ADMIN_KEY = "conformance-admin-key";
const OPERATOR_KEY = "conformance-operator-key";
const AP = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";

const CATALOG = {
  "/code/plugin.json": JSON.stringify({ $schema: AP, name: "code", version: "1.0.0" }),
  "/code/dev.cellb.harness/agents/default.md": "---\nname: default\n---\nDEFAULT\n",
  "/code/dev.cellb.harness/agents/py.md": "---\nname: py\nrequires: [python]\n---\nPY\n",
};

type Connect = (deployment: Deployment, token: string) => Promise<SessionClient>;
const sockets: { close(): void }[] = [];
const transports: [string, Connect][] = [
  ["REST", async (d, token) => restClient(d, token)],
  [
    "RPC",
    async (d, token) => {
      const client = await rpcClient(d, token);
      sockets.push(client);
      return client;
    },
  ],
];

let model: FakeModel;
let deployment: Deployment;
let server: Server;
let requests = 0;

const SCRIPTS = {
  "rw.py": [
    "text = open('doc.txt').read()",
    "open('out.txt', 'w').write(str(len(text.split())))",
    "print('words', len(text.split()))",
  ].join("\n"),
  "peek.py": [
    "import sys",
    "try:",
    "    print(open(sys.argv[1]).read())",
    "except PermissionError:",
    "    print('PermissionError')",
    "    sys.exit(3)",
    "except FileNotFoundError:",
    "    print('FileNotFoundError')",
    "    sys.exit(4)",
  ].join("\n"),
  "net.py": [
    "import sys, urllib.request",
    "try:",
    "    print('reached', urllib.request.urlopen(sys.argv[1], timeout=5).status)",
    "except Exception as e:",
    "    print('no network:', type(e).__name__)",
  ].join("\n"),
};

beforeAll(async () => {
  model = await fakeModel();
  server = createServer((_, res) => {
    requests++;
    res.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  deployment = await startDeployment(HOST, {
    MODELS: model.deploymentModels(),
    DEV_LOGIN: "true",
    ADMIN_KEY,
    OPERATOR_KEY,
    CATALOG: JSON.stringify(CATALOG),
    DEFAULT_AGENT: "code/default",
    EXEC_TIMEOUT_MS: "30000",
  });
  const files: Record<string, string> = {};
  for (const t of ["rest", "rpc"]) {
    files[`/lc-${t}/.system/access`] = JSON.stringify({ [`ann-${t}`]: "owner" });
    files[`/lc-${t}/doc.txt`] = "one two three four";
    // A file in the project the session's capability refuses to read: EACCES at the gate.
    files[`/lc-${t}/secret.txt`] = "refused";
    files[`/lc-${t}/.system/permission-rules`] = JSON.stringify({
      deny: ["files.read:/secret.txt"],
    });
    for (const [name, text] of Object.entries(SCRIPTS)) files[`/lc-${t}/${name}`] = text;
    files[`/lc-other-${t}/.system/access`] = JSON.stringify({ [`ann-${t}`]: "owner" });
    files[`/lc-other-${t}/secret.txt`] = "not yours";
    // A project the user is no member of.
    files[`/lc-bob-${t}/.system/access`] = JSON.stringify({ [`bob-${t}`]: "owner" });
    files[`/lc-bob-${t}/secret.txt`] = "not yours";
  }
  await seed(deployment, ADMIN_KEY, files);
}, 120_000);
afterAll(async () => {
  for (const s of sockets) s.close();
  await deployment?.close();
  await model?.close();
  server?.close();
});

const call = (tool: string, args: unknown) => `CALL ${tool} ${JSON.stringify(args)}`;
const bash = (command: string) => call("bash", { command });
const results = (turn: Turn) => turn.items.filter((i) => i.kind === "tool_result");
const outputOf = (turn: Turn) => String(results(turn).at(-1)?.output);

describe.each(transports)("the light container over %s", (name, connect) => {
  const t = name.toLowerCase();
  const project = `lc-${t}`;
  const as = async (user: string) => {
    const client = await connect(deployment, await login(deployment, `${user}-${t}`));
    await client.setMode({ mode: "bypassPermissions" });
    return client;
  };

  it.runIf(CAN.lightContainer)(
    "runs python in a light container by default: it reads and writes a project file through the session's view",
    async () => {
      const ann = await as("ann");
      const s = await ann.startSession({ project });
      const turn = await ann.sendMessage(s.id, { content: bash("python rw.py") });
      expect(outputOf(turn)).toContain("words 4");
      const read = await ann.sendMessage(s.id, {
        content: call("read", { path: `/${project}/out.txt` }),
      });
      expect(outputOf(read)).toContain("4");
    },
    60_000,
  );

  it.runIf(CAN.lightContainer)(
    "answers PermissionError for a file the session's capability refuses",
    async () => {
      const ann = await as("ann");
      const s = await ann.startSession({ project });
      const turn = await ann.sendMessage(s.id, { content: bash("python peek.py secret.txt") });
      expect(outputOf(turn)).toContain("PermissionError");
      expect(outputOf(turn)).not.toContain("refused\n");
      expect(outputOf(turn)).toContain("exited with code 3");
    },
    60_000,
  );

  it.runIf(CAN.lightContainer)(
    "sees nothing of a project the user is not in: its files are absent, not refused",
    async () => {
      const ann = await as("ann");
      const s = await ann.startSession({ project });
      const turn = await ann.sendMessage(s.id, {
        content: bash(`python peek.py /lc-bob-${t}/secret.txt`),
      });
      expect(outputOf(turn)).toContain("FileNotFoundError");
      expect(outputOf(turn)).not.toContain("not yours");
      expect(outputOf(turn)).toContain("exited with code 4");
    },
    60_000,
  );

  // Refused per operation (JSPI); absent where the files are copied in (Node before 24).
  it.runIf(CAN.lightContainer)(
    "reads nothing of the user's other projects, nor whether a file is there",
    async () => {
      const ann = await as("ann");
      const s = await ann.startSession({ project });
      const peek = async (file: string) =>
        outputOf(
          await ann.sendMessage(s.id, { content: bash(`python peek.py /lc-other-${t}/${file}`) }),
        );
      const there = await peek("secret.txt");
      expect(there).toMatch(/^(PermissionError|FileNotFoundError)\n/);
      expect(there).not.toContain("not yours");
      // The same answer, but for the path a runtime's traceback names.
      const missing = await peek("missing.txt");
      expect(missing.replaceAll("missing.txt", "secret.txt")).toBe(there);
    },
    60_000,
  );

  it.runIf(CAN.lightContainer)(
    "reaches no network from python",
    async () => {
      const ann = await as("ann");
      const s = await ann.startSession({ project });
      const { port } = server.address() as AddressInfo;
      const turn = await ann.sendMessage(s.id, {
        content: bash(`python net.py http://127.0.0.1:${port}/`),
      });
      expect(outputOf(turn)).toContain("no network:");
      expect(requests).toBe(0);
    },
    60_000,
  );

  it.runIf(CAN.lightContainer)(
    "charges each run as executor_cpu_ms:light-container",
    async () => {
      const ann = await as("ann");
      const s = await ann.startSession({ project });
      await ann.sendMessage(s.id, { content: bash("python rw.py") });
      const records = (await exportUsage(deployment, OPERATOR_KEY, {
        workspace: "default",
      })) as { project?: string; meter?: string; session?: string }[];
      expect(
        records.filter(
          (r) =>
            r.project === project &&
            r.session === s.id &&
            r.meter === "executor_cpu_ms:light-container",
        ),
      ).not.toEqual([]);
    },
    60_000,
  );

  it.runIf(CAN.lightContainer)(
    "starts an agent that requires python",
    async () => {
      const ann = await as("ann");
      const s = await ann.startSession({ project, agent: "code/py" });
      expect(s.id).toBeTruthy();
    },
    60_000,
  );
});

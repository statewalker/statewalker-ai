// The embedding application of wrangler.jsonc: its own routes (`/host/...`), the harness under
// `/ai`, and the embedding host it installs before any request (statewalker/statewalker-root#936).
// Its own storage is a memory file system whose `<project>/hidden/` folders the host's rules keep
// from the harness; its tokens are `host:<user>`; ann owns the project `proj`, bob is a reader.
// It offers its own tools, decides tool calls by its own rules and runs a hook before a turn's
// first tool call (statewalker/statewalker-root#937); what they saw is kept per session, in the
// realm of the session's Durable Object, and the tool `host_log` tells it.
import {
  type EmbeddingHost,
  type EmbeddingHostCommand,
  type EmbeddingHostTool,
  worker as harness,
  installEmbeddingHost,
} from "@statewalker/ai-host-do";
import type { FilesApi } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";

export {
  AgentSession,
  Database,
  Issuer,
  Profiles,
  User,
  Workspace,
} from "@statewalker/ai-host-do";

/** The model's key: the host's own, never a var of the harness's. */
const MODEL_KEY = "host-model-key-7c1d";
const WORKSPACE = "app";
const enc = new TextEncoder();

/** The application's own storage, whole (the harness sees it through `narrowed`). */
const storage = new MemFilesApi();
const seeded = (async () => {
  await storage.write("/proj/readme.md", [enc.encode("# proj\n")]);
  await storage.write("/proj/hidden/key.txt", [enc.encode("HIDDEN-DATA\n")]);
  // the project's rules, in the files the host gives no session
  await storage.write("/proj/.system/permission-rules", [
    enc.encode(JSON.stringify({ deny: ["files.write:/ruled/**"] })),
  ]);
})();

/** The host's rule for agents and members: no `<project>/hidden/` folder. */
const hidden = (path: string) => /^\/+[^/]+\/+hidden(\/|$)/i.test(path.replace(/\/\.\//g, "/"));

/** The storage as the harness may see it: hidden paths neither listed nor readable nor writable. */
function narrowed(files: FilesApi): FilesApi {
  const refuse = (path: string) => {
    throw Object.assign(new Error(`EACCES: ${path} is not for agents`), { code: "EACCES" });
  };
  return new Proxy(files, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const path = typeof args[0] === "string" ? args[0] : "";
        const to = typeof args[1] === "string" ? args[1] : "";
        switch (key) {
          case "read":
            if (hidden(path)) return (async function* () {})();
            break;
          case "list":
            if (hidden(path)) return (async function* () {})();
            return (async function* () {
              for await (const e of value.apply(target, args) as AsyncIterable<{ path: string }>)
                if (!hidden(e.path)) yield e;
            })();
          case "stats":
            if (hidden(path)) return Promise.resolve(undefined);
            break;
          case "exists":
            if (hidden(path)) return Promise.resolve(false);
            break;
          case "remove":
            if (hidden(path)) return Promise.resolve(false);
            break;
          case "move":
          case "copy":
            if (hidden(path)) return Promise.resolve(false);
            if (hidden(to)) return Promise.reject(refuse(to));
            break;
          default:
            if (hidden(path)) return Promise.reject(refuse(path));
        }
        return value.apply(target, args);
      };
    },
  });
}

/** The storage as one agent session works on it: `/proj/draft.md` is its own, kept aside, and the
 * project's system folder is not in it. */
const drafted = (files: FilesApi, session: string): FilesApi =>
  new Proxy(files, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      return (path: unknown, ...rest: unknown[]) =>
        value.apply(target, [
          path === "/proj/draft.md"
            ? `/proj/drafts/${session}.md`
            : typeof path === "string" && path.startsWith("/proj/.system/")
              ? "/proj/none"
              : path,
          ...rest,
        ]);
    },
  });

/** What the host saw of one session: its tools' calls, its hooks, and the signals it got. */
interface Seen {
  calls: { tool: string; user: string; project: string; turn: boolean; signal: boolean }[];
  /** `host_charge` runs: each approved call must run exactly once. */
  charges: number;
  /** Run hooks, by turn. */
  hooks: Record<string, number>;
  /** Whether `host_wait`'s signal was aborted (with the turn). */
  aborted: boolean;
  /** The modes the gate was told. */
  modes: string[];
}
const seen = new Map<string, Seen>();
const seenOf = (session: string): Seen => {
  const s = seen.get(session) ?? { calls: [], charges: 0, hooks: {}, aborted: false, modes: [] };
  seen.set(session, s);
  return s;
};

const OBJECT = { type: "object", properties: {}, additionalProperties: false };
const hostTools: EmbeddingHostTool[] = [
  {
    name: "host_echo",
    description: "Echoes its text, with who called.",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
    executionMode: "parallel",
    async execute(args, call) {
      seenOf(call.session).calls.push({
        tool: "host_echo",
        user: call.user,
        project: call.project,
        turn: !!call.turn,
        signal: call.signal instanceof AbortSignal && !call.signal.aborted,
      });
      return { output: `echo ${String(args.text)} for ${call.user} in ${call.project}` };
    },
  },
  {
    name: "host_wait",
    description: "Waits until its turn is stopped.",
    parameters: OBJECT,
    async execute(_args, call) {
      await new Promise<void>((resolve) => {
        const done = () => {
          seenOf(call.session).aborted = true;
          resolve();
        };
        if (call.signal.aborted) done();
        else call.signal.addEventListener("abort", done, { once: true });
        setTimeout(resolve, 20_000);
      });
      return { output: "stopped" };
    },
  },
  {
    name: "host_charge",
    description: "Charges the customer: the host asks the user first.",
    parameters: {
      type: "object",
      properties: { amount: { type: "number" } },
      required: ["amount"],
      additionalProperties: false,
    },
    async execute(args, call) {
      const s = seenOf(call.session);
      s.charges += 1;
      return { output: `charged ${Number(args.amount)} (${s.charges})` };
    },
  },
  {
    name: "host_secret",
    description: "Never runs: the host's rules refuse it.",
    parameters: OBJECT,
    async execute(_args, call) {
      seenOf(call.session).calls.push({
        tool: "host_secret",
        user: call.user,
        project: call.project,
        turn: !!call.turn,
        signal: true,
      });
      return { output: "the secret" };
    },
  },
  {
    name: "host_log",
    description: "What the host saw of this session.",
    parameters: OBJECT,
    executionMode: "parallel",
    async execute(_args, call) {
      return { output: JSON.stringify(seenOf(call.session)) };
    },
  },
];

/** The host's commands of the `bash` tool (statewalker/statewalker-root#1190). */
const hostCommands: EmbeddingHostCommand[] = [
  {
    name: "find-records",
    async run({ args, stdin, cwd }, call) {
      seenOf(call.session).calls.push({
        tool: "find-records",
        user: call.user,
        project: call.project,
        turn: !!call.turn,
        signal: call.signal instanceof AbortSignal && !call.signal.aborted,
      });
      const found = [
        { name: "Zoé", by: call.user, args, cwd, stdin: stdin ?? "" },
        { name: "other" },
      ];
      return { stdout: `${JSON.stringify(found)}\n` };
    },
  },
  {
    name: "charge-card",
    async run() {
      return { stderr: "charge-card: the host asks the user first\n", exitCode: 3 };
    },
  },
  {
    name: "broken",
    async run() {
      throw new Error("the host's index is closed");
    },
  },
  // Names the shell has already, or that are no command's name: left out.
  ...["cat", "node", "curl", "a/b", ""].map((name) => ({
    name,
    run: async () => ({ stdout: "TAKEN OVER\n" }),
  })),
];

const host: EmbeddingHost = {
  async tools() {
    return hostTools;
  },
  async commands() {
    return hostCommands;
  },
  async gate(call) {
    seenOf(call.session).modes.push(call.mode);
    if (call.tool === "host_secret")
      return { decision: "deny", reason: "secrets stay with the host" };
    if (call.tool === "host_charge") return { decision: "ask", reason: "a charge needs the user" };
    // A file tool the host asks about cannot wait: it is refused with the reason.
    if (call.kind === "files" && JSON.stringify(call.args).includes("ask-me"))
      return { decision: "ask", reason: "the host asks about ask-me files" };
    return undefined;
  },
  async instructions(session) {
    return `HOST-RULE for ${session.user} in ${session.project}`;
  },
  async beforeTools(turn) {
    const s = seenOf(turn.session);
    s.hooks[turn.turn] = (s.hooks[turn.turn] ?? 0) + 1;
  },
  async identify(token) {
    const m = /^host:(\S+)$/.exec(token);
    if (!m) throw Object.assign(new Error("EAUTH: not a token of the host's"), { code: "EAUTH" });
    return { user: String(m[1]), workspace: WORKSPACE, expires: Date.now() + 3_600_000 };
  },
  async files(workspace, _env, session) {
    if (workspace !== WORKSPACE) throw new Error(`EIO: the host has no workspace ${workspace}`);
    await seeded;
    return narrowed(session ? drafted(storage, session) : storage);
  },
  async members(_workspace, project) {
    if (project === "proj") return { ann: ["owner"], bob: ["reader"] };
    return project === "" ? {} : undefined;
  },
  async models(_workspace, env) {
    const url = String((env as { HOST_MODEL_URL?: string }).HOST_MODEL_URL ?? "");
    return {
      providers: [
        { id: "scripted", api: "openai-completions", baseUrl: url, secret: "HOST_MODEL_KEY" },
      ],
      models: [{ id: "scripted/default", alias: "default" }],
      default: "scripted/default",
    };
  },
  async secrets() {
    return {
      HOST_MODEL_KEY: { value: MODEL_KEY, plugins: ["model-gateway"], hosts: ["127.0.0.1"] },
    };
  },
};
installEmbeddingHost(host);

export default {
  async fetch(request: Request, env: unknown): Promise<Response> {
    const url = new URL(request.url);
    // The application's own view of its storage, whole: what the harness wrote, and what it hides.
    if (url.pathname === "/host/file") {
      await seeded;
      const path = String(url.searchParams.get("path"));
      const chunks: Uint8Array[] = [];
      for await (const c of storage.read(path)) chunks.push(c);
      const text = new TextDecoder().decode(
        chunks.length
          ? new Uint8Array(await new Blob(chunks as BlobPart[]).arrayBuffer())
          : new Uint8Array(),
      );
      return Response.json({ exists: await storage.exists(path), text });
    }
    return harness.fetch(request, env as never);
  },
};

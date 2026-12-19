// The embedding application of wrangler.jsonc: its own routes (`/host/...`), the harness under
// `/ai`, and the embedding host it installs before any request (statewalker/statewalker-root#936).
// Its own storage is a memory file system whose `<project>/hidden/` folders the host's rules keep
// from the harness; its tokens are `host:<user>`; ann owns the project `proj`, bob is a reader.
import {
  type EmbeddingHost,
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

const host: EmbeddingHost = {
  async identify(token) {
    const m = /^host:([a-z][a-z0-9-]*)$/.exec(token);
    if (!m) throw Object.assign(new Error("EAUTH: not a token of the host's"), { code: "EAUTH" });
    return { user: String(m[1]), workspace: WORKSPACE, expires: Date.now() + 3_600_000 };
  },
  async files(workspace) {
    if (workspace !== WORKSPACE) throw new Error(`EIO: the host has no workspace ${workspace}`);
    await seeded;
    return narrowed(storage);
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

// Layers prepared on demand (statewalker/statewalker-root#428, decided in #400 and its amendment;
// stored as the ADR app-images-as-git-layers, section 5, says).
//
// A layer is the read-only files of one preparation step, such as `npm ci` from a lockfile. It is
//
//   - named by the hash of its inputs: the canonical inputs record (the command, the blob ids of
//     its declared input files, the base image commit, the engine and its version) hashed with
//     SHA-256, `sha256-<hex>`;
//   - prepared on first use: the step runs on the deployment's preparation engine (Lifo, a trusted
//     run) over a copy-on-write view of its declared inputs alone, with no network but the `fetch`
//     it is handed, which is the egress gateway under the deployment's allowlist
//     (`layerEgressFetch`);
//   - cached per workspace, as a git commit in the workspace's repository: a root commit whose tree
//     is what the step changed (deletions as OCI whiteouts), whose message is the subject, the
//     inputs record and the `Layer-Inputs`/`Layer-Engine`/`Layer-Base` trailers, named by
//     `refs/layers/sha256-<hex>` (written by @statewalker/vcs-images). The same inputs find the ref
//     and reuse the commit, and never run again;
//   - mounted read-only: a pinned view of the commit's tree, which refuses every change with
//     `EROFS`, and a mount entry marked `readOnly` for containers and light containers.
//
// Web APIs only: it runs wherever the workspace's FilesApi and the engine do.
import { codedError } from "@statewalker/ai-access";
import { createTreeFilesApi, type PersonIdent } from "@statewalker/vcs-core";
import {
  hashInputsRecord,
  type ImageHistory,
  LayerError,
  layerRefName,
  readLayer,
  writeLayer,
} from "@statewalker/vcs-images";
import type { FilesApi } from "@statewalker/webrun-files";
import { cow } from "@statewalker/webrun-files-composite";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import {
  type EgressConfig,
  type EgressTransport,
  egressFetch,
  hostPatternCovers,
} from "./egress.js";

export type { ImageHistory } from "@statewalker/vcs-images";

// ---- the inputs record -------------------------------------------------------------------------

/** What names a layer: its step, its declared input files, and where it runs. */
export interface LayerInputs {
  /** The step's command, as argv, run at the root of its files. */
  command: string[];
  /** The declared input files, as paths in `files` (`package.json`, `/package-lock.json`). */
  inputs: string[];
  /** Where the input files are read: the workspace's files, as the session sees them. */
  files: FilesApi;
  /** The commit id of the image the step runs on, when the engine starts from one. */
  base?: string;
  /** The engine and its version, `<engine>@<version>` (`lifo@1.4.0`). */
  engine: string;
}

const ENGINE = /^[a-z0-9][a-z0-9._+-]*@[0-9A-Za-z][0-9A-Za-z._+-]*$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** An input's path, relative to the root of `files` and without a leading slash. */
function inputPath(path: string): string {
  const parts = String(path).split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === ".." || p.includes("\0")))
    throw codedError("EINVAL", `an input file is a path inside the workspace, not '${path}'`);
  return parts.join("/");
}

const utf8 = new TextEncoder();

/** Orders paths by their UTF-8 bytes, as git orders names. */
function byBytes(a: string, b: string): number {
  const x = utf8.encode(a);
  const y = utf8.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++)
    if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number);
  return x.length - y.length;
}

async function readAll(files: FilesApi, path: string): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const chunk of files.read(path)) {
    parts.push(chunk);
    n += chunk.length;
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function readInput(files: FilesApi, path: string): Promise<Uint8Array> {
  const stats = await files.stats(`/${path}`);
  if (stats?.kind !== "file") throw codedError("ENOENT", `the input file '${path}' does not exist`);
  return readAll(files, `/${path}`);
}

/**
 * The canonical inputs record of a layer (the ADR's section 5): the exact text whose SHA-256 names
 * it. One line per field, in this order, each a keyword and a value:
 *
 * ```text
 * command ["npm","ci"]
 * input "package-lock.json" <blob id>
 * input "package.json" <blob id>
 * base <image commit id>
 * engine lifo@1.4.0
 * ```
 *
 * The command is its argv as JSON, each input its path (relative, as JSON) and the git blob id of
 * its content in the repository's object format, the inputs ordered by their paths' UTF-8 bytes.
 * `base` is left out when the engine starts from no image. JSON keeps every value on one line, so
 * the record is one paragraph of the layer's commit message. Each input's blob is stored in
 * `history`, so the record's ids name objects the repository holds.
 */
export async function layerInputsRecord(
  history: Pick<ImageHistory, "blobs">,
  layer: LayerInputs,
): Promise<string> {
  return (await readLayerInputs(history, layer)).record;
}

/**
 * The inputs record, and the bytes of each input it names, read once: the step is given exactly
 * the content whose blob ids the record holds, whatever the workspace's files become meanwhile.
 */
async function readLayerInputs(
  history: Pick<ImageHistory, "blobs">,
  layer: LayerInputs,
): Promise<{ record: string; contents: Map<string, Uint8Array> }> {
  const { command } = layer;
  if (!Array.isArray(command) || !command.length || command.some((a) => typeof a !== "string"))
    throw codedError("EINVAL", "a layer's command is a non-empty list of strings");
  if (typeof layer.engine !== "string" || !ENGINE.test(layer.engine))
    throw codedError("EINVAL", `a layer's engine is '<engine>@<version>', not '${layer.engine}'`);
  if (layer.base !== undefined && !OBJECT_ID.test(layer.base))
    throw codedError("EINVAL", `a layer's base is an image commit id, not '${layer.base}'`);
  const paths = layer.inputs.map(inputPath);
  const seen = new Set<string>();
  for (const p of paths) {
    if (seen.has(p)) throw codedError("EINVAL", `the input file '${p}' is named twice`);
    seen.add(p);
  }
  paths.sort(byBytes);
  const lines = [`command ${JSON.stringify(command)}`];
  const contents = new Map<string, Uint8Array>();
  for (const path of paths) {
    const bytes = await readInput(layer.files, path);
    contents.set(path, bytes);
    const id = await history.blobs.store([bytes]);
    lines.push(`input ${JSON.stringify(path)} ${id}`);
  }
  if (layer.base !== undefined) lines.push(`base ${layer.base}`);
  lines.push(`engine ${layer.engine}`);
  return { record: lines.join("\n"), contents };
}

/** The hash that names a layer: `sha256-<hex>` of its inputs record. */
export async function hashLayerInputs(
  history: Pick<ImageHistory, "blobs">,
  layer: LayerInputs,
): Promise<string> {
  return hashInputsRecord(await layerInputsRecord(history, layer));
}

// ---- preparation ----------------------------------------------------------------------------------

/** One run of a preparation step, as its engine gets it. */
export interface LayerRun {
  /** The step's command. */
  argv: string[];
  /**
   * The step's files: its declared inputs, under a copy-on-write layer that receives every change
   * the step makes. The workspace's files are never changed.
   */
  files: FilesApi;
  /** The step's only network: the egress gateway under the deployment's allowlist. */
  fetch: typeof fetch;
  signal?: AbortSignal;
}

/** What a step's run answers. */
export interface LayerRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * The deployment's preparation engine (on cellb, a Lifo container: preparation is a trusted run,
 * statewalker/statewalker-root#400 rule 8). It runs one step with the files and the `fetch` it is
 * handed, and reaches nothing else.
 */
export interface LayerEngine {
  /** `<engine>@<version>`, recorded in the inputs record and the `Layer-Engine` trailer. */
  readonly id: string;
  /** The commit id of the image it starts from, when it has one (`Layer-Base`). */
  readonly base?: string;
  run(run: LayerRun): Promise<LayerRunResult>;
}

/** Where a layer is mounted, read-only: a container's mount or a light container's `files`. */
export interface LayerMount {
  path: string;
  files: FilesApi;
  readOnly: true;
}

/** A prepared layer: its commit in the workspace's repository and its read-only files. */
export interface PreparedLayer {
  /** The layer commit's id. */
  commit: string;
  /** Its tree: the layer's files. */
  tree: string;
  /** `sha256-<hex>` of the inputs record. */
  inputs: string;
  /** `refs/layers/<inputs>`. */
  ref: string;
  /** The inputs record. */
  inputsRecord: string;
  /** True when the workspace already held the layer and nothing ran. */
  cached: boolean;
  /** The layer's files, pinned to its tree: every change is refused with `EROFS`. */
  files: FilesApi;
  /** A read-only mount of the layer's files at `path`. */
  mount(path: string): LayerMount;
}

export interface PrepareLayerOptions {
  /** The workspace's repository: its `refs/layers/*` are the workspace's layer cache. */
  history: ImageHistory;
  engine: LayerEngine;
  /** The step's network: `layerEgressFetch` under the deployment's allowlist. */
  fetch: typeof fetch;
  command: string[];
  inputs: string[];
  /** The workspace's files the inputs are read from. */
  files: FilesApi;
  /** Who the layer commit is written by (author and committer). */
  author: PersonIdent;
  /** The commit's subject line; the command by default. */
  subject?: string;
  signal?: AbortSignal;
}

/** Steps preparing now, per repository and inputs hash: concurrent first uses share one run. */
const preparing = new WeakMap<object, Map<string, Promise<PreparedLayer>>>();

/** The last lines of a step's output, for its error. */
function tail(text: string, lines = 20): string {
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}

async function opened(
  history: ImageHistory,
  layer: { commit: string; tree: string; inputs: string; ref: string; inputsRecord: string },
  cached: boolean,
): Promise<PreparedLayer> {
  const files = (await createTreeFilesApi(history, { tree: layer.tree })) as unknown as FilesApi;
  return {
    ...layer,
    cached,
    files,
    mount: (path) => ({ path, files, readOnly: true }),
  };
}

/**
 * The layer of one preparation step, prepared on first use and taken from the workspace's
 * repository after that (see the module comment). A step that fails (a non-zero exit, or an error
 * such as a request the gateway refuses) writes nothing, so the next use prepares again. A ref
 * whose commit is not the layer of these inputs is refused (`EIO`), never served.
 */
export async function prepareLayer(options: PrepareLayerOptions): Promise<PreparedLayer> {
  const { history, engine } = options;
  const { record: inputsRecord, contents } = await readLayerInputs(history, {
    command: options.command,
    inputs: options.inputs,
    files: options.files,
    engine: engine.id,
    ...(engine.base !== undefined ? { base: engine.base } : {}),
  });
  const inputs = hashInputsRecord(inputsRecord);
  let running = preparing.get(history);
  if (!running) {
    running = new Map();
    preparing.set(history, running);
  }
  const pending = running.get(inputs);
  if (pending) return pending;
  const work = (async () => {
    const ref = layerRefName(inputs);
    const found = await history.refs.resolve(ref);
    if (found?.objectId) {
      let layer: Awaited<ReturnType<typeof readLayer>>;
      try {
        layer = await readLayer(history, found.objectId);
      } catch (e) {
        throw codedError("EIO", `${ref} names no layer: ${(e as Error).message}`);
      }
      if (layer.inputs !== inputs || layer.inputsRecord !== inputsRecord)
        throw codedError("EIO", `${ref} names the layer of other inputs (${layer.inputs})`);
      return opened(history, { ...layer, inputsRecord }, true);
    }
    // The step sees its declared inputs alone; what it changes lands in `changes`.
    const given = new MemFilesApi();
    for (const [path, bytes] of contents) await given.write(`/${path}`, [bytes]);
    const changes = new MemFilesApi();
    const result = await engine.run({
      argv: [...options.command],
      files: cow(given, changes),
      fetch: options.fetch,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (result.exitCode !== 0)
      throw codedError(
        "EIO",
        `the layer's step ${JSON.stringify(options.command)} failed with exit code ${result.exitCode}: ${tail(result.stderr || result.stdout)}`,
      );
    let written: Awaited<ReturnType<typeof writeLayer>>;
    try {
      written = await writeLayer(history, {
        files: changes,
        subject: options.subject ?? options.command.join(" "),
        inputsRecord,
        engine: engine.id,
        ...(engine.base !== undefined ? { base: engine.base } : {}),
        author: options.author,
      });
    } catch (e) {
      if (e instanceof LayerError) throw codedError("EINVAL", `the layer is refused: ${e.message}`);
      throw e;
    }
    return opened(history, { ...written, inputsRecord }, false);
  })();
  running.set(inputs, work);
  try {
    return await work;
  } finally {
    running.delete(inputs);
  }
}

// ---- the step's network ---------------------------------------------------------------------------

/** HTTP statuses whose response has no body. */
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

export interface LayerEgressOptions {
  /** The deployment's egress configuration: its allowlist (`EGRESS_ALLOW`), caps and timeout. */
  config: EgressConfig;
  transport: EgressTransport;
  /** The outbound meter, before each hop (see `EgressOptions.beforeHop`); throws to refuse. */
  beforeHop?: (sent: number, url: URL) => Promise<void>;
}

/**
 * A preparation step's `fetch`: every request goes through the egress gateway (https only, the
 * address rule after its own DNS, each redirect re-checked, the caps) and, at every hop, only to a
 * host and path the deployment's allowlist covers. Preparation is the deployment's own trusted
 * run, not an agent's: no user role, agent declaration or mode widens or narrows it, and no
 * secret is put in. A refused request rejects with the gateway's coded error (`EACCES`, `E2BIG`).
 */
export function layerEgressFetch(options: LayerEgressOptions): typeof fetch {
  const { config } = options;
  const layerFetch = async (
    input: Request | string | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const request = new Request(input, init);
    const method = request.method.toUpperCase();
    const body =
      method === "GET" || method === "HEAD"
        ? undefined
        : new Uint8Array(await request.arrayBuffer());
    const headers: Record<string, string> = {};
    request.headers.forEach((v, k) => {
      headers[k] = v;
    });
    const answer = await egressFetch(
      {
        url: request.url,
        method,
        headers,
        ...(body?.length ? { body } : {}),
        ...(request.redirect === "manual" ? { redirect: "manual" as const } : {}),
      },
      {
        config,
        transport: options.transport,
        admitHop: async (url) => {
          const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
          if (!config.allow.some((p) => hostPatternCovers(p, host, url.pathname)))
            throw codedError(
              "EACCES",
              `${host}${url.pathname} is not on the deployment's allowlist (EGRESS_ALLOW)`,
            );
        },
        ...(options.beforeHop ? { beforeHop: options.beforeHop } : {}),
        signal: request.signal,
      },
    );
    return new Response(
      NULL_BODY.has(answer.status) ? null : (answer.body as Uint8Array<ArrayBuffer>),
      {
        status: answer.status,
        headers: answer.headers,
      },
    );
  };
  return layerFetch as typeof fetch;
}

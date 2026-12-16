// Layers prepared on demand (statewalker/statewalker-root#428, ADR app-images-as-git-layers §5): a
// layer is the read-only files of one preparation step, named by the hash of its inputs record,
// prepared on first use with network only through the egress gateway, kept as a git commit in the
// workspace's repository (`refs/layers/sha256-<hex>`), and mounted read-only.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import asyncify from "@jitl/quickjs-wasmfile-release-asyncify";
import { createGitFilesBackend } from "@statewalker/vcs-store-files";
import { type FilesApi, readText, writeText } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { NodeFilesApi } from "@statewalker/webrun-files-node";
import { runQuickJs } from "@statewalker/webrun-light-container";
import { afterEach, describe, expect, it } from "vitest";
import { type EgressTransport, parseEgress } from "../src/egress.js";
import {
  hashLayerInputs,
  type LayerEngine,
  type LayerRun,
  layerEgressFetch,
  layerInputsRecord,
  type PreparedLayer,
  prepareLayer,
} from "../src/layers.js";

const BUILDER = {
  name: "statewalker layers",
  email: "layers@statewalker.invalid",
  timestamp: 1765900000,
  tzOffset: "+0000",
};

async function memoryRepository() {
  const { history } = await createGitFilesBackend({ files: new MemFilesApi(), create: true });
  await history.initialize();
  return history;
}

async function project(files: Record<string, string>): Promise<FilesApi> {
  const api = new MemFilesApi();
  for (const [path, text] of Object.entries(files)) await writeText(api, path, text);
  return api;
}

const LOCK = '{"name":"app","lockfileVersion":3,"packages":{"node_modules/left-pad":{}}}';

/** An engine standing in for Lifo: `npm ci` fetches the lockfile's one package and unpacks it. */
function fakeNpm(): LayerEngine & { runs: LayerRun[] } {
  const runs: LayerRun[] = [];
  return {
    id: "lifo@1.4.0",
    runs,
    async run(run) {
      runs.push(run);
      const lock = await readText(run.files, "/package-lock.json");
      if (!lock) return { exitCode: 1, stdout: "", stderr: "npm ERR! no lockfile" };
      const res = await run.fetch("https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz");
      await writeText(run.files, "/node_modules/left-pad/index.js", await res.text());
      return { exitCode: 0, stdout: "added 1 package", stderr: "" };
    },
  };
}

/** A transport that answers every request with its own URL, as a fake registry would. */
function fakeTransport(seen: string[] = []): EgressTransport {
  return {
    pinned: true,
    async fetch(url, _init, admit) {
      admit("93.184.216.34");
      seen.push(url.href);
      return new Response(`module.exports = "${url.pathname}";`);
    },
  };
}

function registryFetch(seen: string[] = []) {
  const { config } = parseEgress({
    EGRESS_ALLOW: "registry.npmjs.org",
    EGRESS_TEST_HOSTS: JSON.stringify({ "registry.npmjs.org": ["93.184.216.34"] }),
  });
  return layerEgressFetch({ config, transport: fakeTransport(seen) });
}

describe("the inputs record", () => {
  it("records the command, the input blob ids, the base image and the engine, in that order", async () => {
    const history = await memoryRepository();
    const files = await project({ "/package.json": "{}", "/package-lock.json": LOCK });
    const record = await layerInputsRecord(history, {
      command: ["npm", "ci"],
      inputs: ["package.json", "/package-lock.json"],
      files,
      base: "1".repeat(40),
      engine: "lifo@1.4.0",
    });
    const blob = (text: string) => history.blobs.store([new TextEncoder().encode(text)]);
    expect(record).toBe(
      [
        'command ["npm","ci"]',
        `input "package-lock.json" ${await blob(LOCK)}`,
        `input "package.json" ${await blob("{}")}`,
        `base ${"1".repeat(40)}`,
        "engine lifo@1.4.0",
      ].join("\n"),
    );
  });

  it("gives the same hash for the same inputs, and another when any input changes", async () => {
    const history = await memoryRepository();
    const a = await project({ "/package.json": "{}", "/package-lock.json": LOCK });
    const b = await project({ "/package-lock.json": LOCK, "/package.json": "{}" });
    const changed = await project({ "/package.json": "{}", "/package-lock.json": `${LOCK} ` });
    const spec = { command: ["npm", "ci"], inputs: ["package.json", "package-lock.json"] };
    const hash = (files: FilesApi, more = {}) =>
      hashLayerInputs(history, { ...spec, files, engine: "lifo@1.4.0", ...more });
    const first = await hash(a);
    expect(first).toMatch(/^sha256-[0-9a-f]{64}$/);
    expect(await hash(b)).toBe(first);
    expect(await hash(changed)).not.toBe(first);
    expect(await hash(a, { engine: "lifo@1.5.0" })).not.toBe(first);
    expect(await hash(a, { command: ["npm", "install"] })).not.toBe(first);
    expect(await hash(a, { base: "2".repeat(40) })).not.toBe(first);
  });

  it("refuses an input that is missing, outside the files, or named twice", async () => {
    const history = await memoryRepository();
    const files = await project({ "/package.json": "{}" });
    const record = (inputs: string[]) =>
      layerInputsRecord(history, { command: ["npm", "ci"], inputs, files, engine: "x@1" });
    await expect(record(["package-lock.json"])).rejects.toThrow(/ENOENT/);
    await expect(record(["../etc/passwd"])).rejects.toThrow(/EINVAL/);
    await expect(record(["package.json", "/package.json"])).rejects.toThrow(/EINVAL/);
    await expect(
      layerInputsRecord(history, { command: [], inputs: [], files, engine: "x@1" }),
    ).rejects.toThrow(/EINVAL/);
  });
});

describe("prepareLayer", () => {
  it("prepares a layer on first use, and the same inputs reuse it without running again", async () => {
    const history = await memoryRepository();
    const engine = fakeNpm();
    const files = await project({ "/package.json": "{}", "/package-lock.json": LOCK });
    const options = {
      history,
      engine,
      fetch: registryFetch(),
      command: ["npm", "ci"],
      inputs: ["package.json", "package-lock.json"],
      files,
      author: BUILDER,
    };
    const first = await prepareLayer(options);
    expect(first.cached).toBe(false);
    expect(engine.runs).toHaveLength(1);
    expect(first.ref).toBe(`refs/layers/${first.inputs}`);
    expect((await history.refs.resolve(first.ref))?.objectId).toBe(first.commit);
    expect(await readText(first.files, "/node_modules/left-pad/index.js")).toContain("left-pad");

    const again = await prepareLayer({
      ...options,
      files: await project({ "/package-lock.json": LOCK, "/package.json": "{}" }),
    });
    expect(again.cached).toBe(true);
    expect(engine.runs).toHaveLength(1);
    expect(again.commit).toBe(first.commit);
    expect(again.inputs).toBe(first.inputs);
  });

  it("runs once for concurrent first uses of the same inputs", async () => {
    const history = await memoryRepository();
    const engine = fakeNpm();
    const files = await project({ "/package.json": "{}", "/package-lock.json": LOCK });
    const options = {
      history,
      engine,
      fetch: registryFetch(),
      command: ["npm", "ci"],
      inputs: ["package-lock.json"],
      files,
      author: BUILDER,
    };
    const [a, b] = await Promise.all([prepareLayer(options), prepareLayer(options)]);
    expect(engine.runs).toHaveLength(1);
    expect(a.commit).toBe(b.commit);
  });

  it("caches per workspace: another workspace's repository prepares its own", async () => {
    const one = await memoryRepository();
    const two = await memoryRepository();
    const engine = fakeNpm();
    const files = await project({ "/package-lock.json": LOCK });
    const options = {
      engine,
      fetch: registryFetch(),
      command: ["npm", "ci"],
      inputs: ["package-lock.json"],
      files,
      author: BUILDER,
    };
    const a = await prepareLayer({ ...options, history: one });
    const b = await prepareLayer({ ...options, history: two });
    expect(engine.runs).toHaveLength(2);
    expect(b.cached).toBe(false);
    expect(b.inputs).toBe(a.inputs);
    expect(await two.refs.resolve(a.ref)).toBeTruthy();
  });

  it("keeps only what the step changed, and never changes the workspace's files", async () => {
    const history = await memoryRepository();
    const files = await project({ "/package-lock.json": LOCK, "/src/app.js": "app" });
    const layer = await prepareLayer({
      history,
      engine: {
        id: "lifo@1.4.0",
        async run(run) {
          await writeText(run.files, "/node_modules/x.js", "x");
          await run.files.remove("/src/app.js");
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      fetch: registryFetch(),
      command: ["build"],
      inputs: ["package-lock.json", "src/app.js"],
      files,
      author: BUILDER,
    });
    const paths: string[] = [];
    for await (const e of layer.files.list("/", { recursive: true }))
      if (e.kind === "file") paths.push(e.path);
    // the removal is an OCI whiteout in the layer's tree; the composed view would hide app.js
    expect(paths.sort()).toEqual(["/node_modules/x.js", "/src/.wh.app.js"]);
    expect(await readText(files, "/src/app.js")).toBe("app");
    expect(await files.exists("/node_modules")).toBe(false);
  });

  it("runs the step on the very bytes its hash names, even when the file changes meanwhile", async () => {
    const history = await memoryRepository();
    const files = await project({ "/package-lock.json": LOCK });
    // every read after the first sees other content, as if the workspace were rewritten
    let reads = 0;
    const changing = new Proxy(files, {
      get(target, key, receiver) {
        if (key === "read")
          return (path: string, o?: unknown) =>
            ++reads === 1
              ? target.read(path, o as never)
              : (async function* () {
                  yield new TextEncoder().encode("rewritten");
                })();
        const v = Reflect.get(target, key, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    let given = "";
    const layer = await prepareLayer({
      history,
      engine: {
        id: "lifo@1.4.0",
        async run(run) {
          given = (await readText(run.files, "/package-lock.json")) ?? "";
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      fetch: registryFetch(),
      command: ["npm", "ci"],
      inputs: ["package-lock.json"],
      files: changing,
      author: BUILDER,
    });
    expect(given).toBe(LOCK);
    const blob = await history.blobs.store([new TextEncoder().encode(LOCK)]);
    expect(layer.inputsRecord).toContain(`input "package-lock.json" ${blob}`);
  });

  it("gives the step only the inputs it declared", async () => {
    const history = await memoryRepository();
    const files = await project({ "/package-lock.json": LOCK, "/secret.env": "TOKEN=1" });
    let seen: string[] = [];
    await prepareLayer({
      history,
      engine: {
        id: "lifo@1.4.0",
        async run(run) {
          seen = [];
          for await (const e of run.files.list("/", { recursive: true })) seen.push(e.path);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      fetch: registryFetch(),
      command: ["ls"],
      inputs: ["package-lock.json"],
      files,
      author: BUILDER,
    });
    expect(seen).toEqual(["/package-lock.json"]);
  });

  it("writes no layer when the step fails, so the next use prepares again", async () => {
    const history = await memoryRepository();
    let fail = true;
    const engine: LayerEngine = {
      id: "lifo@1.4.0",
      async run(run) {
        await writeText(run.files, "/out.txt", "partial");
        return fail
          ? { exitCode: 1, stdout: "", stderr: "npm ERR! network" }
          : { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const options = {
      history,
      engine,
      fetch: registryFetch(),
      command: ["npm", "ci"],
      inputs: ["package-lock.json"],
      files: await project({ "/package-lock.json": LOCK }),
      author: BUILDER,
    };
    await expect(prepareLayer(options)).rejects.toThrow(/exit code 1.*npm ERR! network/s);
    expect(await history.refs.resolve(`refs/layers/${await hashOf(options)}`)).toBeFalsy();
    fail = false;
    expect((await prepareLayer(options)).cached).toBe(false);
  });

  it("refuses a layer commit whose record does not hash to its ref", async () => {
    const history = await memoryRepository();
    const options = {
      history,
      engine: fakeNpm(),
      fetch: registryFetch(),
      command: ["npm", "ci"],
      inputs: ["package-lock.json"],
      files: await project({ "/package-lock.json": LOCK }),
      author: BUILDER,
    };
    const layer = await prepareLayer(options);
    // another layer's commit put under this layer's ref: the cache must not serve it
    const other = await prepareLayer({ ...options, command: ["npm", "install"] });
    await history.refs.set(layer.ref, other.commit);
    await expect(prepareLayer(options)).rejects.toThrow(/EIO/);
  });
});

async function hashOf(o: {
  history: Awaited<ReturnType<typeof memoryRepository>>;
  engine: LayerEngine;
  command: string[];
  inputs: string[];
  files: FilesApi;
}) {
  return hashLayerInputs(o.history, { ...o, engine: o.engine.id });
}

describe("preparation's network", () => {
  it("goes through the egress gateway with the deployment's allowlist", async () => {
    const seen: string[] = [];
    const fetch = registryFetch(seen);
    const ok = await fetch("https://registry.npmjs.org/left-pad");
    expect(ok.status).toBe(200);
    expect(seen).toEqual(["https://registry.npmjs.org/left-pad"]);
    // not on the deployment's allowlist
    await expect(fetch("https://evil.example.com/x")).rejects.toThrow(/EACCES.*allowlist/);
    // https only
    await expect(fetch("http://registry.npmjs.org/left-pad")).rejects.toThrow(/EACCES/);
    expect(seen).toHaveLength(1);
  });

  it("refuses an allowed name that resolves to an internal address", async () => {
    const { config } = parseEgress({
      EGRESS_ALLOW: "registry.npmjs.org",
      EGRESS_TEST_HOSTS: JSON.stringify({ "registry.npmjs.org": ["169.254.169.254"] }),
    });
    const fetch = layerEgressFetch({ config, transport: fakeTransport() });
    await expect(fetch("https://registry.npmjs.org/x")).rejects.toThrow(/EACCES.*internal/);
  });

  it("has no network at all when the deployment allows no host", async () => {
    const { config } = parseEgress({});
    const fetch = layerEgressFetch({ config, transport: fakeTransport() });
    await expect(fetch("https://registry.npmjs.org/x")).rejects.toThrow(/EACCES/);
  });

  it("hands the step the gateway's fetch, and every request of the step goes through it", async () => {
    const history = await memoryRepository();
    const seen: string[] = [];
    const engine = fakeNpm();
    await prepareLayer({
      history,
      engine,
      fetch: registryFetch(seen),
      command: ["npm", "ci"],
      inputs: ["package-lock.json"],
      files: await project({ "/package-lock.json": LOCK }),
      author: BUILDER,
    });
    expect(seen).toEqual(["https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz"]);
  });

  it("fails the step whose request the gateway refuses, and writes no layer", async () => {
    const history = await memoryRepository();
    const { config } = parseEgress({});
    const options = {
      history,
      engine: fakeNpm(),
      fetch: layerEgressFetch({ config, transport: fakeTransport() }),
      command: ["npm", "ci"],
      inputs: ["package-lock.json"],
      files: await project({ "/package-lock.json": LOCK }),
      author: BUILDER,
    };
    await expect(prepareLayer(options)).rejects.toThrow(/EACCES/);
    expect(await history.refs.resolve(`refs/layers/${await hashOf(options)}`)).toBeFalsy();
  });
});

describe("the mounted layer", () => {
  async function prepared(): Promise<PreparedLayer> {
    return prepareLayer({
      history: await memoryRepository(),
      engine: fakeNpm(),
      fetch: registryFetch(),
      command: ["npm", "ci"],
      inputs: ["package-lock.json"],
      files: await project({ "/package-lock.json": LOCK }),
      author: BUILDER,
    });
  }

  it("is read-only: every change is refused with EROFS", async () => {
    const layer = await prepared();
    const mount = layer.mount("/workspace");
    expect(mount).toMatchObject({ path: "/workspace", readOnly: true });
    const write = async (fn: () => Promise<unknown>) => {
      const e = await fn().then(
        () => undefined,
        (err) => err,
      );
      expect(e?.code ?? String(e)).toMatch(/EROFS/);
    };
    await write(() => mount.files.write("/node_modules/new.js", [new Uint8Array([1])]));
    await write(() => mount.files.remove("/node_modules/left-pad/index.js"));
    await write(() => mount.files.mkdir("/x"));
    await write(() => mount.files.move("/node_modules", "/moved"));
    expect(await readText(mount.files, "/node_modules/left-pad/index.js")).toContain("left-pad");
  });

  it("refuses writes in a light container, which still reads it", async () => {
    const layer = await prepared();
    const work = new MemFilesApi();
    const run = await runQuickJs({
      engine: asyncify,
      args: [
        "node",
        "-e",
        `const fs = require("fs");
         console.log(fs.readFileSync("/layer/node_modules/left-pad/index.js", "utf8"));
         try { fs.writeFileSync("/layer/node_modules/evil.js", "x"); console.log("wrote"); }
         catch (e) { console.log("refused " + e.code); }
         try { fs.unlinkSync("/layer/node_modules/left-pad/index.js"); console.log("removed"); }
         catch (e) { console.log("refused " + e.code); }`,
      ],
      mounts: [{ path: "/", files: work }, layer.mount("/layer")],
      cwd: "/",
      timeoutMs: 10_000,
    });
    expect(run.stderr).toBe("");
    expect(run.stdout).toContain("left-pad");
    expect(run.stdout).toContain("refused EROFS\nrefused EROFS");
    expect(run.stdout).not.toMatch(/wrote|removed/);
    expect(await readText(layer.files, "/node_modules/left-pad/index.js")).toContain("left-pad");
  });
});

describe("real git compatibility", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("keeps layers in a repository native git checks, with the ADR's message and trailers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "layers-"));
    dirs.push(dir);
    const { history } = await createGitFilesBackend({
      files: new NodeFilesApi({ rootDir: dir }),
      gitDir: "/",
      create: true,
    });
    await history.initialize();
    const layer = await prepareLayer({
      history,
      engine: { ...fakeNpm(), base: "3".repeat(40) },
      fetch: registryFetch(),
      command: ["npm", "ci"],
      inputs: ["package-lock.json"],
      files: await project({ "/package-lock.json": LOCK }),
      author: BUILDER,
    });
    const git = (...args: string[]) =>
      execFileSync("git", ["--git-dir", dir, ...args], { encoding: "utf8" });
    git("fsck", "--strict", "--no-dangling");
    expect(git("rev-parse", layer.ref).trim()).toBe(layer.commit);
    expect(git("rev-list", "--parents", "-n", "1", layer.commit).trim()).toBe(layer.commit);
    expect(git("ls-tree", "-r", "--name-only", layer.commit).trim()).toBe(
      "node_modules/left-pad/index.js",
    );
    const message = git("log", "-1", "--format=%B", layer.commit);
    const record = message.split("\n\n")[1];
    const hex = execFileSync("sha256sum", { input: record, encoding: "utf8" }).split(" ")[0];
    expect(layer.inputs).toBe(`sha256-${hex}`);
    const trailers = execFileSync("git", ["interpret-trailers", "--parse"], {
      input: message,
      encoding: "utf8",
    });
    expect(trailers).toBe(
      `Layer-Inputs: ${layer.inputs}\nLayer-Engine: lifo@1.4.0\nLayer-Base: ${"3".repeat(40)}\n`,
    );
    // the record names the input's blob as native git hashes it
    const blob = execFileSync("git", ["hash-object", "--stdin"], { input: LOCK, encoding: "utf8" });
    expect(record).toContain(`input "package-lock.json" ${blob.trim()}`);
  });
});

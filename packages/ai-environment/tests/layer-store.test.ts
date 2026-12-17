// The deployment's store and the workspaces that borrow from it (ADR app-images-as-git-layers,
// sections 4 and 6; statewalker/statewalker-root#818): one bare git repository per deployment
// holds the published `refs/layers/*` and `refs/images/*`; each workspace's own repository borrows
// its objects through `objects/info/alternates`; only a deployment admin publishes; a session
// mounts an image by commit id; and the deployment's gc keeps what the workspaces borrow. Native
// git is the oracle throughout.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeploymentAdmin, WorkspaceAuthority } from "@statewalker/ai-access";
import {
  encodeImageManifest,
  type ImageManifest,
  readLayer,
  writeImage,
  writeLayer,
} from "@statewalker/vcs-images";
import { gc } from "@statewalker/vcs-store-files";
import { readText, writeText } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { NodeFilesApi } from "@statewalker/webrun-files-node";
import { afterEach, describe, expect, it } from "vitest";
import {
  BORROWED_REF_PREFIX,
  gcDeployment,
  mountImage,
  openDeploymentStore,
  openWorkspaceRepository,
  publishImage,
  publishLayer,
  refreshAlternates,
} from "../src/layer-store.js";
import { type LayerEngine, prepareLayer } from "../src/layers.js";

const BUILDER = {
  name: "statewalker layers",
  email: "layers@statewalker.invalid",
  timestamp: 1765900000,
  tzOffset: "+0000",
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "layer-store-"));
  dirs.push(dir);
  return dir;
}

/** Native git on one repository of the deployment's storage. */
function gitOf(root: string, gitDir: string) {
  return (...args: string[]) =>
    execFileSync("git", ["--git-dir", join(root, gitDir), ...args], {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
}

async function files(entries: Record<string, string>) {
  const api = new MemFilesApi();
  for (const [path, text] of Object.entries(entries)) await writeText(api, path, text);
  return api;
}

/** An engine standing in for Lifo: it writes the files it is told to. */
function writer(out: Record<string, string>): LayerEngine {
  return {
    id: "lifo@1.4.0",
    async run(run) {
      for (const [path, text] of Object.entries(out)) await writeText(run.files, path, text);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
}

const RUNTIME = { "/usr/lib/node/index.js": "module.exports = 'runtime';\n" };

/**
 * A deployment with one published runtime layer and image, and a workspace that borrows from it:
 * the workspace prepares its own layer and stacks it on the published runtime as an image.
 */
async function deploymentWithWorkspace(root = tempDir()) {
  const storage = new NodeFilesApi({ rootDir: root });
  const deployment = await openDeploymentStore({ files: storage, gitDir: "/deployment.git" });
  const runtime = await writeLayer(deployment.history, {
    files: await files(RUNTIME),
    subject: "the runtime",
    inputsRecord: 'command ["install","runtime"]\nengine lifo@1.4.0',
    engine: "lifo@1.4.0",
    author: BUILDER,
  });
  const base = await writeImage(deployment.history, {
    name: "runtime",
    tag: "1.0",
    layers: [runtime.commit],
    config: { entrypoint: ["node"] },
    author: BUILDER,
  });
  const workspace = await openWorkspaceRepository({
    files: storage,
    gitDir: "/workspaces/alpha.git",
    deployment,
  });
  const app = await prepareLayer({
    history: workspace.history,
    engine: writer({ "/app/server.js": "console.log('app');\n" }),
    fetch: (() => Promise.reject(new Error("no network"))) as unknown as typeof fetch,
    command: ["copy", "app"],
    inputs: ["package.json"],
    files: await files({ "/package.json": '{"name":"app"}' }),
    author: BUILDER,
  });
  const image = await writeImage(workspace.history, {
    name: "projects/alpha",
    tag: "1.0",
    layers: [runtime.commit, app.commit],
    config: { entrypoint: ["node", "/app/server.js"], mountPath: "/srv" },
    author: BUILDER,
  });
  return { root, storage, deployment, workspace, runtime, base, app, image };
}

/** Every file under `dir`, with the hash of its bytes: the deployment's store as it is on disk. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[p.slice(dir.length)] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

describe("a workspace's repository", () => {
  it("borrows from the deployment's store through objects/info/alternates, and native git fsck passes", async () => {
    const { root, runtime, image, app } = await deploymentWithWorkspace();
    const ws = gitOf(root, "workspaces/alpha.git");
    // git's own file, naming the deployment's objects relative to the workspace's
    const alternates = readFileSync(
      join(root, "workspaces/alpha.git/objects/info/alternates"),
      "utf8",
    );
    expect(alternates).toBe("../../../deployment.git/objects\n");
    ws("fsck", "--strict", "--no-dangling");
    // the published layer is borrowed, never copied
    const loose = (id: string) =>
      join(root, "workspaces/alpha.git/objects", id.slice(0, 2), id.slice(2));
    expect(existsSync(loose(runtime.commit))).toBe(false);
    expect(existsSync(loose(app.commit))).toBe(true);
    expect(ws("rev-list", "--parents", "-n", "1", image.commit).trim()).toBe(
      `${image.commit} ${runtime.commit} ${app.commit}`,
    );
    expect(ws("show", `${image.commit}^1:usr/lib/node/index.js`)).toBe(
      RUNTIME["/usr/lib/node/index.js"],
    );
  });

  it("reopens as it is, and reads the published layers through the alternates", async () => {
    const { storage, deployment, runtime } = await deploymentWithWorkspace();
    const again = await openWorkspaceRepository({
      files: storage,
      gitDir: "/workspaces/alpha.git",
      deployment,
    });
    expect((await readLayer(again.history, runtime.commit)).commit).toBe(runtime.commit);
  });

  it("detaches from the deployment's store the git way: repack -a -d, then remove the alternates", async () => {
    const { root, image } = await deploymentWithWorkspace();
    const ws = gitOf(root, "workspaces/alpha.git");
    ws("repack", "-a", "-d");
    rmSync(join(root, "workspaces/alpha.git/objects/info/alternates"));
    ws("fsck", "--strict", "--no-dangling");
    expect(ws("rev-parse", "refs/images/projects/alpha/1.0").trim()).toBe(image.commit);
  });
});

describe("publishing to the deployment's store", () => {
  const admin = DeploymentAdmin.fromStored(DeploymentAdmin.generate());

  it("refuses without the admin capability, and leaves the store unchanged", async () => {
    const { root, deployment, workspace, app, image } = await deploymentWithWorkspace();
    const before = snapshot(join(root, "deployment.git"));
    const workspaceUser = WorkspaceAuthority.fromStored(WorkspaceAuthority.generate()).mintUser(
      "ann",
    );
    const otherAdmin = DeploymentAdmin.fromStored(DeploymentAdmin.generate()).mintAdmin("ops");
    for (const capability of [workspaceUser, otherAdmin, "", "garbage"]) {
      await expect(
        publishLayer({ deployment, workspace, authority: admin, capability, layer: app.ref }),
      ).rejects.toMatchObject({ code: "EACCES" });
      await expect(
        publishImage({
          deployment,
          workspace,
          authority: admin,
          capability,
          image: image.commit,
          name: "projects/alpha",
          tag: "1.0",
        }),
      ).rejects.toMatchObject({ code: "EACCES" });
    }
    expect(snapshot(join(root, "deployment.git"))).toEqual(before);
    expect(await deployment.history.refs.resolve(app.ref)).toBeUndefined();
  });

  it("publishes a layer and an image with the admin capability, and native git checks the store", async () => {
    const { root, deployment, workspace, app, image, runtime } = await deploymentWithWorkspace();
    const capability = admin.mintAdmin("ops");
    const layer = await publishLayer({
      deployment,
      workspace,
      authority: admin,
      capability,
      layer: app.ref,
    });
    expect(layer).toMatchObject({ ref: app.ref, commit: app.commit, admin: "ops" });
    const published = await publishImage({
      deployment,
      workspace,
      authority: admin,
      capability,
      image: "refs/images/projects/alpha/1.0",
      name: "projects/alpha",
      tag: "1.0",
    });
    expect(published).toMatchObject({
      ref: "refs/images/projects/alpha/1.0",
      commit: image.commit,
      admin: "ops",
    });
    const dep = gitOf(root, "deployment.git");
    dep("fsck", "--strict", "--no-dangling");
    expect(dep("rev-parse", app.ref).trim()).toBe(app.commit);
    expect(dep("rev-parse", "refs/images/projects/alpha/1.0").trim()).toBe(image.commit);
    expect(dep("show", `${image.commit}^2:app/server.js`)).toBe("console.log('app');\n");
    // the runtime layer was already there: only the workspace's own objects were copied
    expect(dep("rev-parse", `${runtime.commit}^{commit}`).trim()).toBe(runtime.commit);
  });

  it("publishes only layers and images that check, to the ref they name", async () => {
    const { root, deployment, workspace, app, image } = await deploymentWithWorkspace();
    const before = snapshot(join(root, "deployment.git"));
    const capability = admin.mintAdmin("ops");
    // an image is no layer, a layer is no image
    await expect(
      publishLayer({ deployment, workspace, authority: admin, capability, layer: image.commit }),
    ).rejects.toMatchObject({ code: "EINVAL" });
    await expect(
      publishImage({
        deployment,
        workspace,
        authority: admin,
        capability,
        image: app.commit,
        name: "projects/alpha",
        tag: "1.0",
      }),
    ).rejects.toMatchObject({ code: "EINVAL" });
    // a capability narrowed to plugin images publishes no project image
    const { Biscuit } = await import("@statewalker/webrun-biscuit");
    const narrowed = Biscuit.fromBase64(capability)
      .attenuate('check if ref($r), $r.starts_with("refs/images/plugins/");')
      .toBase64();
    await expect(
      publishImage({
        deployment,
        workspace,
        authority: admin,
        capability: narrowed,
        image: image.commit,
        name: "projects/alpha",
        tag: "1.0",
      }),
    ).rejects.toMatchObject({ code: "EACCES" });
    expect(snapshot(join(root, "deployment.git"))).toEqual(before);
  });
});

describe("mounting an image", () => {
  it("mounts by image commit id, at the manifest's mountPath, read-only", async () => {
    const { workspace, image } = await deploymentWithWorkspace();
    const mounted = await mountImage(workspace.history, image.commit);
    expect(mounted.commit).toBe(image.commit);
    expect(mounted.mountPath).toBe("/srv");
    expect(mounted.config.entrypoint).toEqual(["node", "/app/server.js"]);
    expect(await readText(mounted.files, "/app/server.js")).toBe("console.log('app');\n");
    expect(await readText(mounted.files, "/usr/lib/node/index.js")).toBe(
      RUNTIME["/usr/lib/node/index.js"],
    );
    const mount = mounted.mount();
    expect(mount).toMatchObject({ path: "/srv", readOnly: true });
    await expect(mount.files.write("/x", [new Uint8Array([1])])).rejects.toMatchObject({
      code: "EROFS",
    });
  });

  it("resolves a ref name once, before the check, and stays pinned to that commit", async () => {
    const { workspace, image, runtime } = await deploymentWithWorkspace();
    const resolved: string[] = [];
    const refs = workspace.history.refs;
    const counting = {
      ...workspace.history,
      refs: new Proxy(refs, {
        get(target, key, receiver) {
          if (key === "resolve")
            return (name: string) => {
              resolved.push(name);
              return target.resolve(name);
            };
          const value = Reflect.get(target, key, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    };
    const mounted = await mountImage(counting, "refs/images/projects/alpha/1.0");
    expect(resolved).toEqual(["refs/images/projects/alpha/1.0"]);
    expect(mounted.commit).toBe(image.commit);
    // the ref moves to another image: the mount does not
    const other = await writeImage(workspace.history, {
      name: "projects/alpha",
      tag: "1.0",
      layers: [runtime.commit],
      author: BUILDER,
    });
    expect(other.commit).not.toBe(image.commit);
    expect(await readText(mounted.files, "/app/server.js")).toBe("console.log('app');\n");
    expect(resolved).toHaveLength(1);
  });

  it("refuses an unknown ref and an id that names no image", async () => {
    const { workspace, app } = await deploymentWithWorkspace();
    await expect(mountImage(workspace.history, "refs/images/nope/1.0")).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(mountImage(workspace.history, app.commit)).rejects.toMatchObject({
      code: "EIO",
    });
  });

  it("refuses a tampered manifest: a layer's tree that is not its commit's, or layers that are not the parents", async () => {
    const { workspace, image, runtime, app } = await deploymentWithWorkspace();
    const history = workspace.history;
    const good = await history.commits.load(image.commit);
    if (!good) throw new Error("no image commit");
    async function forged(edit: (m: ImageManifest) => void, parents = good?.parents ?? []) {
      const m = structuredClone(image.manifest);
      edit(m);
      const blob = await history.blobs.store([encodeImageManifest(m)]);
      const tree = await history.trees.store([{ mode: 0o100644, name: "image.json", id: blob }]);
      return history.commits.store({ ...(good as NonNullable<typeof good>), tree, parents });
    }
    // the app layer's tree swapped for the runtime's: other files under the same layer commit
    const tree = await forged((m) => {
      (m.layers[1] as { tree: string }).tree = (m.layers[0] as { tree: string }).tree;
    });
    // the layers listed in another order than the commit's parents
    const order = await forged((m) => {
      m.layers.reverse();
    });
    // the parents in another order than the manifest's layers
    const parent = await forged(() => {}, [app.commit, runtime.commit]);
    for (const id of [tree, order, parent])
      await expect(mountImage(history, id)).rejects.toMatchObject({ code: "EIO" });
    // the untampered image still mounts
    expect((await mountImage(history, image.commit)).commit).toBe(image.commit);
  });
});

describe("the deployment's gc", () => {
  it("keeps every object a workspace layer borrows, with the workspaces' refs as roots", async () => {
    const { root, deployment, workspace, runtime, image } = await deploymentWithWorkspace();
    // the admin unpublishes the runtime: nothing in the deployment reaches it any more
    await deployment.history.refs.remove("refs/images/runtime/1.0");
    await deployment.history.refs.remove(runtime.ref);
    const result = await gcDeployment({ deployment, workspaces: [workspace], pruneExpireMs: 0 });
    expect(result.skipped).toBe(false);
    expect(result.borrowed).toContain(runtime.commit);
    const ws = gitOf(root, "workspaces/alpha.git");
    ws("fsck", "--strict", "--no-dangling");
    expect(ws("show", `${image.commit}^1:usr/lib/node/index.js`)).toBe(
      RUNTIME["/usr/lib/node/index.js"],
    );
    // the roots are refs of the deployment's own: native git's gc keeps them too
    const dep = gitOf(root, "deployment.git");
    expect(dep("for-each-ref", "--format=%(refname)", BORROWED_REF_PREFIX).trim()).toContain(
      `${BORROWED_REF_PREFIX}${runtime.commit}`,
    );
    // the workspace's open handle reads the borrowed layer from the repacked store
    const mounted = await mountImage(workspace.history, image.commit);
    expect(await readText(mounted.files, "/usr/lib/node/index.js")).toBe(
      RUNTIME["/usr/lib/node/index.js"],
    );
    dep("gc", "--prune=now", "--quiet");
    ws("fsck", "--strict", "--no-dangling");
    await refreshAlternates(workspace);
    const again = await mountImage(workspace.history, image.commit);
    expect(await readText(again.files, "/usr/lib/node/index.js")).toBe(
      RUNTIME["/usr/lib/node/index.js"],
    );
  });

  it("without the workspaces as roots, the same gc breaks the workspace (the oracle's check)", async () => {
    const { root, deployment, runtime } = await deploymentWithWorkspace();
    await deployment.history.refs.remove("refs/images/runtime/1.0");
    await deployment.history.refs.remove(runtime.ref);
    await gc({ ...deployment, pruneExpireMs: 0 });
    expect(() => gitOf(root, "workspaces/alpha.git")("fsck", "--strict")).toThrow();
  });

  it("changes nothing in a dry run, not even the roots", async () => {
    const { deployment, workspace, runtime } = await deploymentWithWorkspace();
    await gcDeployment({ deployment, workspaces: [workspace], pruneExpireMs: 0 });
    const pin = `${BORROWED_REF_PREFIX}${runtime.commit}`;
    const result = await gcDeployment({ deployment, workspaces: [], dryRun: true });
    expect(result.borrowed).toEqual([]);
    expect((await deployment.history.refs.resolve(pin))?.objectId).toBe(runtime.commit);
  });

  it("drops the roots of a workspace that no longer borrows, and keeps git's grace period by default", async () => {
    const { deployment, workspace, runtime } = await deploymentWithWorkspace();
    await gcDeployment({ deployment, workspaces: [workspace], pruneExpireMs: 0 });
    expect(
      await deployment.history.refs.resolve(`${BORROWED_REF_PREFIX}${runtime.commit}`),
    ).toBeDefined();
    const result = await gcDeployment({ deployment, workspaces: [] });
    expect(result.borrowed).toEqual([]);
    expect(
      await deployment.history.refs.resolve(`${BORROWED_REF_PREFIX}${runtime.commit}`),
    ).toBeUndefined();
    // the runtime is still published, and so still kept
    expect(await deployment.history.refs.resolve(runtime.ref)).toBeDefined();
  });
});

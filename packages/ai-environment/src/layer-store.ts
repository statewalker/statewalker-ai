// The deployment's store and the workspaces that borrow from it (statewalker/statewalker-root#818;
// the ADR app-images-as-git-layers, sections 4 and 6).
//
//   - The deployment keeps one bare git repository (SHA-1, answer 1 of the ADR) on its FilesApi.
//     It holds the published `refs/layers/*` and `refs/images/*`.
//   - Each workspace has its own repository on the same FilesApi, whose `objects/info/alternates`
//     names the deployment's objects directory: git's own way to borrow objects. The workspace
//     reads every published object and writes only its own; its layers stay in its own
//     `refs/layers/*` (the cache of `prepareLayer`).
//   - Only a deployment admin publishes: `publishLayer` and `publishImage` check the admin
//     capability first, before anything is read or written, then copy the workspace's objects the
//     store lacks (each object after everything it links to) and set the ref last.
//   - A session mounts an image by commit id: `mountImage` resolves a ref name once, then checks
//     the image commit against its manifest (its parents are the manifest's layers in order, each
//     layer commit's tree is the manifest's), so the content cannot change under the mount.
//   - The deployment's gc keeps what the workspaces borrow: `gcDeployment` walks every
//     workspace's refs, records each borrowed object as a ref of the deployment's own
//     (`refs/borrowed/<id>`), and runs git's gc. Native `git gc` sees those refs too.
//
// Web APIs only: it runs wherever the deployment's FilesApi does.
import type { DeploymentAdmin } from "@statewalker/ai-access";
import { codedError } from "@statewalker/ai-access";
import {
  composeImage,
  type ImageConfig,
  ImageError,
  type ImageFilesApi,
  type ImageHistory,
  imageRefName,
  LayerError,
  layerRefName,
  readImage,
  readLayer,
} from "@statewalker/vcs-images";
import {
  createGitFilesBackend,
  type GcOptions,
  type GcResult,
  type GitFilesBackendResult,
  gc,
} from "@statewalker/vcs-store-files";
import type { FilesApi } from "@statewalker/webrun-files";
import type { LayerMount } from "./layers.js";

/** A repository of the deployment's storage: its stores, objects, packs and directory. */
export type StoreRepository = GitFilesBackendResult;

/** Where `gcDeployment` records what the workspaces borrow: one ref per borrowed object. */
export const BORROWED_REF_PREFIX = "refs/borrowed/";

const BACKEND_FILES = (files: FilesApi) =>
  files as unknown as Parameters<typeof createGitFilesBackend>[0]["files"];

/** An absolute path in the storage, without a trailing slash. */
function absolute(path: string): string {
  const parts = String(path).split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === ".."))
    throw codedError("EINVAL", `a repository is a directory of the storage, not '${path}'`);
  return `/${parts.join("/")}`;
}

/** `to` relative to `from`, both absolute: what git reads in `objects/info/alternates`. */
function relative(from: string, to: string): string {
  const a = from.split("/").filter(Boolean);
  const b = to.split("/").filter(Boolean);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return [...a.slice(i).map(() => ".."), ...b.slice(i)].join("/") || ".";
}

async function exists(files: FilesApi, path: string): Promise<boolean> {
  return (await files.stats(path)) !== undefined;
}

async function openRepository(files: FilesApi, gitDir: string): Promise<StoreRepository> {
  const create = !(await exists(files, `${gitDir}/HEAD`));
  const backend = await createGitFilesBackend({
    files: BACKEND_FILES(files),
    gitDir,
    create,
  });
  if (create) await backend.history.initialize();
  return backend;
}

export interface OpenDeploymentStoreOptions {
  /** The deployment's storage. */
  files: FilesApi;
  /** The store's git directory in `files` (default `/deployment.git`). */
  gitDir?: string;
}

/** The deployment's store: created (SHA-1) on first use, opened as it is after that. */
export async function openDeploymentStore(
  options: OpenDeploymentStoreOptions,
): Promise<StoreRepository> {
  return openRepository(options.files, absolute(options.gitDir ?? "/deployment.git"));
}

export interface OpenWorkspaceRepositoryOptions {
  /** The deployment's storage: the workspace's repository lives beside the store. */
  files: FilesApi;
  /** The workspace's git directory in `files` (`/workspaces/<workspace>.git`). */
  gitDir: string;
  /** The deployment's store, opened on the same `files`. */
  deployment: Pick<StoreRepository, "gitDir">;
}

/**
 * The workspace's repository. Created on first use with `objects/info/alternates` naming the
 * deployment's objects directory, relative to its own (as native git reads it, so the pair can
 * move together); opened as it is after that. Native git opens it as it is.
 */
export async function openWorkspaceRepository(
  options: OpenWorkspaceRepositoryOptions,
): Promise<StoreRepository> {
  const { files } = options;
  const gitDir = absolute(options.gitDir);
  const store = absolute(options.deployment.gitDir);
  if (gitDir === store || gitDir.startsWith(`${store}/`) || store.startsWith(`${gitDir}/`))
    throw codedError("EINVAL", "a workspace's repository is beside the deployment's store");
  const objects = `${gitDir}/objects`;
  const alternates = `${objects}/info/alternates`;
  if (!(await exists(files, `${gitDir}/HEAD`))) {
    await openRepository(files, gitDir);
    const line = `${relative(objects, `${store}/objects`)}\n`;
    await files.write(alternates, [new TextEncoder().encode(line)]);
  }
  return createGitFilesBackend({ files: BACKEND_FILES(files), gitDir });
}

/**
 * Reads the workspace's alternates again, with the store's current packs. A handle opened before
 * the store was repacked (by `gcDeployment` or a native `git gc`) needs it before it reads a
 * borrowed object; `gcDeployment` does it for the workspaces it is given.
 */
export async function refreshAlternates(
  workspace: Pick<StoreRepository, "objects">,
): Promise<void> {
  await workspace.objects.alternates?.refresh();
}

// ---- walking objects ------------------------------------------------------------------------------

const decoder = new TextDecoder();

async function bytesOf(content: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const chunk of content) {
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

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * What an object links to, as git's reachability walk follows it: a commit's tree and parents, a
 * tag's object, a tree's entries (gitlinks left out, as git leaves them). Undefined when the
 * object is not stored.
 */
async function linksOf(
  objects: StoreRepository["objects"],
  id: string,
): Promise<string[] | undefined> {
  const object = await objects.get(id);
  if (!object) return undefined;
  const bytes = object.bytes ?? (await bytesOf(object.content));
  if (object.bytes) await object.content[Symbol.asyncIterator]().return?.();
  if (object.type === "blob") return [];
  if (object.type === "commit" || object.type === "tag") {
    const text = decoder.decode(bytes);
    const header = text.slice(0, text.indexOf("\n\n") >>> 0);
    const links: string[] = [];
    for (const line of header.split("\n")) {
      const [key, value] = [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)];
      if (object.type === "commit" && (key === "tree" || key === "parent")) links.push(value);
      if (object.type === "tag" && key === "object") links.push(value);
    }
    return links;
  }
  const size = id.length / 2;
  const links: string[] = [];
  let at = 0;
  while (at < bytes.length) {
    const space = bytes.indexOf(0x20, at);
    const nul = bytes.indexOf(0, space);
    const mode = decoder.decode(bytes.subarray(at, space));
    const entry = hex(bytes.subarray(nul + 1, nul + 1 + size));
    if (mode !== "160000") links.push(entry);
    at = nul + 1 + size;
  }
  return links;
}

/**
 * Walks the objects `roots` reach in `source`, stopping at each one `stop` accepts (what the
 * deployment's store already holds, and so everything it reaches). `visit` sees every other
 * object after everything it links to, so a copy made in that order never holds an object
 * without what it reaches. Objects `source` does not hold are reported in `missing`.
 */
async function walk(
  source: StoreRepository["objects"],
  roots: Iterable<string>,
  stop: (id: string) => Promise<boolean>,
  visit: (id: string) => Promise<void>,
): Promise<{ stopped: Set<string>; missing: Set<string> }> {
  const seen = new Set<string>();
  const stopped = new Set<string>();
  const missing = new Set<string>();
  const stack: { id: string; links?: string[]; next: number }[] = [];
  const enter = async (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    if (await stop(id)) {
      stopped.add(id);
      return;
    }
    const links = await linksOf(source, id);
    if (!links) {
      missing.add(id);
      return;
    }
    stack.push({ id, links, next: 0 });
  };
  for (const root of roots) {
    await enter(root);
    while (stack.length) {
      const top = stack[stack.length - 1] as { id: string; links: string[]; next: number };
      if (top.next < top.links.length) await enter(top.links[top.next++] as string);
      else {
        stack.pop();
        await visit(top.id);
      }
    }
  }
  return { stopped, missing };
}

/** Copies what `root` reaches in `source` and `target` lacks, each object after its links. */
async function copyObjects(
  source: StoreRepository["objects"],
  target: StoreRepository["objects"],
  root: string,
): Promise<number> {
  let copied = 0;
  const { missing } = await walk(
    source,
    [root],
    (id) => target.has(id),
    async (id) => {
      await target.putRaw(id, source.getRaw(id));
      copied++;
    },
  );
  if (missing.size)
    throw codedError(
      "EIO",
      `the workspace's repository lacks ${[...missing][0]}: nothing to publish`,
    );
  return copied;
}

// ---- publishing -------------------------------------------------------------------------------------

interface PublishOptions {
  /** The deployment's store. */
  deployment: StoreRepository;
  /** The workspace's repository the layer or image was built in. */
  workspace: StoreRepository;
  /** The deployment's admin authority: it checks the capability. */
  authority: Pick<DeploymentAdmin, "authorizePublish">;
  /** The caller's capability: a deployment admin's, or the call is refused. */
  capability: string;
}

export interface PublishLayerOptions extends PublishOptions {
  /** The layer in the workspace: its commit id or `refs/layers/<inputs>`. */
  layer: string;
}

export interface PublishImageOptions extends PublishOptions {
  /** The image in the workspace: its commit id or a ref name. */
  image: string;
  /** The image's name in the store (`projects/<project>`, `plugins/<plugin>`). */
  name: string;
  tag: string;
}

/** What a publish did. */
export interface Published {
  /** The ref written in the deployment's store. */
  ref: string;
  commit: string;
  /** The admin the capability names. */
  admin: string;
  /** Objects copied into the store (what it already held is not copied again). */
  copied: number;
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A commit id, or a ref name resolved once in `history`. */
async function commitOf(history: ImageHistory, id: string): Promise<string> {
  if (OBJECT_ID.test(id)) return id;
  const found = await history.refs.resolve(id);
  if (!found?.objectId) throw codedError("ENOENT", `no ref '${id}'`);
  return found.objectId;
}

function refused(e: unknown, what: string): never {
  if (e instanceof LayerError || e instanceof ImageError)
    throw codedError("EINVAL", `${what}: ${e.message}`);
  throw e;
}

/**
 * Publishes a layer of the workspace to the deployment's store, at `refs/layers/<inputs>`. The
 * admin capability is checked first (`EACCES`, nothing read or written otherwise); a commit that
 * is no layer is refused (`EINVAL`); the layer's objects the store lacks are copied, and the ref
 * is set last.
 */
export async function publishLayer(options: PublishLayerOptions): Promise<Published> {
  const { workspace, deployment } = options;
  // A ref name is checked before anything is read; a commit id once its record names the ref.
  const asked = OBJECT_ID.test(options.layer) ? undefined : options.layer;
  if (asked !== undefined)
    await options.authority.authorizePublish(options.capability, { ref: asked });
  let layer: Awaited<ReturnType<typeof readLayer>>;
  try {
    layer = await readLayer(workspace.history, await commitOf(workspace.history, options.layer));
  } catch (e) {
    refused(e, "not a layer");
  }
  const ref = layerRefName(layer.inputs);
  const { admin } = await options.authority.authorizePublish(options.capability, { ref });
  if (asked !== undefined && asked !== ref)
    throw codedError("EINVAL", `${asked} names the layer of ${layer.inputs}, published as ${ref}`);
  const copied = await copyObjects(workspace.objects, deployment.objects, layer.commit);
  await deployment.history.refs.set(ref, layer.commit);
  return { ref, commit: layer.commit, admin, copied };
}

/**
 * Publishes an image of the workspace to the deployment's store, at `refs/images/<name>/<tag>`.
 * The admin capability is checked first (`EACCES`, nothing read or written otherwise); an image
 * that does not check (`readImage`: its parents are its manifest's layers, each layer's tree the
 * manifest's) is refused (`EINVAL`); its objects the store lacks are copied, layers included, and
 * the ref is set last.
 */
export async function publishImage(options: PublishImageOptions): Promise<Published> {
  const { workspace, deployment } = options;
  let ref: string;
  try {
    ref = imageRefName(options.name, options.tag);
  } catch (e) {
    refused(e, "not an image name");
  }
  const { admin } = await options.authority.authorizePublish(options.capability, { ref });
  let commit: string;
  try {
    commit = (await readImage(workspace.history, await commitOf(workspace.history, options.image)))
      .commit;
  } catch (e) {
    refused(e, "not an image");
  }
  const copied = await copyObjects(workspace.objects, deployment.objects, commit);
  await deployment.history.refs.set(ref, commit);
  return { ref, commit, admin, copied };
}

// ---- mounting -----------------------------------------------------------------------------------------

/** An image mounted by its commit id: its files, checked and pinned, and where they go. */
export interface MountedImage {
  /** The image commit's id: what the mount is pinned to. */
  commit: string;
  /** The manifest's `mountPath`, `/app` by default. */
  mountPath: string;
  /** How a container starts from the image. */
  config: ImageConfig;
  /** The layers composed bottom-up, whiteouts applied; every write is refused with `EROFS`. */
  files: FilesApi;
  /** The same files with the POSIX members (`lstat`, `readlink`). */
  posix: ImageFilesApi;
  /** A read-only mount of the image's files, at `mountPath` unless another path is given. */
  mount(path?: string): LayerMount;
}

/**
 * Mounts an image by commit id. A ref name is resolved once, here, before the check (the ADR's
 * section 6): the image commit's parents must be the manifest's layer commits in order, and each
 * layer commit's tree the manifest's `tree`, or the image is refused (`EIO`). Every object is
 * addressed by its hash, so the mounted files cannot change under the commit id, whatever the
 * ref does afterwards. A ref that names nothing is `ENOENT`.
 */
export async function mountImage(history: ImageHistory, image: string): Promise<MountedImage> {
  const commit = await commitOf(history, image);
  let files: ImageFilesApi;
  try {
    files = await composeImage(history, commit);
  } catch (e) {
    if (e instanceof ImageError || e instanceof LayerError)
      throw codedError("EIO", `the image ${commit} is refused: ${e.message}`);
    throw e;
  }
  const { mountPath, manifest } = files.image;
  const view = files as unknown as FilesApi;
  return {
    commit,
    mountPath,
    config: manifest.config,
    files: view,
    posix: files,
    mount: (path = mountPath) => ({ path, files: view, readOnly: true }),
  };
}

// ---- gc -------------------------------------------------------------------------------------------------

export interface GcDeploymentOptions
  extends Omit<GcOptions, "history" | "files" | "gitDir" | "objects" | "packs"> {
  /** The deployment's store. */
  deployment: StoreRepository;
  /**
   * Every workspace repository that borrows from the store. A borrower left out loses its roots
   * at this run: only git's grace period (`pruneExpireMs`) then keeps what it borrows.
   */
  workspaces: readonly Pick<StoreRepository, "history" | "objects">[];
}

export interface GcDeploymentResult extends GcResult {
  /** The store's objects the workspaces reach directly, now kept as `refs/borrowed/<id>`. */
  borrowed: string[];
  /** Objects the workspaces' refs reach that neither they nor the store hold. */
  missing: string[];
}

/**
 * The deployment's gc (the ADR's section 4): what is reachable from the store's refs and from the
 * refs of every workspace that borrows from it is kept. Native `git gc` cannot see borrowers, so
 * each store object a workspace reaches (the first one on each path: everything below it is the
 * store's own) is recorded as `refs/borrowed/<id>`, the records of earlier runs replaced; then
 * git's gc runs with git's grace period (`gc.pruneExpire`, two weeks) unless `pruneExpireMs` says
 * otherwise. The roots are refs of the store's own, so a native `git gc` there keeps them too.
 */
export async function gcDeployment(options: GcDeploymentOptions): Promise<GcDeploymentResult> {
  const { deployment, workspaces, ...gcOptions } = options;
  const borrowed = new Set<string>();
  const missing = new Set<string>();
  for (const workspace of workspaces) {
    const roots: string[] = [];
    for await (const entry of workspace.history.refs.list()) {
      const found = await workspace.history.refs.resolve(entry.name);
      if (found?.objectId) roots.push(found.objectId);
    }
    const walked = await walk(
      workspace.objects,
      roots,
      (id) => deployment.objects.has(id),
      async () => {},
    );
    for (const id of walked.stopped) borrowed.add(id);
    for (const id of walked.missing) missing.add(id);
  }
  const report = { borrowed: [...borrowed].sort(), missing: [...missing].sort() };
  // A dry run changes nothing: not even the roots (git's gc reports what it would remove).
  if (gcOptions.dryRun) return { ...(await gc({ ...gcOptions, ...deployment })), ...report };
  const refs = deployment.history.refs;
  for await (const entry of refs.list(BORROWED_REF_PREFIX)) {
    const id = entry.name.slice(BORROWED_REF_PREFIX.length);
    if (!borrowed.has(id)) await refs.remove(entry.name);
  }
  for (const id of borrowed) await refs.set(`${BORROWED_REF_PREFIX}${id}`, id);
  const result = await gc({ ...gcOptions, ...deployment });
  // The repack replaced the store's packs: each borrower reads its alternates again, as git
  // rescans packs on a miss (a handle opened elsewhere does so with `refreshAlternates`).
  for (const workspace of workspaces) await refreshAlternates(workspace);
  return { ...result, ...report };
}

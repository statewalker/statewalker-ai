# @statewalker/ai-environment

## What it is

The environment agents work in: the gated file view (system folder, membership, ignore rules,
per-block re-authorization), the files-RPC server, databases, the model gateway (providers, models
and aliases at four levels, fallback, metering), secrets (sealed, bound to plugins and hosts,
injected at the last moment), limits, and layers prepared on demand.

Part of the AI harness (statewalker/statewalker-root#111): see the
[repository's README](https://github.com/statewalker/statewalker-ai#readme), its
[glossary](https://github.com/statewalker/statewalker-ai/blob/main/GLOSSARY.md) and its
[threat table](https://github.com/statewalker/statewalker-ai/blob/main/docs/security.md).

## How to use it

```sh
npm install @statewalker/ai-environment
```

```ts
import { gatedFiles, ModelGateway, SecretStore } from "@statewalker/ai-environment";
```

A browser page that runs the harness declares its local model engine before it starts the
deployment, so the gateway's `local` provider serves models in the page (statewalker/statewalker-root#143);
without one, `local` models answer `ENOSYS`. The page downloads weights only when its user asks:

```ts
import { installLocalEngine } from "@statewalker/ai-environment/local-models";
import { webllmEngine } from "@statewalker/ai-environment/webllm";

const engine = webllmEngine({ load: () => import("@mlc-ai/web-llm") });
installLocalEngine(engine);
await engine.download("SmolLM2-360M-Instruct-q4f16_1-MLC", (p) => console.log(p.text)); // the user's action
```

### Layers prepared on demand

A **layer** is the read-only files of one preparation step, such as `npm ci` from a lockfile
(statewalker/statewalker-root#428). `prepareLayer` names it by the SHA-256 of its inputs record
(the command, the git blob id of each declared input, the base image commit, the engine and its
version), looks for `refs/layers/sha256-<hex>` in the workspace's git repository, and runs the
step only when it is not there. The step runs on the deployment's engine over a copy-on-write view
of its declared inputs alone, with no network but the `fetch` it is handed: the egress gateway
under the deployment's allowlist (`layerEgressFetch`). What it changes is written as a root commit
with `@statewalker/vcs-images` (the ADR
[app-images-as-git-layers](https://github.com/statewalker/statewalker-root/blob/main/subjects/ai-harness/adr/2026-12-16-app-images-as-git-layers.md),
section 5), so native git opens, checks and transfers the cache.

```ts
import { layerEgressFetch, parseEgress, prepareLayer } from "@statewalker/ai-environment";

const { config } = parseEgress(env); // EGRESS_ALLOW=registry.npmjs.org
const layer = await prepareLayer({
  history,                     // the workspace's repository (@statewalker/vcs-store-files)
  engine,                      // { id: "lifo@1.4.0", base?, run({ argv, files, fetch }) }
  fetch: layerEgressFetch({ config, transport }),
  command: ["npm", "ci"],
  inputs: ["package.json", "package-lock.json"],
  files: projectFiles,
  author: { name: "layers", email: "layers@example.com", timestamp, tzOffset: "+0000" },
});
layer.cached;                // true when the workspace already held it
const mount = layer.mount("/layers/deps"); // { path, files, readOnly: true }
```

The layer's files are pinned to its commit's tree and refuse every change with `EROFS`; the
mount entry is what a light container takes in `capabilities.files` and a container in its
mounts.

### The deployment's store and the workspaces' repositories

Each deployment keeps one bare git repository for its images and published layers
(statewalker/statewalker-root#818, the ADR's sections 4 and 6). Each workspace has its own
repository beside it, whose `objects/info/alternates` names the store's objects directory: the
workspace reads every published object and writes only its own, and native git opens it as it is.

```typescript
import {
  gcDeployment, mountImage, openDeploymentStore, openWorkspaceRepository, publishImage,
} from "@statewalker/ai-environment";

const deployment = await openDeploymentStore({ files });             // /deployment.git
const workspace = await openWorkspaceRepository({ files, gitDir: "/workspaces/alpha.git", deployment });
// ... prepareLayer({ history: workspace.history, ... }), writeImage(workspace.history, ...)

// only a deployment admin publishes (DeploymentAdmin from @statewalker/ai-access)
await publishImage({ deployment, workspace, authority, capability, image: commit,
  name: "projects/alpha", tag: "1.0" });

// a session mounts by commit id; a ref name is resolved once, then the image is checked
const image = await mountImage(workspace.history, "refs/images/projects/alpha/1.0");
image.mount(); // { path: image.mountPath, files, readOnly: true }

// gc keeps what every workspace borrows (as refs/borrowed/<id> in the store)
await gcDeployment({ deployment, workspaces: [workspace] });
```

`publishLayer` and `publishImage` check the admin capability before anything is read or written
(`EACCES`), refuse what is not a layer or an image (`EINVAL`), copy the objects the store lacks,
and set the ref last. `mountImage` refuses an image whose parents are not its manifest's layers in
order, or whose layer trees are not the manifest's (`EIO`). `gcDeployment` must be given every
workspace that borrows; a handle opened elsewhere before a repack of the store reads its
alternates again with `refreshAlternates`. To detach a workspace, run `git repack -a -d` in it and
remove its alternates file.

The harness is reached by clients through the session API of a running deployment, not through
these packages; they are the deployment's parts.

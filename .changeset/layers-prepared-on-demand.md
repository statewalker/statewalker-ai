---
"@statewalker/ai-environment": minor
---

Layers prepared on demand (statewalker/statewalker-root#428): `prepareLayer` names a preparation step's layer by the SHA-256 of its inputs record (command, input blob ids, base image commit, engine), reuses `refs/layers/sha256-<hex>` from the workspace's git repository, and otherwise runs the step on the deployment's engine over a copy-on-write view of its declared inputs, writing what it changed as a layer commit (`@statewalker/vcs-images`). `layerEgressFetch` is the step's only network: the egress gateway under the deployment's allowlist. A prepared layer mounts read-only (`EROFS`).

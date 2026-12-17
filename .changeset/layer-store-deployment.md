---
"@statewalker/ai-environment": minor
---

The deployment's store and the workspaces that borrow from it (statewalker/statewalker-root#818): `openDeploymentStore` and `openWorkspaceRepository` (a workspace's repository borrows the store's objects through `objects/info/alternates`, as native git reads it); `publishLayer` and `publishImage`, refused without the deployment admin's capability before anything is read or written; `mountImage`, which mounts an image by commit id (a ref name resolved once) and refuses a tampered manifest; and `gcDeployment`, which keeps every object a workspace borrows as `refs/borrowed/<id>` before running git's gc.

---
"@statewalker/ai-access": minor
---

`DeploymentAdmin` (statewalker/statewalker-root#818): the deployment's admin key mints one capability per admin, and `authorizePublish` checks it for each ref written to the deployment's store (`refs/layers/*`, `refs/images/*`), running every block's checks; anything else is refused with `EACCES`.

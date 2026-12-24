---
"@statewalker/ai-environment": minor
"@statewalker/ai-host-do": minor
---

`python` runs in a light container by default where the runtime offers one
(statewalker/statewalker-root#418): a Worker Loader isolate per run, its files the session's gated
view called back per operation (`@statewalker/webrun-light-container`), charged as
`executor_cpu_ms:light-container`. A runtime's host installs its engine with
`installLightContainerEngines({ python })` (CellB: CPython for WASI); `EXECUTORS.python` takes
`light-container`, and `pyodide` or `wasmer` keep the engines. A light container has no network: a
deployment whose python scripts use `pyfetch` sets `EXECUTORS.python` to `pyodide`.

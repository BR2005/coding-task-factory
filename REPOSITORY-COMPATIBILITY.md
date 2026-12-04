# Repository compatibility

The supported profiles below describe the adapters that the factory can select. Detection alone does not establish that a repository can build, collect tests, or pass Harbor.

| Repository or profile | Detection and execution | Verification |
|---|---|---|
| Zod v4.1.12 at `3b946107b6c94b2ac8ff9fb451160c34dc4dd794` | Existing local-checkout adapter. TypeScript, pinned pnpm, Vitest and Zod's workspace build. | Five previously accepted packages in `submission/tasks/`. The [historical batch manifest](submission/.factory/runs/generation-CvL2rM/manifest.json) is authoritative for that run. |
| Axios v1.8.4 at `9f6f97bcfb7c510103dfcb05641ae8e8f5c08bcc` | Remote Node adapter. JavaScript ESM, npm lockfile v2, Mocha, repository build, and tracked offline core tests. | Build and 37 core tests passed in isolated Docker. Harbor verification is blocked by Docker Desktop. [Baseline log](repository-runs/axios--axios/run-lqe1GQ/baseline/command.json) · [Rerun manifest](repository-runs/axios--axios/run-4x7gKZ/manifest.json) · [Docker diagnostic](repository-runs/axios--axios/run-4x7gKZ/docker-diagnostic.json) |
| Express v5.1.0 | The pinned tree has a Node package and Mocha scripts and lacks a committed npm lockfile. | Inspection rejected the profile before installation. [Inspection evidence](repository-runs/expressjs--express/run-3o0IWk/manifest.json) |
| Single-package Node.js with npm lockfile v2 or v3 and Mocha | Detects JavaScript or TypeScript, an eligible Node test script, existing test and source files, and build/compile commands. Mocha TypeScript-loader-only profiles are rejected. | Axios verified through the baseline stage. Harbor remains pending. |
| Single-package Node.js with npm lockfile v2 or v3 and Vitest | Detects a Node-only test script, standard test filenames, and the package build or local TypeScript compiler. Grading uses a dedicated Vitest config. | End-to-end remote TypeScript/Vitest support remains unverified. |
| Workspaces, Yarn, pnpm, Bun, or npm with no usable committed lockfile | The remote adapter rejects these configurations. The existing Zod adapter remains available through `--zod`. | Outside the remote validation scope. |
| Other languages or runners, browser-only suites, private repositories, and non-GitHub URLs | Returns an error identifying the missing profile or URL constraint. | Unsupported. |

An Axios bootstrap attempt ran its declared Mocha suite in an offline container. That suite includes a public HTTP integration test and the run did not complete within its budget. The supported Axios baseline is the discovered offline core suite. Its manifest records the exact command. [Axios v1.8.4 package scripts](https://github.com/axios/axios/blob/v1.8.4/package.json)

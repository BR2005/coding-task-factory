# Repository adapter implementation and audit

The prior factory is a Zod benchmark generator. Moving its input directory to another project did not change the Git repository identity, version checks, prompts, grader, or package assumptions.

| Pipeline area | Existing Zod path | Remote repository path |
|---|---|---|
| Acquisition | Local Zod clone, pinned commit, isolated Git checkouts and canonical Zod upstream | Validated public GitHub URL, shallow fetch, full SHA pin, separate upstream snapshot and run directory |
| Source analysis | Looks for Zod's workspace layout and seeds domain-specific source excerpts | Discovers JavaScript/TypeScript files, source roots, public entry candidates and tracked tests from the pinned tree |
| Assignment prompts | Zod domains and Zod-specific novelty checks | Repository identity, detected runner, tracked evidence and one optional feature idea |
| Reference and mutation | Zod-specific insertion points and repairs for individual features | Small additions to a discovered named class or named export. Checks that both patches differ and that the reference applies to the untouched base. |
| Repair | Per-component Zod-aware repair prompts | Three bounded candidate attempts. The next proposal receives the actual failure from the preceding attempt. |
| Test discovery | Named Zod suites and Vitest conventions | Node test script and runner detection, tracked regression discovery, separate Mocha and Vitest report handling, and isolated baseline validation |
| Dependencies and build | Zod's pinned pnpm version, frozen lockfile and workspace build | Integrity-checked npm graph, package engine compatibility, detected build and compiler. A dependency-only image stage materializes the lock before repository code runs. |
| Docker and Harbor | Node image and a Zod source artifact, evaluated with a separate verifier | Pinned Node image, resource budgets, detected source artifacts, runner-specific verifier and the existing Harbor 0.25 trial acceptance checks |
| Publication | Historically validated packages in `submission/tasks/` | Publishes only after isolated local trials and official Harbor trials pass in `repository-runs/<owner>--<repo>/run-*/tasks/` |

The CLI and browser GUI call the same remote backend. Inspection fetches and reads the pinned repository without installing dependencies, running its code, or contacting a model. Generation sends selected tracked excerpts to the operator-configured model. The browser cannot provide shell commands, credentials, a model URL, or an output path.

## Security and execution limits

- GitHub HTTPS URLs have an exact host, an owner and a repository slug. The fetcher rejects credentials, nonstandard ports, other transports, and ref syntax outside the supported set. Git disables redirects, proxies, credential helpers, and inherited configuration. IPv4 DNS answers are checked for public addresses and pinned in libcurl while TLS hostname verification stays enabled. [Git configuration reference](https://git-scm.com/docs/git-config#Documentation/git-config.txt-httpcurloptResolve)
- Acquisition allows a shallow fetch with a 90-second Git deadline and a monitored pack-size budget. Before checkout it verifies the file inventory, a 64 MiB tracked byte budget, the 8 MiB blob limit, and up to 12,000 regular tracked files. Symlinks, submodules, and unsafe paths are rejected.
- The dependency stage normalizes the inspected npm lockfile package map, preserves archive integrity values, and installs only registry.npmjs.org archives with lifecycle scripts disabled. The npm registry and the pinned container image are trusted infrastructure. Source files are added in a later stage.
- Build, compile, baseline, and local grading execute with a network-disabled Docker container. Direct Docker trials have CPU, memory, PID and file-size limits. Official Harbor jobs request CPU, memory, storage, and time limits. The separate verifier receives bounded production source artifacts, restores original regression files, and runs tests as the unprivileged Node user. [Harbor 0.25 separate verification](https://github.com/harbor-framework/harbor/blob/v0.25.0/docs-mintlify/tasks/separate-verifier.mdx)
- The GUI binds to loopback, checks Host and Origin, requires a per-session request token for submissions, limits body and header sizes, and serializes jobs. It is intended for a trusted local operator. Docker provides the execution boundary and should remain configured for local use.

See the [compatibility matrix](REPOSITORY-COMPATIBILITY.md) for the supported scope.

## Validation in this workspace

- The local GUI served its form, accepted a same-origin generation job, and returned HTTP 403 for a cross-origin submission. That job selected Axios v1.8.4 and pinned commit `9f6f97bcfb7c510103dfcb05641ae8e8f5c08bcc`.
- The factory built Axios and passed 37 offline Mocha core tests. The selected files are `test/unit/core/Axios.js` and `test/unit/core/AxiosHeaders.js`. Axios's broader Mocha suite includes external HTTP calls and did not finish within the offline trial budget. [Baseline log](repository-runs/axios--axios/run-lqe1GQ/baseline/command.json)
- The factory attempted to generate a header-presence assignment. The preflight logs exposed a runner exit-code mismatch and a grader assumption about named class exports. The adapter now validates Mocha exit codes against the failure count, handles direct default class exports, and gives the test writer constructor examples and preceding failure details. These changes are in the factory. The generated candidates remain unpublished. [Candidate rejection history](repository-runs/axios--axios/run-lqe1GQ/manifest.json)
- The corrected run stopped before generation because Docker Desktop's containerd metadata database reported a read-only filesystem. A retry of `docker build` and a network-disabled `docker run` from a cached image both failed with the same error. The Windows system drive had about 60 MB free. The available Docker contexts point to the same engine. No Axios Harbor reward or accepted package was produced. [Rerun manifest](repository-runs/axios--axios/run-4x7gKZ/manifest.json) · [Docker diagnostic](repository-runs/axios--axios/run-4x7gKZ/docker-diagnostic.json)
- All four factory verification tests passed, and the CLI and GUI passed strict TypeScript checking. The five historical Zod packages and their validation runs remain in place. [Zod batch manifest](submission/.factory/runs/generation-CvL2rM/manifest.json)

# Technical explanation

## Repository and model calls

Git resolves the ref to a full commit SHA and shallow-fetches it into independent directories. The original clone is a read-only input to the factory. A baseline checkout runs the pinned pnpm installer, Zod's build, and its existing Vitest suite. A separate pristine checkout provides the Docker build context, so host dependencies, build outputs, and model edits stay out of the snapshot. The Dockerfile checks the SHA and installs with Zod's frozen lockfile.

The CLI runs directly on Node's TypeScript support. It uses Git for source inspection and patches, Vitest's JSON reporter for test outcomes, and Harbor 0.25.x for trial execution. The factory has zero npm runtime dependencies. The same configurable model handles three separate conversations per candidate. Each conversation may make further model requests while inspecting files through a read-only tool.

1. The assignment writer reads public APIs, source, and nearby tests. It proposes an additive feature with concrete runtime criteria. It looks for equivalent behavior in available official upstream source and records inspected files and a novelty rationale.
2. The test writer receives the instruction and a clean checkout. It supplies new behavioral tests and selects original regression files. Flat test titles identify the new tests. A missing-feature assertion message identifies the expected baseline failure. Collection errors and unexpected feature failures cause rejection.
3. The solution writer receives the same instruction and a different clean checkout. It supplies scoped TypeScript edits. The factory applies them using exact context and produces the Git diff. The solution writer supplies a narrow behavioral mutation on top of the completed patch. The test and solution writers never receive each other's outputs.

## Task variation and publication

The five slots target object shape handling, collections, diagnostics, primitive transformations, and metadata or schema export. Prior accepted requirements, affected APIs, and acceptance criteria go into the next assignment prompt. The CLI also compares normalized text overlap across these fields and rejects duplicate IDs or near-duplicates. Novelty and semantic distinctness are source-informed model judgments. The source review covers the chosen commit and official upstream HEAD when fetchable. Unavailable upstream is recorded as incomplete in the manifest and package metadata. Unreleased branches and historical proposals are outside that review.

Each attempt begins at the same commit. Only tasks with successful nop, oracle, and mutation checks move into `tasks/`. Reference patches and mutations are generated per candidate. No assignment, grading test, or reference feature was manually substituted for a model output.

Pre-validation applies patches in a separate checkout using the existing baseline dependencies. It checks TypeScript diagnostics for changed production files and the generated test, then uses the Harbor scoring script for the selected Vitest cases on the base, reference, and mutation. Each repair retains the preceding candidate and logs. Test repairs use the assignment and test failure, while solution repairs use the production failure and prior patch. A mutation repair preserves the reference patch.

## Evaluation environment

Harbor builds the agent image from `environment/`. Only the source and dependencies are available at startup. Separate verification starts from its own copy of that image and receives the agent's Zod source directory as a Harbor artifact. This keeps the build configuration and dependencies pinned. The verifier restores the selected regression files from packaged copies and inserts the new test beside them. It runs Vitest as `node` with no network and saves per-test results and the reward under `/logs/verifier/`. The grading command runs runtime Vitest cases. The baseline uses the repository's existing Vitest settings, including its typecheck configuration.

Any failed selected regression forces a reward of 0. When regressions pass and the test inventory is complete, the reward is the fraction of feature tests that pass. A collection or harness error is recorded separately. A missing reward is reported as null. The factory records the clean nop regression inventory in `pass_to_pass.json` before checking oracle and the mutation. Grading uses that inventory to detect omitted regression cases. Separate verification restricts the transfer to source, but the test runner still executes agent-authored code in the same process as the tests. This setup is intended for cooperative coding evaluation.

## Implementation fixes during local verification

The factory enables pnpm shims in an isolated directory because Zod's build scripts invoke pnpm recursively. Zod v4.1.12's Vitest workspace still ran typecheck copies of selected tests when a CLI flag disabled typechecking. The verifier now uses a separate runtime config and checks the exact test inventory. Local Vitest checks confirmed the expected runtime report shape.

The package uses the configuration and artifact transfer contracts from the v0.25.0 release. See the [versioned task schema](https://github.com/harbor-framework/harbor/blob/v0.25.0/src/harbor/models/task/config.py), [separate verifier documentation](https://github.com/harbor-framework/harbor/blob/v0.25.0/docs-mintlify/tasks/separate-verifier.mdx), and [Eval Hackathon Participant Guide](https://hrcdn.net/s3_pub/istreet-assets/R_8vs8ejamSPapSbUxmcWQ/Eval_Hackathon_Participant_Guide.pdf).

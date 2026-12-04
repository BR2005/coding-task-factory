# Coding Task Factory

Track 1 of the Innodata AI Hackathon. Generate a Harbor assignment from a compatible public GitHub repository or a one- or five-task batch from the existing local Zod adapter.

## Remote Node repositories

Start the local GUI with `npm run gui`, then open `http://127.0.0.1:4189`. Enter a public GitHub URL and a ref. **Inspect** detects the project profile. **Generate task** runs the locked baseline, the model roles, isolated local grading, and Harbor. The GUI uses the same model settings as the CLI. Docker and Harbor 0.25.x must be available on the GUI server's PATH.

```bash
node --experimental-strip-types src/cli.ts --repo https://github.com/axios/axios --ref v1.8.4 --inspect
node --experimental-strip-types src/cli.ts --repo https://github.com/axios/axios --ref v1.8.4 --idea "A small new AxiosHeaders capability"
```

The remote adapter generates one task per run. Each run is stored separately under `repository-runs/` and records the full SHA, detected profile, baseline scope, rejections, and trial evidence. Use the legacy `--zod` path below for the Zod workspace. See the [adapter audit](REPOSITORY-ADAPTER.md) and [compatibility matrix](REPOSITORY-COMPATIBILITY.md).

## Setup

Use Node.js 22.17 or later, Git, Corepack, tar, Docker with a running Linux engine and the Compose plugin, and Harbor 0.25.x. Harbor 0.25.0 requires Python 3.12 or later. Run the tools and Docker from the same host environment. On Windows, Linux containers are required and WSL is an option for running the CLI and Harbor together.

```bash
uv tool install --python 3.12 harbor==0.25.0
harbor --version
docker info --format '{{.OSType}}'
docker compose version
npm ci
cp .env.example .env
```

Set `FACTORY_MODEL` and `FACTORY_MODEL_API_KEY` in `.env` or the shell. The factory also accepts `OPENAI_API_KEY`. Configure `FACTORY_MODEL_BASE_URL` for a different provider. The endpoint must support OpenAI-compatible Chat Completions and function calling. Remote generation also uses JSON-schema structured responses. The configured provider receives selected tracked source, tests, and docs from the chosen repository during generation.

For local Ollama, point `FACTORY_MODEL_BASE_URL` to `http://127.0.0.1:11434/v1`, set `FACTORY_MODEL` to a local model with tool support, and use the placeholder `ollama` for `FACTORY_MODEL_API_KEY`. `FACTORY_MODEL_TIMEOUT_MS` overrides the default three-minute request timeout. If your model supports reasoning controls, `FACTORY_MODEL_REASONING_EFFORT` passes that setting to the provider.

Set `FACTORY_MODEL_STRUCTURED_OUTPUT=1` when your provider supports JSON schemas and you want the factory to use them to repair malformed model responses.

Use an existing local clone, or create one with `git clone https://github.com/colinhacks/zod.git ../zod`. The target commit must have a pinned pnpm version, a pnpm lockfile, a root build script, and Vitest tests. Registry and Docker image access are needed to prepare dependencies.

## Generate a Zod batch

```bash
# Prove one task first
node --experimental-strip-types src/cli.ts --zod ../zod --ref v4.1.12 --count 1 --out ./one-task

# Generate the five-package submission
node --experimental-strip-types src/cli.ts --zod ../zod --ref v4.1.12 --count 5
```

`--ref` accepts a local tag or commit. `--attempts` sets the per-task retry budget and defaults to three. `--out` defaults to the current directory. Use a fresh output root if a repeat run produces the same task ID. Tasks are published individually under `tasks/` after all three trials pass the acceptance gates. A five-task run can exit with previously validated tasks and a failed manifest if a later slot exhausts its retries.

For a one-task run, `FACTORY_TASK_HINT` can suggest a starting idea for the model to evaluate against the source. Use `FACTORY_TASK_HINT_3`, `FACTORY_TASK_HINT_4`, or `FACTORY_TASK_HINT_5` for individual slots in a batch.
`--resume-assignment <path>` reuses a saved one-task proposal as the first task. If that attempt already has a saved candidate or a staged package, the factory pre-validates those files and repairs the failing component. `--reuse-baseline <manifest>` reuses installed dependencies and the successful baseline evidence for the same commit, including the source archive when the referenced run completed. Both flags can read existing evidence when a new `--out` is used. `--prevalidate-only` saves a locally passing candidate for a later Harbor run.

The local stage checks patch applicability and TypeScript diagnostics and runs the selected feature and regression tests on the base, reference, and mutation. Candidate failures get up to three targeted repairs. Infrastructure failures stop the run and preserve the candidate.

Use `--retry-slot 2 --reuse-baseline <prior-batch-manifest>` to generate just the collections slot after slot 1 has been accepted. Use `--retry-slot 3 --count 3` with a manifest containing accepted slots 1 and 2 to continue through slot 5. Pass the same `--out` and base ref as the earlier batch. The new manifest carries forward the accepted records and uses their assignments for duplicate checking.

Each run prints the location of its `.factory/runs/generation-*/manifest.json`. The same folder contains preflight results, baseline commands, rejection reasons, model proposal evidence, unpublished candidates, and Harbor job directories. The manifest lists rewards, test counts, timings, and retry counts for accepted tasks. Raw Harbor trial directories contain `verifier/outcomes.json` and `vitest.log`. Include the relevant manifest and trial evidence with the task packages when preparing a submission.

## Run Harbor validation again

```bash
TASK='tasks/your-task-id'
harbor run -p "$TASK" -a nop -k 1 -o ./validation/nop --no-delete -y
harbor run -p "$TASK" -a oracle -k 1 -o ./validation/oracle --no-delete -y
```

Check the trial's `result.json` and `verifier/outcomes.json`. Nop must finish with reward 0, every selected regression passing, and an assertion for the missing feature in each feature test. Oracle must finish with reward 1 and every selected test passing. The generator also runs the oracle command on a private mutation package. A feature assertion must catch the deliberately incorrect behavior while the regression inventory remains green.

`--no-delete` leaves Harbor environments available for inspection. Use a fresh output directory for each manual validation. Keep `environment/base.tar` with the package to rerun it.

[Technical explanation](TECHNICAL.md) · [Recording script](WALKTHROUGH.md)

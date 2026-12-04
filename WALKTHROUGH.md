# Recording script

1. **Setup, 15 seconds.** “This CLI generates Zod feature assignments at a frozen commit.” Show the local clone, the `--ref` value, and `harbor --version`. Keep `.env` off screen.
2. **Live generation, 30–45 seconds of footage.** Start `node --experimental-strip-types src/cli.ts --zod ../zod --ref v4.1.12 --count 1 --out ./live`. Show the baseline step, three model roles, and Harbor trial names. Cut ahead while commands run. Keep the actual rejection and retry messages if they appear.
3. **One task, 30 seconds.** Open its `instruction.md` and explain one acceptance criterion. Show the corresponding feature test. Open the nop, oracle, and mutation outcomes and point to the assertion and scores from the actual run.
4. **Five tasks, 30 seconds.** Open the completed five-task manifest from a `--count 5` run. Walk through the five distinct requirements and show their rewards, feature and regression counts, durations, and retry counts. Show where the packages and trial evidence live. If the run is blocked, show the manifest status and the failed command.

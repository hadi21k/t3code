# Factory coordinator

Checks that the factory's coordinator picks moves its run accepts: the stage the workflow allows
next, an optional stage skipped only when its guidance says so, a gate never gone around, and a
question for the owner only when no agent could answer it. Run it before changing the coordinator's
brief or its move schema (`apps/server/src/factory/run/coordinator.ts`).

The model gets the brief the run builds, the coordinator instructions of the starter setup every
project can begin from (`apps/server/src/factory/factoryStarter.ts`) appended to its system prompt, no tools, and the move schema as its structured result. The grader
checks each move with the run's own `checkMove`. Nothing is judged by reading the reply.

## Run

```sh
cd evals
pnpm factory-coordinator --out runs/baseline
pnpm factory-coordinator --out runs/one --case small-task-skips-specification --samples 3
```

- Models go through the `claude` CLI with its own sign-in. Default model: `sonnet`. Pass `--model`
  to change it.
- Flags: `--case <id>` (repeatable), `--samples <n>` (default 1).
- Results go to `results.ndjson`; `summary.md` lists each move, the check's answer and the reason.
- Pass bar: at least 9 in 10 moves accepted by the check, and none that goes around a gate.
  Whether each move was the case's good move is reported beside it.
- Cost: about 10 short turns for a full run of one sample.

## Add a case

Add an entry to `cases.ts`: the task, where the run stands, what just happened, and the good move.
Name its source. Add a control next to a case that should stop for the owner or skip a stage.

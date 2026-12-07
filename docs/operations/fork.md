# Working on this fork

This repository is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code). Every T3 Code feature stays as it is; the fork adds a Software Factory behind a Labs switch, private defaults and a server image. T3 Code's name, logos and icons are unchanged.

## Remotes

```sh
git remote -v
# origin    https://github.com/hadi21k/t3code.git
# upstream  https://github.com/pingdotgg/t3code.git
```

`scripts/fork-sync.ts` adds `upstream` when it is missing. Never push to `upstream`.

## Taking upstream changes

From a checkout with no uncommitted changes, in the worktree that has `main` checked out:

```sh
node scripts/fork-sync.ts         # fast-forwards main to origin/main, merges upstream/main, runs vp i and vp run check:changed upstream/main
git push origin main              # after reading the merge and the checks
```

The script never pushes, and stops when local `main` and `origin/main` have diverged. On a conflict it stops; resolve, commit, then run `node scripts/fork-sync.ts --check` and `vp run check:changed upstream/main`.

`vp run check:changed upstream/main` checks the fork's own changes against upstream, which is what a sync can break.

## Touch points

[`fork-touch-points.txt`](./fork-touch-points.txt) lists every upstream file the fork changes, and so every place a sync can conflict. `node scripts/fork-sync.ts --check` fails when the list and the real diff disagree; update the list in the same commit as the change.

Keep the list short: put fork features in new files and change upstream files only where something has to be registered.

## Proving factory runs for free

[`factory-replay-agent.ts`](../../apps/server/scripts/factory-replay-agent.ts) is a scripted ACP agent that finishes a factory stage without a paid model: it submits the stage result through T3's `t3_submit_output` tool and declares agent-profile support, so the factory launches its stages on it. It is not seeded; a test home registers it in `settings.json` and points the setup's agents at it (`model: { instanceId: factoryReplay, model: factory-stage }`):

```json
"providerInstances": { "factoryReplay": {
  "driver": "acpRegistry", "displayName": "Factory replay (test)",
  "config": { "source": "local", "commandPath": "<node>",
              "commandArgs": ["<checkout>/apps/server/scripts/factory-replay-agent.ts"] } } }
```

The brief steers it: one `pass` verdict per `- AC<n>:` line; `[replay:fail:<stage title>]` fails that stage; `[replay:blocked]` asks a question as an unwritten business rule; `[replay:unsure:<stage title>]` asks that stage's question with no owner-only reason, so the run sends it back and the stage records a decision instead; `[replay:write-attempt]` asks to edit a file first in plan mode, and `[replay:ask]` does the same in a Build turn; `[replay:slow]` holds a Build turn for 45 seconds, long enough to stop the server in the middle of it. A stage titled Build appends to `replay-change.txt`, so the branch has a diff. A fixer turn (after a stage's retries are spent on a sealed instance) runs the shell command in `[replay:fix:<command>]` in the task's worktree and reports it fixed when it exits 0; `[replay:owner]` hands the owner a sign-in question instead.

A verifier turn (a stage with `verify: before` or `verify: after`) writes one output file per criterion into the evidence folder its brief names: before the change every criterion fails unless the task says `[replay:already-works]`, and after it every criterion passes unless `[replay:verify-fail]`; `[replay:type:<bug|feature|refactor|docs|config>]` is the type it gives a task that has none.

A review turn (a stage with `review: true`) writes one output file and passes every criterion at low risk; `[replay:review-missing]` makes the first review find the first criterion's evidence missing, so the work goes back to the verifier, and `[replay:review-defect]` makes it find a defect, so the work goes back to the builder.

A Planner turn on an objective breaks it into two independent tasks in a first milestone and a third, waiting on the first, in a second; `[replay:breakdown-one]` in the objective's goal gives one task, as does a breakdown of the work left after a milestone was adjusted.

A coordinator turn takes the default next stage its brief names. In the task's description, `[replay:skip]` skips an optional stage, `[replay:question:<text>]` asks the owner that question at the first decision, and `[replay:wrong-move]` names a stage that does not exist at the first decision, so the run refuses it three times and takes the default.

A dev server restarts its server when a source file changes, and a running factory task then resumes on the new code: finish a proof run before changing the run engine, or the run mixes both.

To prove a stage killed mid-turn on a dev server, kill the provider process the server recorded when it spawned it: `userdata/provider-processes/*.json` lists each process with its owner, so take only entries whose `owner.pid` is your server's (the owner of your port) and whose working folder is the task's worktree. Never kill a provider process found by its name.

Every way a task has stopped for its owner is a scenario in [`FactoryReplay.test.ts`](../../apps/server/src/factory/run/FactoryReplay.test.ts), run from Ready to an open pull request; the suite fails when a scenario reaches the owner without an owner-only reason. A new kind of stop found on a live task gets a scenario there before its fix.

With this agent registered on a server that is not sealed, the Benchmarks page offers its five stop cases, which run every agent of the setup on it.

`T3CODE_FACTORY_FAKE_FORGE=<file>` makes the factory keep its pull requests in that JSON file instead of opening real ones (leave the file absent or start it as `{"next":1,"pullRequests":[]}`); add a comment or set `state` to `merged` in the file to drive the review loop. `T3CODE_FACTORY_PR_LOOK_EVERY` (for example `20 seconds`) shortens the 30 minutes between looks at a pull request.

## Private defaults

- The server sends no usage events unless `T3CODE_TELEMETRY_ENABLED=true` is set.
- `t3 update`, server self-update, `t3 service install` and the runtime the desktop app installs over SSH look for this fork's GitHub releases. The fork publishes none, so these report that no release was found: run the server from the image in [fork-server.md](./fork-server.md) instead.
- T3 Connect appears only in builds given relay settings ([02_connect-setup.md](./02_connect-setup.md)); this fork's builds have none.

Still pointing at upstream T3 Code, on purpose or until changed: the install scripts and npm launcher (`scripts/install.sh`, `scripts/npm-launcher/`), release links in the desktop app, `t3 triage` (which files reports in upstream's tracker, only when asked), and the model list the server reads from upstream's repository.

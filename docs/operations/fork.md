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

## Private defaults

- The server sends no usage events unless `T3CODE_TELEMETRY_ENABLED=true` is set.
- `t3 update`, server self-update, `t3 service install` and the runtime the desktop app installs over SSH look for this fork's GitHub releases. The fork publishes none, so these report that no release was found: run the server from the image in [fork-server.md](./fork-server.md) instead.
- T3 Connect appears only in builds given relay settings ([02_connect-setup.md](./02_connect-setup.md)); this fork's builds have none.

Still pointing at upstream T3 Code, on purpose or until changed: the install scripts and npm launcher (`scripts/install.sh`, `scripts/npm-launcher/`), release links in the desktop app, `t3 triage` (which files reports in upstream's tracker, only when asked), and the model list the server reads from upstream's repository.

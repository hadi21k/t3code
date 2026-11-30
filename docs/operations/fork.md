# Working on this fork

This repository is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code). Every T3 Code feature stays as it is; the fork adds a Software Factory behind a Labs switch, private defaults and a server image. T3 Code's name, logos and icons are unchanged.

## Remotes

```sh
git remote -v
# origin    https://github.com/hadi21k/t3code.git
# upstream  https://github.com/pingdotgg/t3code.git
```

`scripts/fork-sync.sh` adds `upstream` when it is missing. Never push to `upstream`.

## Taking upstream changes

From a clean checkout:

```sh
scripts/fork-sync.sh              # merges upstream/main into main, runs vp i and vp run check:changed upstream/main
git push origin main              # after reading the merge and the checks
```

The script never pushes. On a conflict it stops; resolve, commit, then run `scripts/fork-sync.sh --check` and `vp run check:changed upstream/main`.

`vp run check:changed upstream/main` checks the fork's own changes against upstream, which is what a sync can break.

## Touch points

[`fork-touch-points.txt`](./fork-touch-points.txt) lists every upstream file the fork changes, and so every place a sync can conflict. `scripts/fork-sync.sh --check` fails when the list and the real diff disagree; update the list in the same commit as the change.

Keep the list short: put fork features in new files and change upstream files only where something has to be registered.

## Private defaults

- No usage data is sent unless `T3CODE_TELEMETRY_ENABLED=true` is set.
- `t3 update`, server self-update and runtime downloads look only at this fork's GitHub releases.
- T3 Connect appears only in builds given relay settings (`docs/operations/02_connect-setup.md`); this fork's builds have none.

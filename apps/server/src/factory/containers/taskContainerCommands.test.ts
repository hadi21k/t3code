// @effect-diagnostics nodeBuiltinImport:off -- the stop scripts run against real process groups.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { assert, describe, it } from "@effect/vitest";

import {
  containerHolding,
  egressArgs,
  execArgs,
  killArgs,
  reapArgs,
  runArgs,
} from "./taskContainerCommands.ts";

const spec = {
  taskId: "task/1",
  image: "registry.example/t3code-server:sha-1",
  worktree: "/data/t3/worktrees/shop/sh-1",
  git: {
    store: "/data/projects/shop/.git",
    admin: "/data/projects/shop/.git/worktrees/sh-1",
    writable: ["/data/projects/shop/.git/objects", "/data/projects/shop/.git/refs"],
  },
  scratch: "/data/t3/factory/tasks/task-1",
  home: {
    path: "/data/home",
    own: "/data/t3/factory/tasks/task-1/home",
    claude: "/data/home/.claude",
    overlays: [
      { source: "/data/home/.claude/plugins", target: "plugins", mode: "ro" as const },
      {
        source: "/data/t3/factory/tasks/task-1/claude/shell-snapshots",
        target: "shell-snapshots",
        mode: "rw" as const,
      },
    ],
  },
  readOnly: ["/data/t3/factory/plugins", "/data/t3/attachments/brief.pdf"],
  dockerSocket: "/data/t3/factory/sockets/task-1",
  user: "1000:1000",
  memoryMb: 2048,
  cpus: 1.5,
};

const mounts = (args: ReadonlyArray<string>) =>
  args.flatMap((arg, i) => (args[i - 1] === "-v" ? [arg] : []));

describe("a task's container", () => {
  it("holds only its own worktree, git objects and refs, folder, home and read-only files", () => {
    assert.deepStrictEqual(mounts(runArgs(spec)), [
      "/data/t3/factory/sockets/task-1:/var/run/t3-task:ro",
      "/data/t3/worktrees/shop/sh-1:/data/t3/worktrees/shop/sh-1:rw",
      "/data/t3/worktrees/shop/sh-1/.git:/data/t3/worktrees/shop/sh-1/.git:ro",
      // The store's config, hooks and other worktrees' folders stay as the server made them.
      "/data/projects/shop/.git:/data/projects/shop/.git:ro",
      "/data/projects/shop/.git/objects:/data/projects/shop/.git/objects:rw",
      "/data/projects/shop/.git/refs:/data/projects/shop/.git/refs:rw",
      "/data/projects/shop/.git/worktrees/sh-1:/data/projects/shop/.git/worktrees/sh-1:rw",
      "/data/projects/shop/.git/worktrees/sh-1/commondir:/data/projects/shop/.git/worktrees/sh-1/commondir:ro",
      "/data/projects/shop/.git/worktrees/sh-1/gitdir:/data/projects/shop/.git/worktrees/sh-1/gitdir:ro",
      "/data/projects/shop/.git/worktrees/sh-1/config.worktree:/data/projects/shop/.git/worktrees/sh-1/config.worktree:ro",
      "/data/t3/factory/tasks/task-1:/data/t3/factory/tasks/task-1:rw",
      // Its own home, with the shared Claude sign-in, whose settings run hooks everywhere.
      "/data/t3/factory/tasks/task-1/home:/data/home:rw",
      "/data/home/.claude:/data/home/.claude:rw",
      "/data/home/.claude/settings.json:/data/home/.claude/settings.json:ro",
      "/data/home/.claude/plugins:/data/home/.claude/plugins:ro",
      "/data/t3/factory/tasks/task-1/claude/shell-snapshots:/data/home/.claude/shell-snapshots:rw",
      "/data/t3/factory/plugins:/data/t3/factory/plugins:ro",
      "/data/t3/attachments/brief.pdf:/data/t3/attachments/brief.pdf:ro",
    ]);
    const args = runArgs(spec);
    // Nothing of the server's state folder beyond those: no database, no other worktree.
    assert.notInclude(mounts(args).join(" "), "/data/t3/userdata");
    assert.notInclude(mounts(args).join(" "), "/data/t3/worktrees/shop:");
  });

  it("is sized from the instance's settings and reaches Docker through its own socket", () => {
    const args = runArgs(spec);
    const after = (flag: string) => args[args.indexOf(flag) + 1];
    assert.strictEqual(after("--name"), "t3-factory-task-1");
    assert.strictEqual(after("--memory"), "2048m");
    assert.strictEqual(after("--memory-swap"), "2048m");
    assert.strictEqual(after("--cpus"), "1.5");
    assert.include(args, "DOCKER_HOST=unix:///var/run/t3-task/docker.sock");
    assert.notInclude(args, "--privileged");
  });

  it("is entered with the server's environment by name, never by value", () => {
    const args = execArgs({
      container: "t3-factory-task-1",
      cwd: "/data/t3/worktrees/shop/sh-1",
      env: { ANTHROPIC_API_KEY: "secret-value", PATH: "/usr/bin", DOCKER_HOST: "unix:///x" },
      extra: { HTTPS_PROXY: "http://t3-task:token@127.0.0.1:41000" },
      token: "claude-abc",
      command: "claude",
      args: ["--print"],
    });
    assert.notInclude(args.join(" "), "secret-value");
    assert.include(args, "ANTHROPIC_API_KEY");
    // The container's own Docker socket stays its own.
    assert.notInclude(args, "DOCKER_HOST");
    assert.include(args, "HTTPS_PROXY=http://t3-task:token@127.0.0.1:41000");
    assert.deepStrictEqual(args.slice(-3), ["claude-abc", "claude", "--print"]);
  });

  it("stops an agent's whole process group by its token", () => {
    const args = killArgs("t3-factory-task-1", "claude-abc");
    assert.strictEqual(args[1], "t3-factory-task-1");
    assert.include(args.at(-2) ?? "", 'kill -KILL -"$(cat "$f")"');
    assert.strictEqual(args.at(-1), "claude-abc");
  });

  it("stops a live process group with the image's own sh (dash)", () => {
    const token = `stop-test-${process.pid}`;
    const pidFile = `/tmp/t3-agents/${token}`;
    NodeFS.mkdirSync("/tmp/t3-agents", { recursive: true });
    // A group like an agent's: its leader's pid on file, a child in the same group.
    NodeChildProcess.spawnSync("sh", [
      "-c",
      `setsid sh -c 'echo $$ > "$0"; sleep 300 & wait' "${pidFile}" >/dev/null 2>&1 & while [ ! -s "${pidFile}" ]; do :; done`,
    ]);
    const leader = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
    const alive = (pid: number) => {
      try {
        return !/^State:\s+Z/m.test(NodeFS.readFileSync(`/proc/${pid}/status`, "utf8"));
      } catch {
        return false;
      }
    };
    assert.isTrue(alive(leader));
    // What `docker exec <container>` would run: the shell and its script, here on this machine.
    const [shell = "/bin/sh", ...script] = killArgs("unused", token).slice(2);
    NodeChildProcess.spawnSync(shell, script);
    assert.isFalse(alive(leader));
    assert.isFalse(NodeFS.existsSync(pidFile));
  });

  it("stops what an earlier run of the server left behind, and keeps this run's agents", () => {
    const args = reapArgs("t3-factory-task-1", ["claude-abc", "check-def"]);
    assert.strictEqual(args[1], "t3-factory-task-1");
    assert.deepStrictEqual(args.slice(-3), ["t3-reap", "claude-abc", "check-def"]);
    assert.include(args.at(-4) ?? "", 'kill -KILL -"$(cat "$f")"');
  });

  it("rules egress by the container's cgroup, as root on the engine's network", () => {
    const args = egressArgs("image:1", 4242);
    for (const flag of ["--network", "--pid", "--cgroupns"]) {
      assert.strictEqual(args[args.indexOf(flag) + 1], "host");
    }
    const script = args.at(-3) ?? "";
    assert.include(script, '-m cgroup --path "$cg" -o lo -j RETURN');
    assert.include(script, '-m cgroup --path "$cg" -j REJECT');
    assert.strictEqual(args.at(-1), "4242");
  });

  // A stand-in for iptables that keeps rules in a file and prints them quoted, as iptables does.
  const FAKE_IPTABLES = String.raw`#!/bin/sh
rules="$FAKE_RULES.$(basename "$0")"
touch "$rules"
quoted() { out=""; prev=""; for a in "$@"; do
  if [ "$prev" = "--path" ]; then a="\"$a\""; fi; out="$out $a"; prev="$a"; done; echo "$out" | sed 's/^ //'; }
case "$1" in
  -N|-C|-I) exit 0 ;;
  -S) echo "-N T3-FACTORY"; cat "$rules" ;;
  -A) shift; echo "-A $(quoted "$@")" >> "$rules" ;;
  -D) shift; line="-A $(quoted "$@")"; grep -vxF -- "$line" "$rules" > "$rules.next"; mv "$rules.next" "$rules" ;;
esac
`;

  const otherCgroup = (own: string) =>
    NodeFS.readdirSync("/sys/fs/cgroup", { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && `/${entry.name}` !== own)
      .map((entry) => `/${entry.name}`)[0];
  const ownCgroup = NodeFS.readFileSync("/proc/self/cgroup", "utf8").match(/^0::(.*)$/m)?.[1];

  it.skipIf(ownCgroup === undefined || otherCgroup(ownCgroup) === undefined)(
    "keeps another live container's egress rules when it rules a new one",
    () => {
      const folder = NodeFS.mkdtempSync("/tmp/t3-egress-");
      const fake = `${folder}/iptables`;
      NodeFS.writeFileSync(fake, FAKE_IPTABLES, { mode: 0o755 });
      const other = otherCgroup(ownCgroup ?? "") ?? "";
      NodeFS.writeFileSync(
        `${folder}/rules.iptables`,
        `-A T3-FACTORY -m cgroup --path "${other}" -j REJECT\n`,
      );
      const script = egressArgs("image:1", process.pid).at(-3) ?? "";
      const run = NodeChildProcess.spawnSync(
        "/bin/sh",
        ["-c", script, "t3-egress", String(process.pid)],
        {
          env: { PATH: `${folder}:/usr/bin:/bin`, FAKE_RULES: `${folder}/rules` },
          encoding: "utf8",
        },
      );
      assert.strictEqual(run.status, 0, run.stderr);
      const rules = NodeFS.readFileSync(`${folder}/rules.iptables`, "utf8");
      assert.include(rules, `--path "${other}" -j REJECT`);
      assert.include(rules, `--path "${ownCgroup}" -j REJECT`);
      NodeFS.rmSync(folder, { recursive: true, force: true });
    },
  );

  it("is found by any folder inside its worktree, and not by a sibling's", () => {
    const held = new Map([["/data/t3/worktrees/shop/sh-1", "t3-factory-task-1"]]);
    assert.strictEqual(
      containerHolding(held, "/data/t3/worktrees/shop/sh-1/src"),
      "t3-factory-task-1",
    );
    assert.strictEqual(containerHolding(held, "/data/t3/worktrees/shop/sh-10"), undefined);
    assert.strictEqual(containerHolding(held, "/data/projects/shop"), undefined);
  });
});

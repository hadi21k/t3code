// @effect-diagnostics nodeBuiltinImport:off - one-off unguessable tokens come from one plain call.
/**
 * The Docker commands that put a factory task in a container of its own (D49), as plain argument
 * lists: what the container holds, and how a process enters it.
 */
import * as NodeCrypto from "node:crypto";

/** An unguessable token for a proxy client or an agent's process group. */
export const randomToken = () => NodeCrypto.randomBytes(18).toString("base64url");

export const TASK_LABEL = "t3code.factory.task";
export const WORKTREE_LABEL = "t3code.factory.worktree";

/**
 * Where the folder of the task's guarded Docker socket appears inside its container: a folder,
 * not the socket itself, so the socket a restarted server makes again shows through.
 */
const CONTAINER_DOCKER_FOLDER = "/var/run/t3-task";

/** Pid files of the agents a container runs, so one can be stopped with its whole group. */
const AGENT_PIDS = "/tmp/t3-agents";

export const containerNameOf = (taskId: string) =>
  `t3-factory-${taskId.replaceAll(/[^a-zA-Z0-9_.-]/g, "-")}`;

export interface TaskContainerSpec {
  readonly taskId: string;
  readonly image: string;
  /** The task's worktree: the only checkout the container sees. */
  readonly worktree: string;
  /**
   * The project's git store and the worktree's folder in it. Commits write objects and refs;
   * config, hooks and other worktrees' folders stay read-only, as server-side git reads them.
   */
  readonly git: {
    readonly store: string;
    readonly admin: string;
    /** The store's folders a commit writes, as they exist (objects, refs, logs). */
    readonly writable: ReadonlyArray<string>;
  } | null;
  /** A folder of the task's own outside its worktree (its base checkouts, its home). */
  readonly scratch: string;
  readonly home: {
    /** HOME inside the container: the server's own path, so tools find the same files. */
    readonly path: string;
    /** The task's own copy of the home's logins and config. */
    readonly own: string;
    /** The server's Claude folder, shared for its sign-in and the sessions the server resumes. */
    readonly claude: string;
    /**
     * Folders and files laid over the shared Claude folder: the task's own (shell snapshots,
     * other sessions) or the server's read-only (instructions, plugins, settings).
     */
    readonly overlays: ReadonlyArray<{
      readonly source: string;
      readonly target: string;
      readonly mode: "rw" | "ro";
    }>;
  };
  /** Read-only folders and files the stages are handed by path (skills, the task's files). */
  readonly readOnly: ReadonlyArray<string>;
  /** The folder of the task's guarded Docker socket (`docker.sock`) on the server. */
  readonly dockerSocket: string | null;
  readonly user: string;
  readonly memoryMb: number;
  readonly cpus: number;
}

/** `docker run` for a task's container: idle until a stage or a check enters it. */
export const runArgs = (spec: TaskContainerSpec): ReadonlyArray<string> => {
  const bind = (path: string, mode: "rw" | "ro" = "rw") => ["-v", `${path}:${path}:${mode}`];
  return [
    "run",
    "--detach",
    "--name",
    containerNameOf(spec.taskId),
    "--label",
    `${TASK_LABEL}=${spec.taskId}`,
    "--label",
    `${WORKTREE_LABEL}=${spec.worktree}`,
    // The server's network: its MCP endpoint, a project's published ports and the outbound proxy
    // answer on localhost as they do for a stage on the server (D36). Egress is ruled separately.
    "--network",
    "host",
    "--memory",
    `${spec.memoryMb}m`,
    "--memory-swap",
    `${spec.memoryMb}m`,
    "--cpus",
    String(spec.cpus),
    "--pids-limit",
    "4096",
    "--user",
    spec.user,
    "--env",
    `HOME=${spec.home.path}`,
    ...(spec.dockerSocket === null
      ? []
      : [
          "-v",
          `${spec.dockerSocket}:${CONTAINER_DOCKER_FOLDER}:ro`,
          "--env",
          `DOCKER_HOST=unix://${CONTAINER_DOCKER_FOLDER}/docker.sock`,
        ]),
    ...bind(spec.worktree),
    // Git on the server follows this pointer; the task may not aim it at folders of its own.
    ...bind(`${spec.worktree}/.git`, "ro"),
    ...(spec.git === null
      ? []
      : [
          ...bind(spec.git.store, "ro"),
          ...spec.git.writable.flatMap((folder) => bind(folder)),
          ...bind(spec.git.admin),
          ...bind(`${spec.git.admin}/commondir`, "ro"),
          ...bind(`${spec.git.admin}/gitdir`, "ro"),
          ...bind(`${spec.git.admin}/config.worktree`, "ro"),
        ]),
    ...bind(spec.scratch),
    "-v",
    `${spec.home.own}:${spec.home.path}:rw`,
    "-v",
    `${spec.home.claude}:${spec.home.path}/.claude:rw`,
    // Its hooks run in every Claude session of the instance, the server's own included.
    "-v",
    `${spec.home.claude}/settings.json:${spec.home.path}/.claude/settings.json:ro`,
    ...spec.home.overlays.flatMap((overlay) => [
      "-v",
      `${overlay.source}:${spec.home.path}/.claude/${overlay.target}:${overlay.mode}`,
    ]),
    ...spec.readOnly.flatMap((path) => bind(path, "ro")),
    "--workdir",
    spec.worktree,
    "--entrypoint",
    "/bin/sh",
    spec.image,
    "-c",
    // Exits on the engine's stop signal instead of waiting out its grace period.
    "trap 'exit 0' TERM; while :; do sleep 3600 & wait $!; done",
  ];
};

/** Environment a process entering the container does not take from the server. */
const SERVER_ONLY_ENV = new Set(["DOCKER_HOST", "HOSTNAME", "PWD", "OLDPWD", "SHLVL", "_"]);

/**
 * `docker exec` that runs `command` in the container as the process the server launched: stdio
 * passed through, the server's environment by name (values never on the command line), `extra`
 * by value, and its own process group whose leader's pid is kept under `token`.
 */
export const execArgs = (input: {
  readonly container: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly extra: Readonly<Record<string, string>>;
  readonly token: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}): ReadonlyArray<string> => [
  "exec",
  "--interactive",
  "--workdir",
  input.cwd,
  ...Object.keys(input.env ?? {})
    .filter((name) => !SERVER_ONLY_ENV.has(name) && !(name in input.extra))
    .toSorted()
    .flatMap((name) => ["--env", name]),
  ...Object.entries(input.extra).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
  input.container,
  "setsid",
  "--wait",
  "/bin/sh",
  "-c",
  `mkdir -p ${AGENT_PIDS} && echo $$ >${AGENT_PIDS}/"$0" && exec "$@"`,
  input.token,
  input.command,
  ...input.args,
];

/** `docker exec` that stops the process group `execArgs` started under `token`. */
export const killArgs = (container: string, token: string): ReadonlyArray<string> => [
  "exec",
  container,
  "/bin/sh",
  "-c",
  `f=${AGENT_PIDS}/"$0"; [ -f "$f" ] && kill -KILL -"$(cat "$f")" 2>/dev/null; rm -f "$f"; exit 0`,
  token,
];

/**
 * The engine's network rule for a task container (D49), keyed by its cgroup so root inside cannot
 * leave it: loopback (the proxy, the server, published ports) and DNS only, so every outbound
 * address goes through the logged proxy. Rules of containers that are gone are pruned.
 */
const EGRESS_SCRIPT = String.raw`set -eu
pid="$1"
cg="$(sed -n 's/^0:://p' "/proc/$pid/cgroup")"
[ -n "$cg" ] && [ "$cg" != "/" ] || { echo "no cgroup for $pid" >&2; exit 1; }
for t in iptables ip6tables; do
  command -v "$t" >/dev/null || { [ "$t" = ip6tables ] && continue; echo "$t is missing" >&2; exit 1; }
  "$t" -N T3-FACTORY 2>/dev/null || true
  "$t" -C OUTPUT -j T3-FACTORY 2>/dev/null || "$t" -I OUTPUT 1 -j T3-FACTORY
  # iptables prints the path quoted; read it without the quotes, or no other rule looks alive.
  "$t" -S T3-FACTORY | sed -n 's/^-A T3-FACTORY .*--path "\{0,1\}\([^ "]*\)"\{0,1\} .*/\1/p' | sort -u |
    while read -r old; do
      if [ "$old" = "$cg" ] || [ ! -d "/sys/fs/cgroup$old" ]; then
        "$t" -S T3-FACTORY | grep -F -e "--path $old " -e "--path \"$old\" " | sed 's/^-A /-D /' |
          while read -r rule; do eval "$t $rule"; done
      fi
    done
  "$t" -A T3-FACTORY -m cgroup --path "$cg" -o lo -j RETURN
  for ns in $(sed -n 's/^nameserver[[:space:]]*\([^[:space:]%]*\).*/\1/p' /etc/resolv.conf); do
    case "$ns" in *:*) [ "$t" = ip6tables ] || continue ;; *) [ "$t" = iptables ] || continue ;; esac
    "$t" -A T3-FACTORY -m cgroup --path "$cg" -d "$ns" -p udp --dport 53 -j RETURN
    "$t" -A T3-FACTORY -m cgroup --path "$cg" -d "$ns" -p tcp --dport 53 -j RETURN
  done
  "$t" -A T3-FACTORY -m cgroup --path "$cg" -j REJECT
done
`;

export const egressArgs = (image: string, pid: number): ReadonlyArray<string> => [
  "run",
  "--rm",
  "--network",
  "host",
  "--pid",
  "host",
  "--cgroupns",
  "host",
  "--cap-add",
  "NET_ADMIN",
  "--cap-add",
  "NET_RAW",
  "--user",
  "0:0",
  "--entrypoint",
  "/bin/sh",
  image,
  "-c",
  EGRESS_SCRIPT,
  "t3-egress",
  String(pid),
];

/**
 * `docker exec` that stops every agent group in the container whose token is not in `keep`: what
 * an earlier run of the server left behind, still working in the task after the server restarted.
 */
export const reapArgs = (container: string, keep: ReadonlyArray<string>): ReadonlyArray<string> => [
  "exec",
  container,
  "/bin/sh",
  "-c",
  `for f in ${AGENT_PIDS}/*; do [ -f "$f" ] || continue; t="\${f##*/}"; for k in "$@"; do [ "$k" = "$t" ] && continue 2; done; kill -KILL -"$(cat "$f")" 2>/dev/null; rm -f "$f"; done; exit 0`,
  "t3-reap",
  ...keep,
];

/**
 * `docker exec` that asks every agent group to stop and waits up to `seconds` for them to go.
 * Claude writes what a session cost only when it exits on a signal it can handle.
 */
export const endAgentsArgs = (container: string, seconds: number): ReadonlyArray<string> => [
  "exec",
  container,
  "/bin/sh",
  "-c",
  `for f in ${AGENT_PIDS}/*; do [ -f "$f" ] && kill -TERM -"$(cat "$f")" 2>/dev/null; done; i=0; while [ "$i" -lt "$0" ]; do left=0; for f in ${AGENT_PIDS}/*; do [ -f "$f" ] && kill -0 -"$(cat "$f")" 2>/dev/null && left=1; done; [ "$left" = 0 ] && exit 0; sleep 1; i=$((i+1)); done; exit 0`,
  String(seconds),
];

/** `docker exec` that forgets the pid files of a container that was stopped. */
export const clearAgentsArgs = (container: string): ReadonlyArray<string> => [
  "exec",
  container,
  "rm",
  "-rf",
  AGENT_PIDS,
];

/** The container that holds `path`, by the worktree each one was made for. */
export const containerHolding = (
  containers: ReadonlyMap<string, string>,
  path: string,
): string | undefined => {
  for (const [worktree, container] of containers) {
    if (path === worktree || path.startsWith(`${worktree}/`)) return container;
  }
  return undefined;
};

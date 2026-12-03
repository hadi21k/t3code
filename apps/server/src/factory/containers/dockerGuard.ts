// @effect-diagnostics nodeBuiltinImport:off -- a Docker API socket proxy reads, checks and relays raw HTTP and upgraded streams, and resolves real paths synchronously while checking a request.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { TASK_LABEL } from "./taskContainerCommands.ts";

/**
 * What a task's agents may ask of the instance's Docker engine (D36, D49). They keep Docker for
 * builds, tests and services, through a fixed list of routes; nothing that reaches past their own
 * task: no host namespaces, devices or kernel settings, no mounts outside their folders, and no
 * acting on containers, volumes, networks or execs another task made.
 */
export interface DockerGuardRules {
  readonly taskId: string;
  /** The task's own container, which its agents may enter but not reshape or rename. */
  readonly taskContainer: string;
  /** Folders whose contents the task may bind into a container it starts. */
  readonly bindable: ReadonlyArray<string>;
  /**
   * The path the engine would mount for a source, symbolic links followed: a link in the
   * worktree to a folder outside it is outside it.
   */
  readonly resolve?: (path: string) => string;
}

/** The real path of `path`, or of its nearest existing parent with the rest appended. */
export const realPathOf = (path: string): string => {
  const absolute = NodePath.resolve(path);
  try {
    return NodeFS.realpathSync(absolute);
  } catch {
    const parent = NodePath.dirname(absolute);
    return parent === absolute
      ? absolute
      : NodePath.join(realPathOf(parent), NodePath.basename(absolute));
  }
};

/** Who made an object, as the engine's labels say; `id` is the engine's own id for it. */
export interface Owned {
  readonly id: string;
  readonly task: string | null;
}

/** A request the guard understood, before ownership is looked up. */
export type DockerRoute =
  | { readonly kind: "open" }
  | { readonly kind: "create-container" }
  | { readonly kind: "create-volume" }
  | { readonly kind: "create-network" }
  | { readonly kind: "container"; readonly ref: string; readonly action: string }
  | { readonly kind: "exec"; readonly id: string }
  | { readonly kind: "volume"; readonly name: string }
  | { readonly kind: "network"; readonly ref: string; readonly action: string }
  | { readonly kind: "refuse"; readonly reason: string };

const refuseRoute = (reason: string): DockerRoute => ({ kind: "refuse", reason });

/** The engine's own route pattern, `/v{version:[0-9.]+}`; anything stranger is refused. */
const VERSIONED = /^\/v[0-9][0-9.]*(\/.*)$/;
const SAFE_PATH = /^\/[A-Za-z0-9._:@/-]*$/;
const NAME = "([A-Za-z0-9][A-Za-z0-9_.:@/-]*?)";
const CONTAINER_ACTIONS = new Set([
  "json",
  "logs",
  "top",
  "stats",
  "changes",
  "export",
  "archive",
  "start",
  "stop",
  "restart",
  "kill",
  "pause",
  "unpause",
  "wait",
  "resize",
  "attach",
  "exec",
  "rename",
  "update",
]);
/** Actions that would reshape or hide the task's own container. */
const TASK_CONTAINER_LOCKED = new Set(["rename", "update", "remove"]);
/** Routes that may switch to a raw stream; anything else asking to upgrade is refused. */
const UPGRADABLE = new Set(["attach", "exec-start", "session", "grpc"]);

/** The request path without its version prefix, or null when it is not a plain engine path. */
const enginePathOf = (url: string): string | null => {
  const bare = url.split("?")[0] ?? "";
  if (!SAFE_PATH.test(bare) || bare.includes("..") || bare.includes("//")) return null;
  const versioned = VERSIONED.exec(bare);
  return versioned === null ? bare : (versioned[1] ?? null);
};

const queryOf = (url: string) => new URLSearchParams(url.split("?")[1] ?? "");

/** Every engine route a task may use, by what it acts on; everything else is refused. */
export const routeOf = (method: string, url: string): DockerRoute => {
  const path = enginePathOf(url);
  if (path === null) return refuseRoute("an unusual request path");
  const is = (verb: string, pattern: RegExp) => method === verb && pattern.test(path);
  const match = (pattern: RegExp) => pattern.exec(path);
  if ((method === "GET" || method === "HEAD") && path === "/_ping") return { kind: "open" };
  if (
    method === "GET" &&
    /^\/(version|info|events|system\/df|containers\/json|images\/json|images\/search|images\/get|volumes|networks)$/.test(
      path,
    )
  ) {
    return { kind: "open" };
  }
  if (is("GET", new RegExp(`^/images/${NAME}/(json|history|get)$`))) return { kind: "open" };
  if (is("GET", new RegExp(`^/distribution/${NAME}/json$`))) return { kind: "open" };
  if (is("POST", /^\/images\/create$/)) {
    // An import from a URL makes the engine itself reach out for the task.
    return queryOf(url).has("fromSrc") ? refuseRoute("an import from a URL") : { kind: "open" };
  }
  if (is("POST", /^\/images\/(load|prune)$/)) return { kind: "open" };
  if (is("POST", new RegExp(`^/images/${NAME}/tag$`))) return { kind: "open" };
  if (is("DELETE", new RegExp(`^/images/${NAME}$`))) return { kind: "open" };
  if (is("POST", /^\/build(\/prune)?$/)) return { kind: "open" };
  if (is("POST", /^\/session$/)) return { kind: "open" };
  if (is("POST", /^\/grpc$/)) return { kind: "open" };
  if (is("POST", /^\/containers\/create$/)) {
    const name = queryOf(url).get("name") ?? "";
    return name.replace(/^\//, "").startsWith("t3-factory-")
      ? refuseRoute("a factory container's name")
      : { kind: "create-container" };
  }
  const container = match(/^\/containers\/([A-Za-z0-9][A-Za-z0-9_.-]*)(?:\/([a-z]+))?$/);
  if (container !== null) {
    const ref = container[1] ?? "";
    const action = container[2];
    if (action === undefined) {
      return method === "DELETE"
        ? { kind: "container", ref, action: "remove" }
        : refuseRoute("this container route");
    }
    if (!CONTAINER_ACTIONS.has(action)) return refuseRoute(`a container's ${action}`);
    const read = action === "json" || action === "logs" || action === "top";
    const reads = read || action === "stats" || action === "changes" || action === "export";
    if (action === "archive") {
      return method === "GET" || method === "HEAD" || method === "PUT"
        ? { kind: "container", ref, action }
        : refuseRoute("this container route");
    }
    if (reads ? method !== "GET" : method !== "POST") return refuseRoute("this container route");
    return { kind: "container", ref, action };
  }
  const exec = match(/^\/exec\/([A-Za-z0-9]+)\/(start|resize|json)$/);
  if (exec !== null) {
    const action = exec[2];
    return (action === "json") === (method === "GET")
      ? { kind: "exec", id: exec[1] ?? "" }
      : refuseRoute("this exec route");
  }
  if (is("POST", /^\/volumes\/create$/)) return { kind: "create-volume" };
  if (is("GET", new RegExp(`^/volumes/${NAME}$`))) return { kind: "open" };
  const volume = match(new RegExp(`^/volumes/${NAME}$`));
  if (volume !== null && method === "DELETE") return { kind: "volume", name: volume[1] ?? "" };
  if (is("POST", /^\/networks\/create$/)) return { kind: "create-network" };
  if (is("GET", new RegExp(`^/networks/${NAME}$`))) return { kind: "open" };
  const network = match(new RegExp(`^/networks/${NAME}(?:/(connect|disconnect))?$`));
  if (network !== null) {
    const action = network[2];
    if (action === undefined && method === "DELETE") {
      return { kind: "network", ref: network[1] ?? "", action: "remove" };
    }
    if (action !== undefined && method === "POST") {
      return { kind: "network", ref: network[1] ?? "", action };
    }
  }
  return refuseRoute("this Docker request");
};

export type DockerVerdict =
  | { readonly allow: true; readonly body?: Buffer; readonly path?: string }
  | { readonly allow: false; readonly reason: string };

const refuse = (reason: string): DockerVerdict => ({ allow: false, reason });

type Json = Record<string, unknown>;
const objectOf = (value: unknown): Json =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
const listOf = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const within = (rules: DockerGuardRules, path: string) => {
  const resolved = (rules.resolve ?? NodePath.resolve)(path);
  return rules.bindable.some((folder) => resolved === folder || resolved.startsWith(`${folder}/`));
};

const DANGEROUS_CAPS = new Set([
  "ALL",
  "SYS_ADMIN",
  "SYS_PTRACE",
  "SYS_MODULE",
  "SYS_RAWIO",
  "SYS_BOOT",
  "SYS_TIME",
  "DAC_READ_SEARCH",
  "NET_ADMIN",
  "MAC_ADMIN",
  "MAC_OVERRIDE",
  "BPF",
  "PERFMON",
  "SYSLOG",
]);

/** The task's label in place of any `t3code.` label the request carried. */
const labelled = (rules: DockerGuardRules, labels: unknown) => ({
  ...Object.fromEntries(
    Object.entries(objectOf(labels)).filter(([key]) => !key.startsWith("t3code.")),
  ),
  [TASK_LABEL]: rules.taskId,
});

/** Options of the local volume driver that lay a volume over a host path or a remote share. */
const checkVolumeOptions = (rules: DockerGuardRules, options: Json): string | null => {
  if (Object.keys(options).length === 0) return null;
  const device = options.device;
  const mountOptions = typeof options.o === "string" ? options.o : "";
  if (/(^|,)addr=/.test(mountOptions)) return "a volume on a remote share";
  if (typeof device !== "string") return null;
  if (!device.startsWith("/")) return `a volume over ${device}`;
  return within(rules, device) ? null : `a volume over ${device}`;
};

const checkCreate = (rules: DockerGuardRules, body: Json): DockerVerdict => {
  const host = objectOf(body.HostConfig);
  if (host.Privileged === true) return refuse("privileged containers");
  for (const mode of ["PidMode", "IpcMode", "UsernsMode", "UTSMode", "CgroupnsMode"] as const) {
    const value = host[mode];
    if (value === "host") return refuse(`the engine's ${mode.replace("Mode", "")} namespace`);
    if (typeof value === "string" && value.startsWith("container:")) {
      return refuse("another container's namespaces");
    }
  }
  if (typeof host.NetworkMode === "string" && host.NetworkMode.startsWith("container:")) {
    return refuse("another container's network");
  }
  if (listOf(host.Devices).length > 0 || listOf(host.DeviceRequests).length > 0) {
    return refuse("devices");
  }
  if (listOf(host.DeviceCgroupRules).length > 0) return refuse("device rules");
  if (listOf(host.VolumesFrom).length > 0) return refuse("another container's volumes");
  if (host.MaskedPaths !== undefined && host.MaskedPaths !== null) {
    return refuse("unmasked kernel paths");
  }
  if (host.ReadonlyPaths !== undefined && host.ReadonlyPaths !== null) {
    return refuse("writable kernel paths");
  }
  if (typeof host.CgroupParent === "string" && host.CgroupParent.length > 0) {
    return refuse("a cgroup of its own choosing");
  }
  if (typeof host.Runtime === "string" && host.Runtime.length > 0 && host.Runtime !== "runc") {
    return refuse(`the runtime ${host.Runtime}`);
  }
  const sysctls = Object.keys(objectOf(host.Sysctls));
  if (sysctls.some((key) => !key.startsWith("net."))) return refuse("kernel settings");
  const capped = listOf(host.CapAdd).find(
    (cap) => typeof cap === "string" && DANGEROUS_CAPS.has(cap.toUpperCase().replace(/^CAP_/, "")),
  );
  if (capped !== undefined) return refuse(`the capability ${String(capped)}`);
  if (
    listOf(host.SecurityOpt).some(
      (option) => typeof option === "string" && /unconfined|systempaths/.test(option),
    )
  ) {
    return refuse("an unconfined profile");
  }
  for (const bind of listOf(host.Binds)) {
    if (typeof bind !== "string") return refuse("an unreadable bind mount");
    const source = bind.split(":")[0] ?? "";
    // A bare name is a named volume; its options were checked when it was made.
    if (source.startsWith("/") && !within(rules, source))
      return refuse(`a bind mount of ${source}`);
  }
  for (const mount of listOf(host.Mounts)) {
    const entry = objectOf(mount);
    if (entry.Type === "bind") {
      if (typeof entry.Source !== "string" || !within(rules, entry.Source)) {
        return refuse(`a bind mount of ${String(entry.Source)}`);
      }
    } else if (entry.Type === "volume") {
      const config = objectOf(objectOf(entry.VolumeOptions).DriverConfig);
      if (typeof config.Name === "string" && config.Name !== "" && config.Name !== "local") {
        return refuse(`the volume driver ${config.Name}`);
      }
      const problem = checkVolumeOptions(rules, objectOf(config.Options));
      if (problem !== null) return refuse(problem);
    } else if (entry.Type !== "tmpfs") {
      return refuse(`a ${String(entry.Type)} mount`);
    }
  }
  return {
    allow: true,
    body: Buffer.from(JSON.stringify({ ...body, Labels: labelled(rules, body.Labels) })),
  };
};

const checkVolumeCreate = (rules: DockerGuardRules, body: Json): DockerVerdict => {
  if (typeof body.Driver === "string" && body.Driver !== "" && body.Driver !== "local") {
    return refuse(`the volume driver ${body.Driver}`);
  }
  const problem = checkVolumeOptions(rules, objectOf(body.DriverOpts));
  if (problem !== null) return refuse(problem);
  return {
    allow: true,
    body: Buffer.from(JSON.stringify({ ...body, Labels: labelled(rules, body.Labels) })),
  };
};

const checkNetworkCreate = (rules: DockerGuardRules, body: Json): DockerVerdict => {
  if (typeof body.Driver === "string" && body.Driver !== "" && body.Driver !== "bridge") {
    return refuse(`the network driver ${body.Driver}`);
  }
  return {
    allow: true,
    body: Buffer.from(JSON.stringify({ ...body, Labels: labelled(rules, body.Labels) })),
  };
};

/** What the guard knows about the objects a request names, looked up from the engine. */
export interface Ownership {
  readonly container?: Owned | null;
  readonly network?: Owned | null;
  readonly volume?: Owned | null;
  /** The container a network connect names, from its body. */
  readonly connecting?: Owned | null;
  readonly execOwned?: boolean;
}

/**
 * Whether the engine should see this request, the body and path to send on, given the route and
 * what the engine says about the objects it names.
 */
export const checkDockerRequest = (
  rules: DockerGuardRules,
  request: { readonly method: string; readonly url: string; readonly body: Buffer },
  route: DockerRoute,
  owned: Ownership,
): DockerVerdict => {
  const parse = () => {
    try {
      return objectOf(JSON.parse(request.body.toString("utf8") || "{}"));
    } catch {
      return null;
    }
  };
  const mine = (object: Owned | null | undefined) =>
    object !== null && object !== undefined && object.task === rules.taskId;
  const onId = (ref: string, id: string) => {
    const [bare, query] = request.url.split("?");
    const replaced = (bare ?? "").replace(`/${ref}`, `/${id}`);
    return query === undefined ? replaced : `${replaced}?${query}`;
  };
  switch (route.kind) {
    case "refuse":
      return refuse(route.reason);
    case "open":
      return { allow: true };
    case "create-container":
    case "create-volume":
    case "create-network": {
      const body = parse();
      if (body === null) return refuse("an unreadable request");
      return route.kind === "create-container"
        ? checkCreate(rules, body)
        : route.kind === "create-volume"
          ? checkVolumeCreate(rules, body)
          : checkNetworkCreate(rules, body);
    }
    case "container": {
      const container = owned.container;
      if (!mine(container) || container === null || container === undefined) {
        return refuse("a container another task started");
      }
      const isTaskContainer =
        container.id === rules.taskContainer || route.ref === rules.taskContainer;
      if (isTaskContainer && TASK_CONTAINER_LOCKED.has(route.action)) {
        return refuse("changing the task's own container");
      }
      // Sent on by id, so a name taken over between the check and the request names nothing else.
      return { allow: true, path: onId(route.ref, container.id) };
    }
    case "exec":
      return owned.execOwned === true ? { allow: true } : refuse("an exec another task started");
    case "volume":
      return mine(owned.volume) ? { allow: true } : refuse("a volume another task made");
    case "network": {
      const network = owned.network;
      if (!mine(network) || network === null || network === undefined) {
        return refuse("a network another task made");
      }
      if (route.action !== "remove" && !mine(owned.connecting)) {
        return refuse("a container another task started");
      }
      return { allow: true, path: onId(route.ref, network.id) };
    }
  }
};

const MAX_BODY = 1024 * 1024;

/**
 * A Docker socket for one task: every request is routed, its objects' owners are read from the
 * engine, and only then is it passed on. Upgraded connections (attach, exec, builds) pass through
 * once the engine has answered `101`; any other answer ends the connection.
 */
export const serveDockerGuard = (input: {
  readonly socket: string;
  readonly engine: string;
  readonly rules: DockerGuardRules;
}): Promise<{ readonly close: () => Promise<void> }> => {
  const ownerOfId = new Map<string, string | null>();
  const execs = new Set<string>();
  /** The engine's id and task label for an object, or null when it has none. */
  const inspect = (kind: "containers" | "networks" | "volumes", ref: string) =>
    new Promise<Owned | null>((resolve) => {
      const request = NodeHttp.request(
        {
          socketPath: input.engine,
          method: "GET",
          path: `/${kind}/${encodeURIComponent(ref)}${kind === "containers" ? "/json" : ""}`,
        },
        (answer) => {
          const chunks: Array<Buffer> = [];
          answer.on("data", (chunk: Buffer) => chunks.push(chunk));
          answer.on("end", () => {
            if (answer.statusCode !== 200) return resolve(null);
            try {
              const body = objectOf(JSON.parse(Buffer.concat(chunks).toString("utf8")));
              const labels = objectOf(
                kind === "containers" ? objectOf(body.Config).Labels : body.Labels,
              );
              const id =
                typeof body.Id === "string"
                  ? body.Id
                  : typeof body.Name === "string"
                    ? body.Name
                    : ref;
              const task = labels[TASK_LABEL];
              resolve({ id, task: typeof task === "string" ? task : null });
            } catch {
              resolve(null);
            }
          });
          answer.on("error", () => resolve(null));
        },
      );
      request.on("error", () => resolve(null));
      request.end();
    });
  const ownedContainer = async (ref: string) => {
    const found = await inspect("containers", ref);
    if (found !== null) ownerOfId.set(found.id, found.task);
    return found;
  };
  const ownership = async (route: DockerRoute, body: Buffer): Promise<Ownership> => {
    switch (route.kind) {
      case "container":
        return { container: await ownedContainer(route.ref) };
      case "exec":
        return { execOwned: execs.has(route.id) };
      case "volume":
        return { volume: await inspect("volumes", route.name) };
      case "network": {
        let connecting: Owned | null = null;
        if (route.action !== "remove") {
          try {
            const target = objectOf(JSON.parse(body.toString("utf8") || "{}")).Container;
            if (typeof target === "string") connecting = await ownedContainer(target);
          } catch {
            connecting = null;
          }
        }
        return { network: await inspect("networks", route.ref), connecting };
      }
      default:
        return {};
    }
  };
  const decide = async (method: string, url: string, body: Buffer) => {
    const route = routeOf(method, url);
    return {
      route,
      verdict: checkDockerRequest(
        input.rules,
        { method, url, body },
        route,
        await ownership(route, body),
      ),
    };
  };
  const refusal = (reason: string) =>
    JSON.stringify({ message: `Refused for this factory task: ${reason}` });
  const upgradeKind = (route: DockerRoute, url: string) => {
    const path = enginePathOf(url);
    if (route.kind === "container" && route.action === "attach") return "attach";
    if (route.kind === "exec" && path?.endsWith("/start") === true) return "exec-start";
    if (route.kind === "open" && path === "/session") return "session";
    if (route.kind === "open" && path === "/grpc") return "grpc";
    return null;
  };

  const server = NodeHttp.createServer((request, response) => {
    const method = request.method ?? "GET";
    const url = request.url ?? "/";
    const chunks: Array<Buffer> = [];
    let size = 0;
    let streaming = false;
    const route = routeOf(method, url);
    // Bodies the guard must read are small JSON; uploads (archives, images, builds) stream on.
    const readsBody =
      route.kind === "create-container" ||
      route.kind === "create-volume" ||
      route.kind === "create-network" ||
      (route.kind === "network" && route.action !== "remove");
    const forward = (verdict: DockerVerdict, body: Buffer | null) => {
      if (!verdict.allow) {
        response.writeHead(403, { "content-type": "application/json" });
        response.end(refusal(verdict.reason));
        request.resume();
        return;
      }
      const sent = verdict.body ?? body;
      const headers = { ...request.headers };
      if (sent !== null) {
        delete headers["transfer-encoding"];
        headers["content-length"] = String(sent.length);
      }
      const upstream = NodeHttp.request(
        { socketPath: input.engine, method, path: verdict.path ?? url, headers },
        (answer) => {
          const createsExec =
            route.kind === "container" && route.action === "exec" && answer.statusCode === 201;
          if (!createsExec) {
            response.writeHead(answer.statusCode ?? 502, answer.headers);
            answer.pipe(response);
            return;
          }
          // An exec this task made is its own: only it may start or read it later.
          const parts: Array<Buffer> = [];
          answer.on("data", (chunk: Buffer) => parts.push(chunk));
          answer.on("end", () => {
            const text = Buffer.concat(parts);
            try {
              const id = objectOf(JSON.parse(text.toString("utf8"))).Id;
              if (typeof id === "string") execs.add(id);
            } catch {
              // An unreadable answer gives no exec to own.
            }
            response.writeHead(answer.statusCode ?? 502, answer.headers);
            response.end(text);
          });
        },
      );
      upstream.on("error", () => response.destroy());
      response.on("close", () => upstream.destroy());
      if (sent !== null) upstream.end(sent);
      else {
        streaming = true;
        request.pipe(upstream);
      }
    };
    request.on("error", () => response.destroy());
    if (!readsBody) {
      decide(method, url, Buffer.alloc(0))
        .then(({ verdict }) => forward(verdict, null))
        .catch(() => response.destroy());
      return;
    }
    request.on("data", (chunk: Buffer) => {
      if (streaming) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        response.writeHead(413, { "content-type": "application/json" });
        response.end(refusal("a request this large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (size > MAX_BODY) return;
      const body = Buffer.concat(chunks);
      decide(method, url, body)
        .then(({ verdict }) => forward(verdict, body))
        .catch(() => response.destroy());
    });
  });

  server.on(
    "upgrade",
    (request: NodeHttp.IncomingMessage, client: NodeNet.Socket, head: Buffer) => {
      // Node drops its own listener on upgrade; an unhandled socket error would end the server.
      client.on("error", () => client.destroy());
      const method = request.method ?? "POST";
      const url = request.url ?? "/";
      const answer = (status: string, reason: string) =>
        client.end(
          `HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n${refusal(reason)}`,
        );
      decide(method, url, head)
        .then(({ route, verdict }) => {
          if (!verdict.allow) return answer("403 Forbidden", verdict.reason);
          if (!UPGRADABLE.has(upgradeKind(route, url) ?? "")) {
            return answer("403 Forbidden", "switching this request to a stream");
          }
          const upstream = NodeNet.connect(input.engine);
          upstream.on("error", () => {
            upstream.destroy();
            client.destroy();
          });
          client.on("close", () => upstream.destroy());
          upstream.on("connect", () => {
            const lines = [`${method} ${verdict.path ?? url} HTTP/1.1`];
            for (let i = 0; i < request.rawHeaders.length; i += 2) {
              lines.push(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`);
            }
            upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
            if (head.length > 0) upstream.write(head);
            // Only an engine that switched protocols gets a raw stream; anything else would let
            // the client send further requests on this connection unchecked.
            let seen = Buffer.alloc(0);
            const onHead = (chunk: Buffer) => {
              seen = Buffer.concat([seen, chunk]);
              const end = seen.indexOf("\r\n\r\n");
              if (end < 0) {
                if (seen.length > 16 * 1024) {
                  upstream.destroy();
                  client.destroy();
                }
                return;
              }
              upstream.off("data", onHead);
              const headText = seen.subarray(0, end).toString("latin1");
              const status = /^HTTP\/1\.[01] (\d{3})/.exec(headText)?.[1];
              if (status === "101") {
                client.write(seen);
                upstream.pipe(client);
                client.pipe(upstream);
                return;
              }
              // Not switched: relay the answer, then close both, reading nothing more from the client.
              const length = Number(/\r\ncontent-length: *(\d+)/i.exec(headText)?.[1] ?? "0");
              let body = seen.subarray(end + 4);
              const finish = () => {
                client.end(Buffer.concat([seen.subarray(0, end + 4), body.subarray(0, length)]));
                upstream.destroy();
              };
              if (body.length >= length) return finish();
              upstream.on("data", (chunk: Buffer) => {
                body = Buffer.concat([body, chunk]);
                if (body.length >= length) finish();
              });
              upstream.on("end", finish);
            };
            upstream.on("data", onHead);
          });
        })
        .catch(() => client.destroy());
    },
  );

  return new Promise((resolve, reject) => {
    NodeFS.mkdirSync(NodePath.dirname(input.socket), { recursive: true });
    NodeFS.rmSync(input.socket, { force: true });
    server.once("error", reject);
    server.listen(input.socket, () => {
      server.off("error", reject);
      server.on("error", () => undefined);
      resolve({
        close: () =>
          new Promise((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
};

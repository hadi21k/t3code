// @effect-diagnostics nodeBuiltinImport:off -- a Docker API socket proxy reads, checks and relays raw HTTP and upgraded streams, and resolves real paths synchronously while checking a request.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { TASK_LABEL } from "./taskContainerCommands.ts";

/**
 * What a task's agents may ask of the instance's Docker engine (D36, D49). They keep Docker, but
 * nothing that reaches past their own task: no host namespaces or devices, no bind mounts outside
 * their worktree, and no entering or copying out of containers another task started.
 */
export interface DockerGuardRules {
  readonly taskId: string;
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

export type DockerVerdict =
  | { readonly allow: true; readonly body?: Buffer }
  | { readonly allow: false; readonly reason: string };

const VERSIONED = /^\/v\d+(?:\.\d+)?(\/.*)$/;
/** Engine routes that act on one container and could read or change what it holds. */
const CONTAINER_ROUTE =
  /^\/containers\/([^/]+)\/(exec|archive|export|attach|commit|copy|logs|update|resize|start|restart|kill|stop|pause|unpause|rename|wait)(?:\/|$)/;
const DANGEROUS_CAPS = new Set([
  "ALL",
  "SYS_ADMIN",
  "SYS_PTRACE",
  "SYS_MODULE",
  "SYS_RAWIO",
  "SYS_BOOT",
  "DAC_READ_SEARCH",
  "NET_ADMIN",
  "MAC_ADMIN",
  "BPF",
  "PERFMON",
]);

const pathOf = (url: string) => {
  const bare = url.split("?")[0] ?? "";
  return VERSIONED.exec(bare)?.[1] ?? bare;
};

const within = (rules: DockerGuardRules, path: string) => {
  const resolved = (rules.resolve ?? NodePath.resolve)(path);
  return rules.bindable.some((folder) => resolved === folder || resolved.startsWith(`${folder}/`));
};

const refuse = (reason: string): DockerVerdict => ({ allow: false, reason });

type Json = Record<string, unknown>;
const objectOf = (value: unknown): Json =>
  value !== null && typeof value === "object" ? (value as Json) : {};

/** The host-side sources a container create asks to bind, from `Binds` and `Mounts`. */
const bindSources = (host: Json): ReadonlyArray<string> => {
  const binds = Array.isArray(host.Binds) ? host.Binds : [];
  const mounts = Array.isArray(host.Mounts) ? host.Mounts : [];
  return [
    ...binds.flatMap((bind) => {
      if (typeof bind !== "string") return [];
      const source = bind.split(":")[0] ?? "";
      // A bare name is a named volume, checked when the volume is made.
      return source.startsWith("/") ? [source] : [];
    }),
    ...mounts.flatMap((mount) => {
      const entry = objectOf(mount);
      return entry.Type === "bind" && typeof entry.Source === "string" ? [entry.Source] : [];
    }),
  ];
};

const checkCreate = (rules: DockerGuardRules, body: Json): DockerVerdict => {
  const host = objectOf(body.HostConfig);
  if (host.Privileged === true) return refuse("privileged containers");
  for (const mode of ["PidMode", "IpcMode", "UsernsMode", "UTSMode", "CgroupnsMode"] as const) {
    if (host[mode] === "host") return refuse(`the engine's ${mode.replace("Mode", "")} namespace`);
  }
  if (typeof host.PidMode === "string" && host.PidMode.startsWith("container:")) {
    return refuse("another container's processes");
  }
  if (Array.isArray(host.Devices) && host.Devices.length > 0) return refuse("devices");
  if (Array.isArray(host.DeviceRequests) && host.DeviceRequests.length > 0) {
    return refuse("devices");
  }
  if (Array.isArray(host.VolumesFrom) && host.VolumesFrom.length > 0) {
    return refuse("another container's volumes");
  }
  const caps = Array.isArray(host.CapAdd) ? host.CapAdd : [];
  const capped = caps.find(
    (cap) => typeof cap === "string" && DANGEROUS_CAPS.has(cap.toUpperCase().replace(/^CAP_/, "")),
  );
  if (capped !== undefined) return refuse(`the capability ${String(capped)}`);
  const security = Array.isArray(host.SecurityOpt) ? host.SecurityOpt : [];
  if (security.some((option) => typeof option === "string" && option.includes("unconfined"))) {
    return refuse("an unconfined profile");
  }
  for (const source of bindSources(host)) {
    if (!within(rules, source)) return refuse(`a bind mount of ${source}`);
  }
  // Labelled as the task's, so only this task can enter or copy out of it later.
  const labels = { ...objectOf(body.Labels), [TASK_LABEL]: rules.taskId };
  return { allow: true, body: Buffer.from(JSON.stringify({ ...body, Labels: labels })) };
};

const checkVolume = (rules: DockerGuardRules, body: Json): DockerVerdict => {
  const options = objectOf(body.DriverOpts);
  const device = options.device;
  if (typeof device === "string" && device.startsWith("/") && !within(rules, device)) {
    return refuse(`a volume over ${device}`);
  }
  return { allow: true };
};

/**
 * Whether the engine should see this request, and its body as sent on. `owner` answers which task
 * started a container (its label), or null when none did.
 */
export const checkDockerRequest = (
  rules: DockerGuardRules,
  request: { readonly method: string; readonly url: string; readonly body: Buffer },
  owner: (container: string) => string | null,
): DockerVerdict => {
  const path = pathOf(request.url);
  if (path.startsWith("/plugins") || path.startsWith("/swarm") || path.startsWith("/secrets")) {
    return refuse("plugins and swarm");
  }
  const parse = () => {
    try {
      return objectOf(JSON.parse(request.body.toString("utf8") || "{}"));
    } catch {
      return null;
    }
  };
  if (request.method === "POST" && path === "/containers/create") {
    const body = parse();
    return body === null ? refuse("an unreadable request") : checkCreate(rules, body);
  }
  if (request.method === "POST" && path === "/volumes/create") {
    const body = parse();
    return body === null ? refuse("an unreadable request") : checkVolume(rules, body);
  }
  const acting = CONTAINER_ROUTE.exec(path);
  if (acting !== null) {
    const container = decodeURIComponent(acting[1] ?? "");
    if (owner(container) !== rules.taskId) return refuse("a container another task started");
  }
  if (request.method === "DELETE" && /^\/containers\/[^/]+$/.test(path)) {
    const container = decodeURIComponent(path.split("/")[2] ?? "");
    if (owner(container) !== rules.taskId) return refuse("a container another task started");
  }
  return { allow: true };
};

/** Engine routes whose request body the guard reads before passing them on. */
const readsBody = (method: string, url: string) => {
  const path = pathOf(url);
  return method === "POST" && (path === "/containers/create" || path === "/volumes/create");
};

/**
 * A Docker socket for one task: every request is checked, then passed to the engine's socket.
 * Streams (attach, exec, logs) and upgraded connections pass through once their request is allowed.
 */
export const serveDockerGuard = (input: {
  readonly socket: string;
  readonly engine: string;
  readonly rules: DockerGuardRules;
  /** Which task started a container, from the engine; null for none. */
  readonly owner: (container: string) => Promise<string | null>;
}): Promise<{ readonly close: () => Promise<void> }> => {
  const owners = new Map<string, string | null>();
  const ownerOf = async (container: string) => {
    if (!owners.has(container)) owners.set(container, await input.owner(container));
    return owners.get(container) ?? null;
  };
  const decide = async (method: string, url: string, body: Buffer) => {
    const acting = CONTAINER_ROUTE.exec(pathOf(url)) ?? /^\/containers\/([^/]+)$/.exec(pathOf(url));
    if (acting !== null) await ownerOf(decodeURIComponent(acting[1] ?? ""));
    return checkDockerRequest(input.rules, { method, url, body }, (container) =>
      owners.has(container) ? (owners.get(container) ?? null) : null,
    );
  };
  const denied = (response: NodeHttp.ServerResponse, reason: string) => {
    response.writeHead(403, { "content-type": "application/json" });
    response.end(JSON.stringify({ message: `Refused for this factory task: ${reason}` }));
  };
  const server = NodeHttp.createServer((request, response) => {
    const method = request.method ?? "GET";
    const url = request.url ?? "/";
    const forward = (verdict: DockerVerdict, body: Buffer | null) => {
      if (!verdict.allow) return denied(response, verdict.reason);
      const sent = verdict.body ?? body;
      const headers = { ...request.headers };
      if (sent !== null) {
        delete headers["transfer-encoding"];
        headers["content-length"] = String(sent.length);
      }
      const upstream = NodeHttp.request(
        { socketPath: input.engine, method, path: url, headers },
        (answer) => {
          // A container this task made through the guard is its own from here on.
          if (
            method === "POST" &&
            pathOf(url) === "/containers/create" &&
            answer.statusCode === 201
          ) {
            owners.clear();
          }
          response.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(response);
        },
      );
      upstream.on("error", () => response.destroy());
      response.on("close", () => upstream.destroy());
      if (sent !== null) upstream.end(sent);
      else request.pipe(upstream);
    };
    if (readsBody(method, url)) {
      const chunks: Array<Buffer> = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks);
        void decide(method, url, body).then((verdict) => forward(verdict, body));
      });
      return;
    }
    void decide(method, url, Buffer.alloc(0)).then((verdict) => forward(verdict, null));
  });
  // `docker exec` and `docker attach` switch the connection to a raw stream after their request.
  server.on(
    "upgrade",
    (request: NodeHttp.IncomingMessage, client: NodeNet.Socket, head: Buffer) => {
      const method = request.method ?? "POST";
      const url = request.url ?? "/";
      void decide(method, url, Buffer.alloc(0)).then((verdict) => {
        if (!verdict.allow) {
          client.end(
            `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n${JSON.stringify({ message: `Refused for this factory task: ${verdict.reason}` })}`,
          );
          return;
        }
        const upstream = NodeNet.connect(input.engine, () => {
          const lines = [`${method} ${url} HTTP/1.1`];
          for (let i = 0; i < request.rawHeaders.length; i += 2) {
            lines.push(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`);
          }
          upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
          if (head.length > 0) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
      });
    },
  );
  return new Promise((resolve, reject) => {
    NodeFS.mkdirSync(NodePath.dirname(input.socket), { recursive: true });
    NodeFS.rmSync(input.socket, { force: true });
    server.once("error", reject);
    server.listen(input.socket, () => {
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

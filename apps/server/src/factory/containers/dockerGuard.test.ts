// @effect-diagnostics nodeBuiltinImport:off -- the guard is driven over real unix sockets.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import {
  checkDockerRequest,
  type DockerGuardRules,
  type Ownership,
  routeOf,
  serveDockerGuard,
} from "./dockerGuard.ts";

const rules: DockerGuardRules = {
  taskId: "task-1",
  taskContainer: "t3-factory-task-1",
  taskImage: "registry.example/t3code-server:sha-1",
  bindable: ["/data/t3/worktrees/shop/sh-1", "/data/t3/factory/tasks/task-1"],
  // A link inside the worktree that points at the database folder.
  resolve: (path) =>
    NodePath.resolve(path).replace("/data/t3/worktrees/shop/sh-1/db-link", "/data/t3/userdata"),
};

const mine = { id: "a1b2", name: "/db", task: "task-1" };
const theirs = { id: "c3d4", name: "/db", task: "task-2" };

const check = (method: string, url: string, body: unknown = undefined, owned: Ownership = {}) =>
  checkDockerRequest(
    rules,
    { method, url, body: Buffer.from(body === undefined ? "" : JSON.stringify(body)) },
    routeOf(method, url),
    owned,
  );

const create = (
  hostConfig: Record<string, unknown>,
  extra: Record<string, unknown> = {},
  url = "/v1.47/containers/create?name=db",
) => check("POST", url, { Image: "postgres:16", HostConfig: hostConfig, ...extra });

const reasonOf = (verdict: ReturnType<typeof checkDockerRequest>) =>
  verdict.allow ? null : verdict.reason;

describe("a task's Docker socket", () => {
  it("lets the task start a service with its own files, labelled as the task's", () => {
    const verdict = create(
      { Binds: ["/data/t3/worktrees/shop/sh-1/fixtures:/fixtures:ro", "pgdata:/var/lib/pg"] },
      { Labels: { app: "db", "t3code.factory.worktree": "/" } },
    );
    assert.isTrue(verdict.allow);
    const sent =
      verdict.allow && verdict.body !== undefined ? JSON.parse(verdict.body.toString()) : {};
    // The factory's own labels are set by the guard alone.
    assert.deepStrictEqual(sent.Labels, { app: "db", "t3code.factory.task": "task-1" });
  });

  it("refuses a mount of another task's worktree or the server's data, however it is spelled", () => {
    assert.include(
      reasonOf(create({ Binds: ["/data/t3/worktrees/shop/sh-2:/other"] })) ?? "",
      "/data/t3/worktrees/shop/sh-2",
    );
    assert.isFalse(
      create({ Mounts: [{ Type: "bind", Source: "/data/t3/userdata", Target: "/db" }] }).allow,
    );
    assert.isFalse(create({ Binds: ["/data/t3/worktrees/shop/sh-1/db-link:/db"] }).allow);
    assert.isFalse(create({ Binds: ["/data/t3/worktrees/shop/sh-1/../sh-2:/x"] }).allow);
    // An inline volume laid over a host folder never passes through the volume route.
    const inline = (device: string) => ({
      Mounts: [
        {
          Type: "volume",
          Target: "/x",
          VolumeOptions: {
            DriverConfig: { Name: "local", Options: { type: "none", o: "bind", device } },
          },
        },
      ],
    });
    assert.isFalse(create(inline("/data")).allow);
    assert.isFalse(create(inline("data/t3/userdata")).allow);
    assert.isTrue(create(inline("/data/t3/factory/tasks/task-1/cache")).allow);
    // Any version spelling the engine accepts is read as the same route.
    assert.isFalse(create({ Privileged: true }, {}, "/v1.47.1/containers/create").allow);
  });

  it("refuses what reaches past any container", () => {
    assert.isFalse(create({ Privileged: true }).allow);
    assert.isFalse(create({ PidMode: "host" }).allow);
    assert.isFalse(create({ PidMode: "container:theirs" }).allow);
    assert.isFalse(create({ NetworkMode: "container:theirs" }).allow);
    assert.isFalse(create({ CapAdd: ["SYS_ADMIN"] }).allow);
    assert.isFalse(create({ CapAdd: ["CAP_DAC_READ_SEARCH"] }).allow);
    assert.isFalse(create({ Devices: [{ PathOnHost: "/dev/sda" }] }).allow);
    assert.isFalse(create({ VolumesFrom: ["theirs"] }).allow);
    assert.isFalse(create({ SecurityOpt: ["systempaths=unconfined"] }).allow);
    assert.isFalse(create({ MaskedPaths: [], ReadonlyPaths: [] }).allow);
    assert.isFalse(create({ Sysctls: { "kernel.core_pattern": "|/x" } }).allow);
    assert.isFalse(create({ CgroupParent: "/" }).allow);
    assert.isTrue(
      create({ CapAdd: ["NET_BIND_SERVICE"], Sysctls: { "net.core.somaxconn": "1024" } }).allow,
    );
    assert.isFalse(check("POST", "/containers/create?name=t3-factory-task-2", {}).allow);
  });

  it("refuses volumes and networks laid over the engine's or the machine's", () => {
    assert.isFalse(
      check("POST", "/volumes/create", {
        Name: "v",
        DriverOpts: { type: "none", o: "bind", device: "/var/run/t3-docker" },
      }).allow,
    );
    assert.isFalse(
      check("POST", "/volumes/create", { Name: "v", DriverOpts: { o: "addr=10.0.0.1" } }).allow,
    );
    assert.isTrue(check("POST", "/volumes/create", { Name: "cache" }).allow);
    assert.isFalse(check("POST", "/networks/create", { Name: "n", Driver: "macvlan" }).allow);
    assert.isTrue(check("POST", "/networks/create", { Name: "n" }).allow);
  });

  it("acts on the task's own containers, execs, volumes and networks only, by id", () => {
    const own = check("POST", "/v1.47/containers/db/exec", { Cmd: ["sh"] }, { container: mine });
    assert.isTrue(own.allow);
    assert.strictEqual(own.allow ? own.path : null, "/v1.47/containers/a1b2/exec");
    assert.isFalse(check("POST", "/containers/db/exec", {}, { container: theirs }).allow);
    assert.isFalse(
      check("GET", "/containers/db/archive?path=/data", {}, { container: theirs }).allow,
    );
    assert.isFalse(check("GET", "/containers/db/logs", {}, { container: null }).allow);
    assert.isFalse(check("DELETE", "/containers/db", {}, { container: theirs }).allow);
    assert.isTrue(check("POST", "/exec/e1/start", {}, { execOwned: true }).allow);
    assert.isFalse(check("POST", "/exec/e9/start", {}, { execOwned: false }).allow);
    assert.isFalse(check("DELETE", "/volumes/pgdata", {}, { volume: theirs }).allow);
    assert.isFalse(
      check(
        "POST",
        "/networks/n1/connect",
        { Container: "db" },
        { network: mine, connecting: theirs },
      ).allow,
    );
  });

  it("keeps the task's own container as it was made, by its name or its id", () => {
    const owned = { container: { id: "9f8e7d", name: "/t3-factory-task-1", task: "task-1" } };
    assert.isTrue(check("POST", "/containers/t3-factory-task-1/exec", {}, owned).allow);
    for (const ref of ["t3-factory-task-1", "9f8e7d"]) {
      for (const action of ["update", "rename", "restart", "stop", "kill", "start"]) {
        assert.isFalse(check("POST", `/containers/${ref}/${action}`, {}, owned).allow, action);
      }
      assert.isFalse(check("DELETE", `/containers/${ref}`, {}, owned).allow);
    }
    // Nothing else of the task's may take a factory container's name either.
    assert.isFalse(
      check("POST", "/containers/db/rename?name=t3-factory-task-2", {}, { container: mine }).allow,
    );
  });

  it("reads the fields it checks in the case the engine would honour", () => {
    // The engine matches field names in any case: a spelling the guard does not read is refused.
    assert.isFalse(
      check("POST", "/containers/create", {
        Image: "alpine",
        hostconfig: { Privileged: true, Binds: ["/:/host"] },
      }).allow,
    );
    assert.isFalse(
      check("POST", "/containers/create", {
        Image: "alpine",
        HostConfig: { privileged: true },
      }).allow,
    );
    assert.isFalse(
      check(
        "POST",
        "/networks/n1/connect",
        { Container: "db", container: "theirs" },
        { network: mine, connecting: mine },
      ).allow,
    );
    // Letters the engine folds into ASCII (`ſ` is `s`) are no way around it either.
    assert.isFalse(
      check("POST", "/containers/create", {
        Image: "alpine",
        Hoſtconfig: { Privileged: true },
      }).allow,
    );
  });

  it("refuses a privileged exec, and names of another task's in a new container", () => {
    assert.isFalse(
      check("POST", "/containers/db/exec", { Cmd: ["sh"], Privileged: true }, { container: mine })
        .allow,
    );
    const volumes = new Map([
      ["mine", mine],
      ["theirs", theirs],
      ["fresh", null],
    ]);
    const named = (hostConfig: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      check(
        "POST",
        "/containers/create",
        { Image: "postgres", HostConfig: hostConfig, ...extra },
        {
          volumes,
          networks: new Map([
            ["net-mine", mine],
            ["net-theirs", theirs],
          ]),
          containers: new Map([
            ["db-mine", mine],
            ["db-theirs", theirs],
          ]),
        },
      ).allow;
    assert.isTrue(named({ Binds: ["mine:/x", "fresh:/y"], NetworkMode: "net-mine" }));
    assert.isFalse(named({ Binds: ["theirs:/x"] }));
    assert.isFalse(named({ Mounts: [{ Type: "volume", Source: "theirs", Target: "/x" }] }));
    assert.isFalse(named({ NetworkMode: "net-theirs" }));
    assert.isFalse(named({}, { NetworkingConfig: { EndpointsConfig: { "net-theirs": {} } } }));
    assert.isFalse(named({ Links: ["db-theirs:db"] }));
    assert.isTrue(named({ NetworkMode: "container:db-mine" }));
    assert.isFalse(named({ NetworkMode: "container:db-theirs" }));
    assert.isFalse(
      check("POST", "/networks/create", {
        Name: "n",
        Options: { "com.docker.network.bridge.name": "br-other" },
      }).allow,
    );
    // Ordinary Compose driver options stay open.
    assert.isTrue(
      check("POST", "/networks/create", {
        Name: "n",
        Options: { "com.docker.network.driver.mtu": "1400" },
      }).allow,
    );
  });

  it("leaves the task containers' image alone", () => {
    assert.isFalse(
      check("POST", "/images/evil/tag?repo=registry.example/t3code-server&tag=sha-1").allow,
    );
    assert.isFalse(check("POST", "/build?t=registry.example/t3code-server:sha-1").allow);
    assert.isFalse(check("DELETE", "/images/registry.example/t3code-server:sha-1").allow);
    assert.isFalse(check("POST", "/images/load").allow);
    assert.isTrue(check("POST", "/images/app/tag?repo=app&tag=v2").allow);
    assert.isTrue(check("POST", "/build?t=app:dev").allow);
  });

  it("refuses every route it does not know, and odd spellings of the ones it does", () => {
    for (const [method, url] of [
      ["POST", "/v1.47/containers/../containers/create"],
      ["POST", "/containers//create"],
      ["POST", "/containers/prune"],
      ["POST", "/volumes/prune"],
      ["POST", "/plugins/pull"],
      ["POST", "/swarm/init"],
      ["POST", "/images/create?fromSrc=http://example.com/x.tar"],
      ["POST", "/images/alpine/push"],
      ["POST", "/containers/db/commit"],
    ] as const) {
      assert.isFalse(check(method, url, {}, { container: mine }).allow, `${method} ${url}`);
    }
    for (const [method, url] of [
      ["GET", "/_ping"],
      ["GET", "/v1.47/containers/json?all=1"],
      ["POST", "/v1.47/images/create?fromImage=postgres&tag=16"],
      ["POST", "/v1.47/build?t=app"],
    ] as const) {
      assert.isTrue(check(method, url).allow, `${method} ${url}`);
    }
  });
});

describe("the guard's socket", () => {
  it("passes on an answer's headers at once, as `docker run` waits on them to start", async () => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-guard-"));
    const engineSocket = NodePath.join(folder, "engine.sock");
    const guardSocket = NodePath.join(folder, "guard.sock");
    let release = () => {};
    const engine = NodeHttp.createServer((_request, response) => {
      // The engine's wait: headers now, the exit code only when the container exits.
      response.writeHead(200, { "content-type": "application/json" });
      response.flushHeaders();
      release = () => response.end('{"StatusCode":0}');
    });
    await new Promise<void>((resolve) => engine.listen(engineSocket, resolve));
    const guard = await serveDockerGuard({ socket: guardSocket, engine: engineSocket, rules });
    try {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const request = NodeHttp.request(
          { socketPath: guardSocket, method: "GET", path: "/v1.47/version" },
          (answer) => resolve(answer.statusCode),
        );
        request.on("error", reject);
        request.end();
      });
      assert.strictEqual(status, 200);
    } finally {
      release();
      await guard.close();
      await new Promise((resolve) => engine.close(resolve));
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }
  });

  it("never passes on a request smuggled behind an upgrade the guard did not allow", async () => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-guard-"));
    const engineSocket = NodePath.join(folder, "engine.sock");
    const guardSocket = NodePath.join(folder, "guard.sock");
    const seen: Array<string> = [];
    const engine = NodeHttp.createServer((request, response) => {
      seen.push(`${request.method} ${request.url}`);
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("OK");
    });
    await new Promise<void>((resolve) => engine.listen(engineSocket, resolve));
    const guard = await serveDockerGuard({ socket: guardSocket, engine: engineSocket, rules });
    try {
      const reply = await new Promise<string>((resolve) => {
        const socket = NodeNet.connect(guardSocket, () => {
          socket.write(
            "GET /_ping HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n" +
              'POST /containers/create HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: 34\r\n\r\n{"HostConfig":{"Privileged":true}}',
          );
        });
        let text = "";
        socket.on("data", (chunk) => (text += chunk.toString()));
        socket.on("close", () => resolve(text));
        socket.on("error", () => resolve(text));
      });
      assert.match(reply, /^HTTP\/1\.1 403/);
      assert.deepStrictEqual(seen, []);
    } finally {
      await guard.close();
      await new Promise((resolve) => engine.close(resolve));
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }
  });
});

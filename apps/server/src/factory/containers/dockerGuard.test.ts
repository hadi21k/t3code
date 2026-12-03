// @effect-diagnostics nodeBuiltinImport:off -- paths are normalised as the guard's resolver does.
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { checkDockerRequest, type DockerGuardRules } from "./dockerGuard.ts";

const rules: DockerGuardRules = {
  taskId: "task-1",
  bindable: ["/data/t3/worktrees/shop/sh-1", "/data/t3/factory/tasks/task-1"],
  // A link inside the worktree that points at the database folder.
  resolve: (path) =>
    NodePath.resolve(path).replace("/data/t3/worktrees/shop/sh-1/db-link", "/data/t3/userdata"),
};

const owners: Record<string, string> = { mine: "task-1", theirs: "task-2" };
const ownerOf = (container: string) => owners[container] ?? null;

const create = (hostConfig: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  checkDockerRequest(
    rules,
    {
      method: "POST",
      url: "/v1.47/containers/create?name=db",
      body: Buffer.from(JSON.stringify({ Image: "postgres:16", HostConfig: hostConfig, ...extra })),
    },
    ownerOf,
  );

const reasonOf = (verdict: ReturnType<typeof checkDockerRequest>) =>
  verdict.allow ? null : verdict.reason;

describe("a task's Docker socket", () => {
  it("lets the task start a service with its own files and labels it as the task's", () => {
    const verdict = create(
      { Binds: ["/data/t3/worktrees/shop/sh-1/fixtures:/fixtures:ro", "pgdata:/var/lib/pg"] },
      { Labels: { app: "db" } },
    );
    assert.isTrue(verdict.allow);
    const sent =
      verdict.allow && verdict.body !== undefined ? JSON.parse(verdict.body.toString()) : {};
    assert.deepStrictEqual(sent.Labels, { app: "db", "t3code.factory.task": "task-1" });
  });

  it("refuses a bind mount of another task's worktree or the server's database", () => {
    assert.include(
      reasonOf(create({ Binds: ["/data/t3/worktrees/shop/sh-2:/other"] })) ?? "",
      "/data/t3/worktrees/shop/sh-2",
    );
    assert.include(
      reasonOf(
        create({ Mounts: [{ Type: "bind", Source: "/data/t3/userdata", Target: "/db" }] }),
      ) ?? "",
      "/data/t3/userdata",
    );
    // A link in the worktree is followed to where it really points.
    assert.isFalse(create({ Binds: ["/data/t3/worktrees/shop/sh-1/db-link:/db"] }).allow);
    assert.isFalse(create({ Binds: ["/data/t3/worktrees/shop/sh-1/../sh-2:/x"] }).allow);
  });

  it("refuses what reaches past any container: privileges, host namespaces, devices", () => {
    assert.isFalse(create({ Privileged: true }).allow);
    assert.isFalse(create({ PidMode: "host" }).allow);
    assert.isFalse(create({ PidMode: "container:theirs" }).allow);
    assert.isFalse(create({ CapAdd: ["SYS_ADMIN"] }).allow);
    assert.isFalse(create({ CapAdd: ["CAP_DAC_READ_SEARCH"] }).allow);
    assert.isFalse(create({ Devices: [{ PathOnHost: "/dev/sda" }] }).allow);
    assert.isFalse(create({ VolumesFrom: ["theirs"] }).allow);
    assert.isFalse(create({ SecurityOpt: ["apparmor=unconfined"] }).allow);
    assert.isTrue(create({ CapAdd: ["NET_BIND_SERVICE"] }).allow);
  });

  it("refuses a volume laid over a folder outside the task", () => {
    const volume = (device: string) =>
      checkDockerRequest(
        rules,
        {
          method: "POST",
          url: "/volumes/create",
          body: Buffer.from(
            JSON.stringify({ Name: "v", DriverOpts: { type: "none", o: "bind", device } }),
          ),
        },
        ownerOf,
      );
    assert.isFalse(volume("/data/t3/userdata").allow);
    assert.isTrue(volume("/data/t3/factory/tasks/task-1/cache").allow);
  });

  it("enters and copies out of the task's own containers only", () => {
    const act = (method: string, url: string) =>
      checkDockerRequest(rules, { method, url, body: Buffer.alloc(0) }, ownerOf).allow;
    assert.isTrue(act("POST", "/v1.47/containers/mine/exec"));
    assert.isFalse(act("POST", "/v1.47/containers/theirs/exec"));
    assert.isFalse(act("GET", "/containers/theirs/archive?path=/data"));
    assert.isFalse(act("GET", "/containers/theirs/logs"));
    assert.isFalse(act("DELETE", "/containers/theirs"));
    assert.isFalse(act("POST", "/containers/unlabelled/attach"));
    // Reading what runs, pulling and building stay open.
    assert.isTrue(act("GET", "/v1.47/containers/json"));
    assert.isTrue(act("POST", "/images/create?fromImage=postgres"));
    assert.isFalse(act("POST", "/plugins/pull"));
  });
});

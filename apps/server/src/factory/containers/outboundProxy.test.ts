// @effect-diagnostics nodeBuiltinImport:off -- the proxy is driven with real sockets.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { assert, describe, it } from "@effect/vitest";

import {
  allowListAdmits,
  type OutboundAttempt,
  type OutboundPolicy,
  serveOutboundProxy,
} from "./outboundProxy.ts";

describe("the allow-list", () => {
  it("admits a listed host, a domain's names, and a port only where one is named", () => {
    const list = ["registry.npmjs.org", "*.github.com", "example.com:8443"];
    assert.isTrue(allowListAdmits(list, "registry.npmjs.org", 443));
    assert.isTrue(allowListAdmits(list, "api.github.com", 443));
    assert.isTrue(allowListAdmits(list, "github.com", 22));
    assert.isTrue(allowListAdmits(list, "example.com", 8443));
    assert.isFalse(allowListAdmits(list, "example.com", 443));
    assert.isFalse(allowListAdmits(list, "evilgithub.com", 443));
    assert.isFalse(allowListAdmits(list, "npmjs.org", 443));
    assert.isFalse(allowListAdmits([], "registry.npmjs.org", 443));
  });
});

/** Sends `CONNECT host:port` through the proxy and returns its status line. */
const connect = (proxyPort: number, target: string, token: string | null) =>
  new Promise<string>((resolve, reject) => {
    const socket = NodeNet.connect(proxyPort, "127.0.0.1", () => {
      const auth =
        token === null
          ? ""
          : `Proxy-Authorization: Basic ${Buffer.from(`t3-task:${token}`).toString("base64")}\r\n`;
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`);
    });
    socket.once("data", (data) => {
      resolve(data.toString().split("\r\n")[0] ?? "");
      socket.destroy();
    });
    socket.once("error", reject);
  });

describe("the outbound proxy", () => {
  it("logs each address a task reaches and, with the allow-list on, refuses and logs the rest", async () => {
    const target = NodeHttp.createServer((_request, response) => response.end("ok"));
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const targetPort = (target.address() as NodeNet.AddressInfo).port;
    const attempts: Array<OutboundAttempt> = [];
    let policy: OutboundPolicy = { allowListEnabled: false, allowList: [] };
    const proxy = await serveOutboundProxy({
      identify: (token) =>
        token === "build-token"
          ? { taskId: "task-1", runId: "run-1", stage: "build", kind: "agent" }
          : null,
      policy: () => policy,
      record: (attempt) => attempts.push(attempt),
    });
    try {
      assert.strictEqual(
        await connect(proxy.port, `127.0.0.1:${targetPort}`, "build-token"),
        "HTTP/1.1 200 Connection Established",
      );
      // A process that is not a task's, or names no task, gets nothing and is not logged.
      assert.match(await connect(proxy.port, `127.0.0.1:${targetPort}`, null), /^HTTP\/1.1 407/);
      assert.match(
        await connect(proxy.port, `127.0.0.1:${targetPort}`, "stolen"),
        /^HTTP\/1.1 407/,
      );
      policy = { allowListEnabled: true, allowList: ["registry.npmjs.org"] };
      assert.match(
        await connect(proxy.port, `127.0.0.1:${targetPort}`, "build-token"),
        /^HTTP\/1.1 403/,
      );
      policy = { allowListEnabled: true, allowList: ["127.0.0.1"] };
      assert.strictEqual(
        await connect(proxy.port, `127.0.0.1:${targetPort}`, "build-token"),
        "HTTP/1.1 200 Connection Established",
      );
      assert.deepStrictEqual(
        attempts.map((attempt) => [attempt.stage, attempt.host, attempt.port, attempt.blocked]),
        [
          ["build", "127.0.0.1", targetPort, false],
          ["build", "127.0.0.1", targetPort, true],
          ["build", "127.0.0.1", targetPort, false],
        ],
      );
    } finally {
      await proxy.close();
      await new Promise((resolve) => target.close(resolve));
    }
  });
});

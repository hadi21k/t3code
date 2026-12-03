// @effect-diagnostics nodeBuiltinImport:off -- a forward proxy answers CONNECT and relays raw sockets, which Effect's HTTP client and server do not offer.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

/** What a process works for in a run, as the run record names its steps' kinds. */
export type OutboundKind = "agent" | "coordinator" | "fixer" | "check" | "baseline";

/** Who a proxy token stands for: one stage of one task's run. */
export interface OutboundOwner {
  readonly taskId: string;
  readonly runId: string;
  /** The stage's name; the check's name for a check. */
  readonly stage: string;
  readonly kind: OutboundKind;
}

export interface OutboundAttempt extends OutboundOwner {
  readonly host: string;
  readonly port: number;
  readonly blocked: boolean;
}

export interface OutboundPolicy {
  readonly allowListEnabled: boolean;
  readonly allowList: ReadonlyArray<string>;
}

/**
 * Whether an allow-list entry admits `host:port`. An entry is a host (`registry.npmjs.org`), a
 * domain and every name under it (`*.github.com`, which also admits `github.com`), or either with a
 * port (`example.com:8443`); with no port, any port.
 */
export const allowListAdmits = (list: ReadonlyArray<string>, host: string, port: number) => {
  const name = host.toLowerCase().replace(/\.$/, "");
  return list.some((raw) => {
    const entry = raw.trim().toLowerCase();
    if (entry.length === 0) return false;
    const colon = entry.lastIndexOf(":");
    const hasPort = colon > 0 && /^\d+$/.test(entry.slice(colon + 1));
    const pattern = hasPort ? entry.slice(0, colon) : entry;
    if (hasPort && Number(entry.slice(colon + 1)) !== port) return false;
    if (pattern.startsWith("*.")) {
      const domain = pattern.slice(2);
      return name === domain || name.endsWith(`.${domain}`);
    }
    return name === pattern;
  });
};

const ownerToken = (header: string | undefined) => {
  if (header === undefined) return null;
  const [scheme, encoded] = header.split(" ");
  if (scheme?.toLowerCase() !== "basic" || encoded === undefined) return null;
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  return colon < 0 ? null : decoded.slice(colon + 1);
};

const targetOf = (authority: string, fallbackPort: number) => {
  const match = /^\[?([^\]]+?)\]?(?::(\d+))?$/.exec(authority);
  const host = match?.[1] ?? "";
  const port = match?.[2] === undefined ? fallbackPort : Number(match[2]);
  return host.length === 0 || !Number.isInteger(port) || port < 1 || port > 65535
    ? null
    : { host, port };
};

/**
 * The proxy every task container's processes reach the internet through (D49). Each connection
 * names its task and stage by its token; every address is reported, and with the allow-list on,
 * only listed addresses are reached and the others are refused and reported as blocked.
 */
export const serveOutboundProxy = (input: {
  readonly identify: (token: string) => OutboundOwner | null;
  readonly policy: () => OutboundPolicy;
  readonly record: (attempt: OutboundAttempt) => void;
  /** 0 picks a free port. */
  readonly port?: number;
}): Promise<{ readonly port: number; readonly close: () => Promise<void> }> => {
  const admit = (
    header: string | undefined,
    host: string,
    port: number,
  ): { readonly status: 200 } | { readonly status: 403 | 407; readonly message: string } => {
    const token = ownerToken(header);
    const owner = token === null ? null : input.identify(token);
    if (owner === null) {
      return { status: 407, message: "This proxy serves factory task containers only." };
    }
    const policy = input.policy();
    const blocked = policy.allowListEnabled && !allowListAdmits(policy.allowList, host, port);
    input.record({ ...owner, host, port, blocked });
    return blocked
      ? { status: 403, message: `${host}:${port} is not on this instance's allow-list.` }
      : { status: 200 };
  };

  const server = NodeHttp.createServer((request, response) => {
    let url: URL;
    try {
      url = new URL(request.url ?? "");
    } catch {
      response.writeHead(400).end("Only proxy requests are served here.");
      return;
    }
    if (url.protocol !== "http:") {
      response.writeHead(400).end("Only http:// is proxied without CONNECT.");
      return;
    }
    const port = url.port === "" ? 80 : Number(url.port);
    const verdict = admit(request.headers["proxy-authorization"], url.hostname, port);
    if (verdict.status !== 200) {
      response
        .writeHead(verdict.status, {
          "content-type": "text/plain",
          ...(verdict.status === 407 ? { "proxy-authenticate": 'Basic realm="t3-factory"' } : {}),
        })
        .end(verdict.message);
      return;
    }
    const headers = { ...request.headers };
    delete headers["proxy-authorization"];
    delete headers["proxy-connection"];
    const upstream = NodeHttp.request(
      {
        host: url.hostname,
        port,
        method: request.method,
        path: `${url.pathname}${url.search}`,
        headers,
      },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      },
    );
    upstream.on("error", () => {
      if (!response.headersSent) response.writeHead(502).end();
      else response.destroy();
    });
    request.pipe(upstream);
  });

  server.on(
    "connect",
    (request: NodeHttp.IncomingMessage, client: NodeNet.Socket, head: Buffer) => {
      const target = targetOf(request.url ?? "", 443);
      client.on("error", () => client.destroy());
      if (target === null) {
        client.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        return;
      }
      const verdict = admit(request.headers["proxy-authorization"], target.host, target.port);
      if (verdict.status !== 200) {
        const reason = verdict.status === 407 ? "Proxy Authentication Required" : "Forbidden";
        const challenge =
          verdict.status === 407 ? 'Proxy-Authenticate: Basic realm="t3-factory"\r\n' : "";
        client.end(
          `HTTP/1.1 ${verdict.status} ${reason}\r\n${challenge}Content-Type: text/plain\r\nConnection: close\r\n\r\n${verdict.message}`,
        );
        return;
      }
      const upstream = NodeNet.connect(target.port, target.host, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => {
        if (client.writable) client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      });
      client.on("close", () => upstream.destroy());
    },
  );

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    // Loopback only: task containers share the server's network, nothing else should reach it.
    server.listen(input.port ?? 0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        port: typeof address === "object" && address !== null ? address.port : 0,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
};

/** The environment that sends a process's web traffic through the proxy as `token`. */
export const proxyEnvironment = (port: number, token: string): Record<string, string> => {
  const url = `http://t3-task:${token}@127.0.0.1:${port}`;
  const local = "localhost,127.0.0.1,::1";
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    NO_PROXY: local,
    no_proxy: local,
    // Node's own fetch and http follow the variables above only when asked to.
    NODE_USE_ENV_PROXY: "1",
  };
};

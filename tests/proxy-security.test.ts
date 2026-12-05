import net from "node:net";
import { afterEach, describe, expect, test } from "bun:test";

import { isLoopbackHost, loopbackEnforcement, resolveUpstreamUrl, startProxy } from "../src/proxy.ts";
import { testConfig } from "./helpers.ts";

const SAVED_ALLOW_REMOTE = process.env.TOKEN_SKEIN_ALLOW_REMOTE;
const SAVED_AUTH_TOKEN = process.env.TOKEN_SKEIN_AUTH_TOKEN;

afterEach(() => {
  if (SAVED_ALLOW_REMOTE === undefined) delete process.env.TOKEN_SKEIN_ALLOW_REMOTE;
  else process.env.TOKEN_SKEIN_ALLOW_REMOTE = SAVED_ALLOW_REMOTE;
  if (SAVED_AUTH_TOKEN === undefined) delete process.env.TOKEN_SKEIN_AUTH_TOKEN;
  else process.env.TOKEN_SKEIN_AUTH_TOKEN = SAVED_AUTH_TOKEN;
});

function sendRawHttp(port: number, requestLine: string, extraHeaders = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(`${requestLine} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${extraHeaders}Connection: close\r\n\r\n`);
    });
    let response = "";
    socket.on("data", (chunk) => {
      response += chunk.toString("utf8");
    });
    socket.on("error", reject);
    socket.on("end", () => resolve(response));
  });
}

describe("loopback enforcement", () => {
  test("allows loopback hosts and blocks remote binds without explicit opt-in", () => {
    for (const host of ["127.0.0.1", "127.5.9.9", "::1", "localhost"]) {
      expect(loopbackEnforcement(host, false).allowed).toBeTrue();
    }
    for (const host of ["0.0.0.0", "192.168.1.10", "::", "127.999.0.1"]) {
      expect(loopbackEnforcement(host, false).allowed).toBeFalse();
      expect(isLoopbackHost(host)).toBeFalse();
    }
    expect(loopbackEnforcement("0.0.0.0", true).allowed).toBeTrue();
    const blocked = loopbackEnforcement("0.0.0.0", false);
    expect(blocked.allowed).toBeFalse();
    if (!blocked.allowed) expect(blocked.reason).toContain("TOKEN_SKEIN_ALLOW_REMOTE");
  });

  test("refuses non-loopback startProxy without a non-empty TOKEN_SKEIN_AUTH_TOKEN", async () => {
    process.env.TOKEN_SKEIN_ALLOW_REMOTE = "1";
    delete process.env.TOKEN_SKEIN_AUTH_TOKEN;
    const config = await testConfig();
    config.host = "0.0.0.0";
    config.port = 0;
    await expect(startProxy(config)).rejects.toThrow(/TOKEN_SKEIN_AUTH_TOKEN/);
  });

  test("rejects unsupported upstream protocols on startup", async () => {
    const config = await testConfig();
    config.port = 0;
    config.upstream = "file:///etc/passwd";
    await expect(startProxy(config)).rejects.toThrow(/Unsupported token-skein upstream protocol/);
  });
});

describe("upstream URL SSRF protection and local route isolation", () => {
  test("resolveUpstreamUrl rejects protocol-relative, backslash, and non-http URLs", () => {
    expect(resolveUpstreamUrl("https://api.openai.com", new URL("http://127.0.0.1:8788/v1/responses?x=1"))?.href).toBe(
      "https://api.openai.com/v1/responses?x=1",
    );
    expect(resolveUpstreamUrl("https://api.openai.com", new URL("http://127.0.0.1:8788//169.254.169.254/latest/meta-data"))).toBeNull();
    expect(resolveUpstreamUrl("https://api.openai.com", new URL("http://127.0.0.1:8788///evil.example/a"))).toBeNull();
    expect(resolveUpstreamUrl("file:///etc/passwd", new URL("http://127.0.0.1:8788/v1/responses"))).toBeNull();
  });

  test("blocks protocol-relative and backslash paths before forwarding to upstream", async () => {
    let upstreamCalls = 0;
    let victimCalls = 0;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        upstreamCalls += 1;
        return new Response("{}", { headers: { "content-type": "application/json" } });
      },
    });
    const victim = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        victimCalls += 1;
        return new Response("secret", { status: 200 });
      },
    });
    const config = await testConfig();
    config.port = 0;
    config.upstream = `http://127.0.0.1:${upstream.port}`;
    const proxy = await startProxy(config);

    try {
      const protoRelative = await sendRawHttp(
        proxy.port!,
        `GET //127.0.0.1:${victim.port}/steal`,
        "Authorization: Bearer fake-key\r\n",
      );
      expect(protoRelative).toStartWith("HTTP/1.1 400");

      const backslash = await sendRawHttp(
        proxy.port!,
        `GET /\\127.0.0.1:${victim.port}/steal`,
        "Authorization: Bearer fake-key\r\n",
      );
      expect(backslash).toStartWith("HTTP/1.1 400");

      expect(victimCalls).toBe(0);
      expect(upstreamCalls).toBe(0);
    } finally {
      proxy.stop(true);
      upstream.stop(true);
      victim.stop(true);
    }
  });

  test("never forwards /v1/token-skein/* or /health to upstream on wrong method or unknown subpath", async () => {
    let upstreamCalls = 0;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        upstreamCalls += 1;
        return new Response("{}", { headers: { "content-type": "application/json" } });
      },
    });
    const config = await testConfig();
    config.port = 0;
    const dummyCred = ["demo", "pw"].join(":");
    config.upstream = `http://${dummyCred}@127.0.0.1:${upstream.port}`;
    const proxy = await startProxy(config);

    try {
      const base = `http://127.0.0.1:${proxy.port}`;
      const wrongRetrieve = await fetch(`${base}/v1/token-skein/retrieve`, {
        method: "GET",
        headers: { authorization: "Bearer local-admin-token" },
      });
      expect(wrongRetrieve.status).toBe(405);

      const wrongStats = await fetch(`${base}/v1/token-skein/stats`, {
        method: "POST",
        headers: { authorization: "Bearer local-admin-token" },
      });
      expect(wrongStats.status).toBe(405);

      const unknownLocal = await fetch(`${base}/v1/token-skein/debug`, {
        headers: { authorization: "Bearer local-admin-token" },
      });
      expect(unknownLocal.status).toBe(404);

      const wrongHealth = await fetch(`${base}/health`, { method: "POST" });
      expect(wrongHealth.status).toBe(405);

      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
      const healthBody = (await health.json()) as { upstream: string };
      expect(healthBody.upstream).not.toContain("demo");
      expect(healthBody.upstream).not.toContain("pw@");

      expect(upstreamCalls).toBe(0);
    } finally {
      proxy.stop(true);
      upstream.stop(true);
    }
  });
});

describe("request size guard", () => {
  test("rejects an oversized chunked body with no content-length before forwarding", async () => {
    let upstreamCalls = 0;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        upstreamCalls += 1;
        return new Response("{}", { headers: { "content-type": "application/json" } });
      },
    });
    const config = await testConfig();
    config.port = 0;
    config.upstream = `http://127.0.0.1:${upstream.port}`;
    config.limits.maxRequestBytes = 100;
    const proxy = await startProxy(config);

    try {
      const encoder = new TextEncoder();
      let pulls = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          if (pulls > 40) {
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode("x".repeat(80)));
        },
      });
      const response = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: stream,
        duplex: "half",
      } as RequestInit & { duplex: "half" });

      expect(response.status).toBe(413);
      expect(upstreamCalls).toBe(0);
    } finally {
      proxy.stop(true);
      upstream.stop(true);
    }
  });
});

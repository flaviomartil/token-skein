import { describe, expect, test } from "bun:test";

import { renderTextPages, visionIsProfitable } from "../src/compact/image.ts";
import { compactRecoverably, redactSecrets } from "../src/compact/text.ts";
import { compactToolSchemas } from "../src/compact/tools.ts";
import { ContextStore } from "../src/store.ts";
import { countTextTokens } from "../src/tokenizer.ts";
import { testConfig } from "./helpers.ts";

describe("context compaction", () => {
  test("compacts verbose tool schemas without changing required fields", () => {
    const source = [
      {
        type: "function",
        name: "search",
        description: "Search   many\nrecords",
        parameters: {
          type: "object",
          title: "Search input",
          examples: [{ query: "x" }],
          properties: { query: { type: "string", title: "Query" } },
          required: ["query"],
        },
      },
    ];
    const result = compactToolSchemas(source);
    const serialized = JSON.stringify(result.tools);

    expect(result.compactedBytes).toBeLessThan(result.originalBytes);
    expect(serialized).not.toContain("Search input");
    expect(serialized).not.toContain("examples");
    expect(serialized).toContain('"required":["query"]');
    expect(serialized).toContain("Search many records");
  });

  test("creates a recoverable compact representation", async () => {
    const config = await testConfig();
    const store = new ContextStore(config.storeDirectory);
    const rows = Array.from({ length: 300 }, (_, index) => ({
      id: `550e8400-e29b-41d4-a716-${String(index).padStart(12, "0")}`,
      status: index === 211 ? "ERR_TIMEOUT" : "ok",
      payload: "x".repeat(80),
    }));
    const original = JSON.stringify(rows);
    const result = await compactRecoverably(original, store, {
      kind: "test_json",
      maximumLines: 30,
      ttlSeconds: 60,
    });

    expect(result.reference).toMatch(/^skein:/);
    expect(countTextTokens(result.text)).toBeLessThan(countTextTokens(original));
    expect(await store.retrieve(result.reference!)).toBe(original);
    expect(result.text).toContain("JSON structural summary");
  });

  test("renders dense text into PNG data URLs behind a profitability gate", async () => {
    const config = await testConfig();
    config.vision.estimatedTokensPerPage = 100;
    config.vision.minimumSavingsRatio = 1.1;
    const text = Array.from({ length: 120 }, (_, index) => `${index}: ${"dense-json-value ".repeat(12)}`).join("\n");
    const pages = renderTextPages(text, 2);

    expect(pages.length).toBeGreaterThan(0);
    expect(pages[0]?.dataUrl).toStartWith("data:image/png;base64,");
    expect(visionIsProfitable(text, pages.length, config.vision)).toBeTrue();
  });

  test("redacts JSON, token, key, JWT, and URL secrets in compacted views while keeping archive exact", async () => {
    const config = await testConfig();
    const store = new ContextStore(config.storeDirectory);
    const secretVal = "synthetic_secret_value_99999";
    const fakeGh = ["ghp", "_", "A".repeat(20)].join("");
    const fakeAws = ["AKIA", "0".repeat(16)].join("");
    const fakeJwt = ["eyJ", "a".repeat(14), ".eyJ", "b".repeat(14), ".", "c".repeat(14)].join("");
    const fakePem = [
      ["-----BEGIN ", "PRIVATE KEY-----"].join(""),
      "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgw",
      ["-----END ", "PRIVATE KEY-----"].join(""),
    ].join("\n");
    const fakeUrl = ["postgres", "://admin:", secretVal, "@db.example.invalid/app"].join("");

    const jsonPayload = JSON.stringify({
      api_key: secretVal,
      password: secretVal,
      access_token: secretVal,
      count: 42,
      note: "ok",
    });
    const jsonCompacted = await compactRecoverably(jsonPayload, store, {
      kind: "test_secret_json",
      maximumLines: 30,
      ttlSeconds: 60,
    });
    expect(jsonCompacted.text).not.toContain(secretVal);
    expect(jsonCompacted.text).toContain("[REDACTED]");
    expect(await store.retrieve(jsonCompacted.reference!)).toBe(jsonPayload);

    const textPayload = [
      `"api_key": "${secretVal}"`,
      `gh=${fakeGh}`,
      `aws=${fakeAws}`,
      `jwt=${fakeJwt}`,
      `db=${fakeUrl}`,
      fakePem,
    ].join("\n");
    const redacted = redactSecrets(textPayload);
    expect(redacted).not.toContain(secretVal);
    expect(redacted).not.toContain(fakeGh);
    expect(redacted).not.toContain(fakeAws);
    expect(redacted).not.toContain(fakeJwt);
    expect(redacted).not.toContain("MIIEvgIBADAN");
  });
});

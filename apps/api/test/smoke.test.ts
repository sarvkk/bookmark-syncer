import { describe, expect, test } from "bun:test";
import app from "../src/index";

describe("api smoke", () => {
  test("GET /health returns ok", async () => {
    const response = await app.request("/health");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  test("POST /sync/push rejects missing device credentials", async () => {
    const response = await app.request("/sync/push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operations: [] }),
    });
    expect(response.status).toBe(401);
  });

  test("GET /sync/pull rejects missing device credentials", async () => {
    const response = await app.request("/sync/pull?cursor=0");
    expect(response.status).toBe(401);
  });

  test("GET /devices rejects missing user token", async () => {
    const response = await app.request("/devices");
    expect(response.status).toBe(401);
  });

  test("unknown routes return JSON 404", async () => {
    const response = await app.request("/nope");
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("not found");
  });
});

test("public and unconfigured endpoints fail closed before database access", async () => {
  const post = (path: string, bindings: Record<string, unknown>) =>
    app.request("https://sync.example.org/auth/" + path, {
      method: "POST", headers: { "cf-connecting-ip": "smoke" },
    }, bindings);
  expect((await post("dev/register", {})).status).toBe(404);
  expect((await post("dev/register", { localDevelopment: true })).status).toBe(404);
  expect((await post("bootstrap", {})).status).toBe(404);
  expect((await post("bootstrap", { BOOTSTRAP_SECRET: "short", PERSONAL_EMAIL: "a@example.org" })).status).toBe(404);
  expect((await post("invite", {})).status).toBe(401);
  expect((await post("pair", {})).status).toBe(400);
  expect((await app.request("https://sync.example.org/auth/encryption", {
    headers: { "cf-connecting-ip": "enc-get" },
  })).status).toBe(401);
  expect((await post("encryption", {})).status).toBe(401);
  expect((await app.request("/devices", { headers: { authorization: "Bearer legacy" } })).status).toBe(401);
});

test("snapshot routes require paired credentials and rate limit requests", async () => {
  for (const method of ["POST", "GET", "DELETE"]) {
    expect((await app.request("/tabs", { method })).status).toBe(401);
  }
  expect((await app.request("/tabs/" + crypto.randomUUID())).status).toBe(401);
  const headers = { "cf-connecting-ip": "tabs-limit" };
  for (let i = 0; i < 60; i++) {
    expect((await app.request("/tabs", { headers })).status).toBe(401);
  }
  expect((await app.request("/tabs", { headers })).status).toBe(429);
});

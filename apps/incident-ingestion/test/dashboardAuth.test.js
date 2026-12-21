import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import test, { before } from "node:test";
import express from "express";
import { createAccount } from "../src/dashboard/accounts.js";
import { dashboardRouter } from "../src/dashboard/router.js";

const token = "t".repeat(40);
const password = randomBytes(16).toString("hex");
const login = { username: "tester", password };
let account;
before(async () => { account = await createAccount(login.username, "operator", password); });

async function start(t, options = {}) {
  const app = express();
  let now = Date.now();
  const mount = "/api/v1/dashboard";
  app.use(mount, dashboardRouter({}, {
    token, controller: { enabled: true }, users: JSON.stringify([account]), sessionClock: () => now,
    mutationsEnabled: true, ...options,
  }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port + mount;
  async function call(path, status, body, headers) {
    const res = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    assert.equal(res.status, status, path);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const text = await res.text();
    assert.ok(![password, token, account.salt, account.hash].some(value => text.includes(value)));
    return { data: res.headers.get("content-type")?.includes("json") && JSON.parse(text),
      cookie: res.headers.get("set-cookie") };
  }
  return { call, advance: ms => { now += ms; } };
}

const challenge = { "x-dashboard-csrf": "login" };
async function signIn(call, headers = {}) {
  const { data, cookie } = await call("/login", 200, login, { ...challenge, ...headers });
  assert.deepEqual(data.user, { username: login.username, role: "operator" });
  assert.match(cookie, /^dashboard_session=[\da-f]{64};/);
  for (const flag of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/api/v1/dashboard", "Max-Age=1800"]) {
    assert.ok(cookie.includes(flag));
  }
  assert.match(data.csrfToken, /^[\da-f]{64}$/);
  assert.ok(!cookie.includes(data.csrfToken));
  return { cookie: cookie.split(";")[0], "x-dashboard-csrf": data.csrfToken };
}

test("server credential, login CSRF, strict JSON and session are independently required", async t => {
  const { call } = await start(t);
  await call("/session", 403, undefined, { authorization: "" });
  await call("/login", 403, login, { ...challenge, authorization: "" });
  await call("/login", 403, login, { ...challenge, origin: "http://untrusted.invalid" });
  await call("/login", 403, login);
  await call("/login", 400, login, { ...challenge, "content-type": "text/plain" });
  await call("/login", 400, '{"password":', challenge);
  await call("/login", 400, { ...login, role: "approver" }, challenge);
  await call("/login", 400, { ...login, password: "x".repeat(2049) }, challenge);
  assert.equal((await call("/session", 200)).data.user, null);
  await call("/overview", 401);
  await call("/executions", 401, {}, { "x-user": "tester", "x-role": "operator" });
  const signed = await signIn(call);
  await call("/executions", 403, {}, { cookie: signed.cookie });
  await call("/executions", 403, {}, { ...signed, ...challenge });
  await call("/executions?operator=fake", 400, {}, signed);
  await call("/logout", 403, {}, { cookie: signed.cookie });
  await call("/logout", 400, { username: "tester" }, signed);
  assert.equal((await call("/session", 200, undefined, signed)).data.user.username, "tester");
});

test("session rotation, token isolation, revocation and absolute expiry", async t => {
  const { call, advance } = await start(t);
  const first = await signIn(call);
  const second = await signIn(call, { cookie: first.cookie });
  assert.notEqual(first.cookie, second.cookie);
  await call("/plans", 401, undefined, first);
  await call("/logout", 403, {}, { ...first, cookie: second.cookie });
  const result = await call("/logout", 200, {}, second);
  assert.match(result.cookie, /^dashboard_session=;/);
  assert.equal(result.data.user, null);
  await call("/executions", 401, {}, second);
  const last = await signIn(call);
  advance(1799999);
  assert.ok((await call("/session", 200, undefined, last)).data.user);
  advance(1);
  await call("/overview", 401, undefined, last);
  await call("/logout", 401, {}, last);
});

test("bounded login attempts for unknown and known accounts, even across spoofed IPs", async t => {
  const { call, advance } = await start(t);
  for (const username of ["nobody", login.username]) {
    const attempt = { username, password: "invalid-password" };
    for (let i = 0; i < 5; i++) {
      const result = await call("/login", 401, attempt, { ...challenge, "x-forwarded-for": "127.0.0." + i });
      assert.deepEqual(result.data, { code: "LOGIN_FAILED" });
    }
    await call("/login", 429, attempt, challenge);
  }
  await call("/login", 429, login, challenge);
  advance(60_000);
  await signIn(call);
});

test("no account fallback on invalid configuration and no mutations by default", async t => {
  for (const users of ["", "[]", "malformed", JSON.stringify([account, account]),
    JSON.stringify([{ ...account, role: "admin" }])]) {
    const { call } = await start(t, { users });
    await call("/session", 503);
    await call("/plans", 503);
    await call("/executions", 503, {}, challenge);
  }
  const { call } = await start(t, { mutationsEnabled: false });
  const signed = await signIn(call);
  await call("/executions", 405, {}, signed);
  await call("/logout", 200, {}, signed);
  const legacy = await start(t, { users: "", mutationsEnabled: false });
  assert.equal((await legacy.call("/session", 200)).data.authenticationRequired, false);
  await legacy.call("/executions/" + "a".repeat(64), 401);
  await legacy.call("/login", 405, login, challenge);
  const production = await start(t, { users: "", mutationsEnabled: false, requireAccounts: true });
  await production.call("/session", 503);
  await production.call("/incidents", 503, undefined, { "x-user": "tester", "x-role": "approver" });
});

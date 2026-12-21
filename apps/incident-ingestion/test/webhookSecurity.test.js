import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { alertsRouter } from "../src/routes/alerts.js";

const token = randomBytes(32).toString("base64url");
const production = { NODE_ENV: "production", ALERTMANAGER_WEBHOOK_TOKEN: token };
const auth = { authorization: "Bearer " + token };
const message = {
  version: "4", groupKey: "fixture-group", truncatedAlerts: 0, status: "firing", receiver: "fixture",
  groupLabels: {}, commonLabels: {}, commonAnnotations: {}, externalURL: "", alerts: [],
};

async function webhook(t, env, persist) {
  const app = express();
  app.use("/api/v1/alerts", alertsRouter(persist, env));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return (body = JSON.stringify(message), headers = {}, suffix = "") =>
    fetch(`http://127.0.0.1:${server.address().port}/api/v1/alerts/webhook${suffix}`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body,
    });
}

test("production denies missing, malformed, ambiguous, and unreadable webhook settings", async t => {
  const persist = () => assert.fail("An unconfigured request reached persistence");
  for (const config of [
    { NODE_ENV: "production" },
    { ...production, ALERTMANAGER_WEBHOOK_TOKEN: "short" },
    { ...production, ALERTMANAGER_WEBHOOK_TOKEN_FILE: "unused" },
    { NODE_ENV: "production", ALERTMANAGER_WEBHOOK_TOKEN_FILE: "" },
  ]) {
    const send = await webhook(t, config, persist);
    assert.equal((await send(undefined, auth)).status, 503);
  }
});

test("auth runs before JSON parsing and declines browser and forwarded identity", async t => {
  let writes = 0;
  const send = await webhook(t, production, async payload => {
    assert.deepEqual(payload, message);
    writes++;
    return 0;
  });
  assert.equal((await send("{")).status, 401);
  assert.equal((await send(undefined, { "x-forwarded-for": "127.0.0.1" })).status, 401);
  assert.equal((await send(undefined, { authorization: "Bearer " + "x".repeat(43) })).status, 401);
  assert.equal((await send(undefined, { ...auth, origin: "https://example.invalid" })).status, 403);
  assert.equal((await send(undefined, { ...auth, "sec-fetch-site": "same-origin" })).status, 403);
  assert.equal((await send(undefined, auth, "?token=example")).status, 400);
  assert.equal(writes, 0);
  assert.equal((await send(undefined, auth)).status, 200);
  assert.equal(writes, 1);
});

test("bounds authenticated webhook work and removes input and error details", async t => {
  const canary = "private-payload-canary";
  let writes = 0;
  const send = await webhook(t, production, async () => {
    writes++;
    throw new Error(canary);
  });
  const malformed = await send('{"' + canary, auth);
  assert.equal(malformed.status, 400);
  assert.ok(!(await malformed.text()).includes(canary));
  assert.equal((await send(JSON.stringify({ ...message, alerts: Array(26).fill({}) }), auth)).status, 400);
  assert.equal((await send(JSON.stringify({ ...message, groupKey: "x".repeat(769) }), auth)).status, 400);
  assert.equal((await send(JSON.stringify({ ...message, externalURL: "x".repeat(103_000) }), auth)).status, 413);
  const failed = await send(undefined, auth);
  assert.equal(failed.status, 500);
  assert.ok(!(await failed.text()).includes(canary));
  for (let index = 0; index < 115; index++) assert.equal((await send("{}", auth)).status, 400);
  assert.equal((await send(undefined, auth)).status, 429);
  assert.equal(writes, 1);
});

test("development loopback sender continues to work without provisioning a credential", async t => {
  const send = await webhook(t, { NODE_ENV: "development" }, async () => 0);
  assert.equal((await send()).status, 200);
});

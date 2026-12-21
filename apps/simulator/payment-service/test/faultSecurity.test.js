import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { createFaultControls, registerRemediationFaultRoutes } from "../src/faults.js";

const admin = randomBytes(32).toString("base64url");
const scoped = randomBytes(32).toString("base64url");

async function simulator(t, env) {
  const app = express();
  const controls = createFaultControls();
  const authorizeAdmin = registerRemediationFaultRoutes(app, express.json({ limit: 1024, inflate: false }), controls, env);
  app.post("/manual", authorizeAdmin, (_req, res) => {
    controls.set("error", true);
    res.sendStatus(204);
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  return {
    controls,
    request(path, method, token, body) {
      return fetch(base + path, {
        method,
        headers: { ...(token && { authorization: "Bearer " + token }), "content-type": "application/json" },
        body,
      });
    },
  };
}

test("production enables neither control with missing, invalid or reused credentials", async t => {
  for (const env of [{}, { PAYMENT_REMEDIATION_TOKEN: "invalid", PAYMENT_FAULT_ADMIN_TOKEN: "short" },
    { PAYMENT_REMEDIATION_TOKEN: admin, PAYMENT_FAULT_ADMIN_TOKEN: admin }]) {
    const { request, controls } = await simulator(t, { NODE_ENV: "production", ...env });
    assert.equal((await request("/manual", "POST", admin)).status, 401);
    assert.equal((await request("/api/remediation/faults/error", "GET", admin)).status, 401);
    assert.equal(controls.state.errorEnabled, false);
  }
});

test("the scoped credential cannot enable faults and invalid or oversized writes leave state intact", async t => {
  const { request, controls } = await simulator(t, {
    NODE_ENV: "production", PAYMENT_FAULT_ADMIN_TOKEN: admin, PAYMENT_REMEDIATION_TOKEN: scoped,
  });
  assert.equal((await request("/manual", "POST", scoped)).status, 401);
  assert.equal((await request("/api/remediation/faults/error", "GET", admin)).status, 401);
  assert.equal((await request("/manual", "POST", admin)).status, 204);
  const before = controls.observe("error");
  assert.equal((await request("/api/remediation/faults/error", "GET", scoped)).status, 200);
  assert.equal((await request("/api/remediation/faults/error", "POST", scoped, '{"enabled":true}')).status, 400);
  assert.equal((await request("/api/remediation/faults/error", "POST", scoped, "x".repeat(1025))).status, 400);
  assert.equal(controls.observe("error").revision, before.revision);
  assert.equal(controls.state.errorEnabled, true);
});

test("standalone development still supports local manual fault controls", async t => {
  const { request } = await simulator(t, { NODE_ENV: "development" });
  assert.equal((await request("/manual", "POST")).status, 204);
  assert.equal((await request("/api/remediation/faults/error", "GET")).status, 401);
});

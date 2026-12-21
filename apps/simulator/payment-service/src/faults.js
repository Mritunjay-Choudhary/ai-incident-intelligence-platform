import { randomUUID, timingSafeEqual } from "node:crypto";

const faultNames = Object.freeze({ error: "errorEnabled", latency: "latencyEnabled" });
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hash = /^[a-f0-9]{64}$/;
const tokenFormat = /^[A-Za-z0-9_-]{32,128}$/;

export function createFaultControls(clock = Date.now) {
  const instanceId = randomUUID();
  const state = { errorEnabled: false, latencyEnabled: false, delayMs: 0 };
  const revisions = new Map(Object.keys(faultNames).map((fault) => [fault, {
    revision: randomUUID(), changedAt: clock(), lastExecutionId: null,
  }]));

  function observe(fault) {
    return {
      instanceId, fault, enabled: state[faultNames[fault]],
      delayMs: fault === "latency" ? state.delayMs : 0,
      ...revisions.get(fault), observedAt: clock(),
    };
  }

  function set(fault, enabled, delayMs = 0, lastExecutionId = null) {
    state[faultNames[fault]] = enabled;
    if (fault === "latency") state.delayMs = enabled ? delayMs : 0;
    revisions.set(fault, { revision: randomUUID(), changedAt: clock(), lastExecutionId });
  }

  function disable(fault, body) {
    if (!body || Object.keys(body).length !== 5 || body.enabled !== false ||
        typeof body.expectedRevision !== "string" || !uuid.test(body.expectedRevision) ||
        typeof body.expectedInstance !== "string" || !uuid.test(body.expectedInstance) ||
        typeof body.executionId !== "string" || !hash.test(body.executionId) ||
        !Number.isSafeInteger(body.validUntil) || body.validUntil > clock() + 30_000) {
      return { status: 400 };
    }
    if (clock() >= body.validUntil) return { status: 410 };
    const current = observe(fault);
    if (!current.enabled || body.expectedInstance !== instanceId || body.expectedRevision !== current.revision) {
      return { status: 409 };
    }
    // Synchronous comparison and update share the same event-loop turn.
    set(fault, false, 0, body.executionId);
    return { status: 200, observation: observe(fault) };
  }

  return { instanceId, state, observe, set, disable };
}

export const faultControls = createFaultControls();
export const faultState = faultControls.state;

function authorized(req, token) {
  const header = req.get("authorization");
  if (!tokenFormat.test(token ?? "") || typeof header !== "string") return false;
  const expected = Buffer.from("Bearer " + token);
  const supplied = Buffer.from(header);
  return supplied.length === expected.length && timingSafeEqual(expected, supplied);
}

export function registerRemediationFaultRoutes(app, parseJson, controls = faultControls, env = process.env) {
  const remediationToken = env.PAYMENT_REMEDIATION_TOKEN;
  const adminToken = env.PAYMENT_FAULT_ADMIN_TOKEN;
  const distinctTokens = remediationToken !== adminToken;
  function authenticate(req, res, next) {
    res.set("Cache-Control", "no-store");
    if (!distinctTokens || !authorized(req, remediationToken)) return res.sendStatus(401);
    next();
  }
  for (const fault of Object.keys(faultNames)) {
    const path = "/api/remediation/faults/" + fault;
    app.get(path, authenticate, (_req, res) => res.json(controls.observe(fault)));
    app.post(path, authenticate, parseJson, (req, res) => {
      const { status, observation } = controls.disable(fault, req.body);
      return status === 200 ? res.json(observation) : res.sendStatus(status);
    }, (_error, _req, res, _next) => res.sendStatus(400));
  }

  return (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (env.NODE_ENV !== "production" && remediationToken === undefined && adminToken === undefined &&
        ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) return next();
    if (!distinctTokens || !authorized(req, adminToken)) return res.sendStatus(401);
    next();
  };
}

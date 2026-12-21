import { randomBytes, timingSafeEqual } from "node:crypto";
import { json } from "express";
import { authenticate, parseAccounts, validLogin } from "./accounts.js";
import { invalid, query } from "./shared.js";

const cookieName = "dashboard_session";
const cookie = { httpOnly: true, secure: true, sameSite: "strict", path: "/api/v1/dashboard" };
const lifetime = 30 * 60_000;
const randomId = () => randomBytes(32).toString("hex");

function sessionId(req) {
  const matches = (req.get("cookie") ?? "").split(";").map(part => part.trim())
    .filter(part => part.startsWith(cookieName + "="));
  return matches.length === 1 ? matches[0].slice(cookieName.length + 1) : "";
}

function matches(value, expected) {
  const actual = Buffer.from(value ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, Buffer.from(expected));
}

function denied(res, status, code) {
  return res.status(status).json({ code });
}

// Single-process, local development only. No forwarded IP or identity headers
// participate in the login budget, session lookup or audit identity.
export function registerSessions(router, { users, mutationsEnabled, controller, sessionClock: now, requireAccounts }) {
  let accounts;
  try {
    accounts = users === "" && !mutationsEnabled && !requireAccounts ? new Map() : parseAccounts(users);
  } catch {
    router.use((_req, res) => denied(res, 503, "DASHBOARD_AUTH_MISCONFIGURED"));
    return;
  }
  const sessions = new Map();
  const attempts = [];
  let verifying = 0;
  function describe(session) {
    return {
      authenticationRequired: accounts.size > 0, user: session?.user ?? null,
      csrfToken: session?.csrfToken ?? null, expiresAt: session ? new Date(session.expiry).toISOString() : null,
      mutationsEnabled, executionEnabled: mutationsEnabled && controller.enabled,
    };
  }
  router.use((req, res, next) => {
    const time = now();
    for (const [id, session] of sessions) if (session.expiry <= time) sessions.delete(id);
    const session = sessions.get(sessionId(req));
    res.locals.user = session?.user ?? null;
    if (req.method === "GET" && req.path === "/session") {
      query(req);
      return res.json(describe(session));
    }
    const login = req.method === "POST" && req.path === "/login";
    const logout = req.method === "POST" && req.path === "/logout";
    if (req.method !== "GET" && (req.method !== "POST" || !accounts.size ||
        (!login && !logout && !mutationsEnabled))) {
      return res.set("Allow", "GET").status(405).json({ error: "Method unavailable" });
    }
    if (!login && accounts.size && !session) return denied(res, 401, "SIGN_IN_REQUIRED");
    if (req.method === "POST") {
      query(req);
      if (!matches(req.get("x-dashboard-csrf"), login ? "login" : session.csrfToken)) {
        return denied(res, 403, "CSRF_INVALID");
      }
      if (!req.is("application/json") || req.get("content-encoding")) invalid();
    }
    next();
  });

  const parse = json({ limit: 2048, inflate: false });
  router.use((req, res, next) => {
    if (req.method !== "POST") return next();
    parse(req, res, error => {
      if (error || !req.body || Array.isArray(req.body)) return denied(res, 400, "INVALID_BODY");
      // Expiry or logout may have occurred while the request body was arriving.
      if (req.path !== "/login") {
        const current = sessions.get(sessionId(req));
        if (!current || current.expiry <= now()) return denied(res, 401, "SIGN_IN_REQUIRED");
      }
      next();
    });
  });
  router.post("/login", async (req, res) => {
    const { username, password } = req.body;
    if (Object.keys(req.body).length !== 2 || !validLogin(username, password)) invalid();
    const time = now();
    while (attempts.length && attempts[0].time <= time - 60_000) attempts.shift();
    if (verifying >= 2 || attempts.length >= 20 || attempts.filter(a => a.username === username).length >= 5) {
      return denied(res, 429, "LOGIN_LIMIT");
    }
    attempts.push({ username, time });
    let user;
    verifying++;
    try {
      user = await authenticate(accounts, username, password);
    } finally {
      verifying--;
    }
    if (!user) return denied(res, 401, "LOGIN_FAILED");
    sessions.delete(sessionId(req));
    if (sessions.size >= 128) sessions.delete(sessions.keys().next().value);
    const id = randomId();
    const session = { user, csrfToken: randomId(), expiry: now() + lifetime };
    sessions.set(id, session);
    res.cookie(cookieName, id, { ...cookie, maxAge: lifetime }).json(describe(session));
  });
  router.post("/logout", (req, res) => {
    if (Object.keys(req.body).length) invalid();
    sessions.delete(sessionId(req));
    res.clearCookie(cookieName, cookie).json(describe(null));
  });
}

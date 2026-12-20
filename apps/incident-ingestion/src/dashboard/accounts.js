import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const derive = promisify(scrypt);
const usernamePattern = /^[a-z][a-z0-9_.-]{0,31}$/;
const roles = ["viewer", "operator", "approver"];

export function validLogin(username, password) {
  return typeof username === "string" && usernamePattern.test(username) &&
    typeof password === "string" && Buffer.byteLength(password) >= 12 && Buffer.byteLength(password) <= 128;
}

function passwordHash(password, salt) {
  return derive(password, Buffer.from(salt, "hex"), 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
}

export async function createAccount(username, role, password) {
  if (!validLogin(username, password) || !roles.includes(role)) throw new Error("Invalid account");
  const salt = randomBytes(16).toString("hex");
  const hash = await passwordHash(password, salt);
  return { username, role, salt, hash: hash.toString("hex") };
}

export function parseAccounts(raw) {
  if (typeof raw !== "string" || raw.length > 16384) throw new Error("Invalid account configuration");
  const accounts = JSON.parse(raw);
  if (!Array.isArray(accounts) || !accounts.length || accounts.length > 32) throw new Error("Invalid account count");
  const users = new Map();
  for (const account of accounts) {
    const { username, role, salt, hash } = account;
    if (Object.keys(account).length !== 4 || typeof username !== "string" || !usernamePattern.test(username) ||
        users.has(username) || !roles.includes(role) || typeof salt !== "string" || !/^[a-f0-9]{32}$/.test(salt) ||
        typeof hash !== "string" || !/^[a-f0-9]{128}$/.test(hash)) throw new Error("Invalid account");
    users.set(username, account);
  }
  return users;
}

export async function authenticate(users, username, password) {
  const account = users.get(username);
  // Spend the same work on an unknown login without allocating an account for it.
  const candidate = account ?? users.values().next().value;
  const actual = await passwordHash(password, candidate.salt);
  return timingSafeEqual(actual, Buffer.from(candidate.hash, "hex")) && account
    ? { username, role: account.role } : null;
}

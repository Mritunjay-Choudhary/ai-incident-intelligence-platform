import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, openSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const file = new URL("../.env", import.meta.url);
const fd = openSync(file, "a+", 0o600);
try {
  const current = parseEnv(readFileSync(fd, "utf8"));
  const additions = [];
  for (const name of ["ALERTMANAGER_WEBHOOK_SECRET", "GRAFANA_ADMIN_PASSWORD"]) {
    if (Object.hasOwn(current, name)) {
      const valid = name === "ALERTMANAGER_WEBHOOK_SECRET" ? /^[A-Za-z0-9_-]{32,128}$/.test(current[name])
        : current[name].length >= 16;
      if (!valid) throw new Error(`Invalid ${name} in root .env. Replace it with a generated value.`);
    } else {
      additions.push(name + "=" + randomBytes(32).toString("base64url"));
    }
  }
  if (additions.length) appendFileSync(fd, "\n" + additions.join("\n") + "\n");
} finally {
  closeSync(fd);
}
console.log("Local webhook and Grafana secret settings are ready");

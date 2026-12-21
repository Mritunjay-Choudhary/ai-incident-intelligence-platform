const databaseName = "signal_demo";
export const readerRole = "signal_demo_reader";

const privateSettings = [
  /^(?:DATABASE_|DIRECT_URL$|PG[A-Z_0-9]|REDIS_|NODE_TLS_REJECT_UNAUTHORIZED$)/i,
  /^(?:DASHBOARD_|PAYMENT_|ALERT_|REMEDIATION_|PROMETHEUS_|LOKI_|JAEGER_|OTEL_)/i,
  /WEBHOOK|SIMULATOR|RCA_|LLM_|OPENAI|GEMINI|GOOGLE_API|GOOGLE_APPLICATION_CREDENTIALS|ANTHROPIC/i,
];

function parseUrl(value, name) {
  try {
    if (typeof value === "string" && value.length <= 2048 && value.trim() === value &&
        !/[\u0000-\u001f\u007f]/u.test(value)) return new URL(value);
  } catch {
    // Configuration failures deliberately omit the supplied value.
  }
  throw new Error(`Invalid ${name}`);
}

export function demoConfiguration(env) {
  if (env.NODE_ENV !== "production") throw new Error("The demo requires production mode");
  if (Object.entries(env).some(([key, value]) => value && privateSettings.some(pattern => pattern.test(key)))) {
    throw new Error("Private settings are forbidden in the demo runtime");
  }
  const origin = parseUrl(env.DEMO_ALLOWED_ORIGIN, "DEMO_ALLOWED_ORIGIN");
  if (origin.protocol !== "https:" || origin.origin !== env.DEMO_ALLOWED_ORIGIN ||
      !/^(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,}$/i.test(origin.hostname) ||
      origin.port || origin.username || origin.password) {
    throw new Error("Invalid DEMO_ALLOWED_ORIGIN");
  }

  const database = parseUrl(env.DEMO_DATABASE_URL, "DEMO_DATABASE_URL");
  const parameters = [...database.searchParams];
  if (database.protocol !== "postgresql:" || database.username !== readerRole ||
      database.pathname !== `/${databaseName}` || database.hash || !database.password ||
      !/^ep-[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$/.test(database.hostname) ||
      (database.port && database.port !== "5432") ||
      parameters.length !== new Set(parameters.map(([key]) => key)).size ||
      parameters.some(([key, value]) => !(
        (key === "sslmode" && ["require", "verify-full"].includes(value)) ||
        (key === "channel_binding" && value === "require")
      ))) {
    throw new Error("Invalid DEMO_DATABASE_URL");
  }
  let password;
  try {
    password = decodeURIComponent(database.password);
  } catch {
    throw new Error("Invalid DEMO_DATABASE_URL");
  }
  if (/[\u0000-\u001f\u007f]/u.test(password)) throw new Error("Invalid DEMO_DATABASE_URL");

  const port = env.PORT ?? "3002";
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error("Invalid PORT");
  return {
    origin: origin.origin,
    port: Number(port),
    database: {
      host: database.hostname, port: 5432, database: databaseName, user: readerRole, password,
      ssl: { rejectUnauthorized: true },
      enableChannelBinding: true,
      statement_timeout: 2000, query_timeout: 3000, connectionTimeoutMillis: 3000, max: 4,
    },
  };
}

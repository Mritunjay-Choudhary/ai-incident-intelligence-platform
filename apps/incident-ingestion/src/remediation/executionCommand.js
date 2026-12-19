import { isUuid } from "../analysis/process.js";
import { actionFault, executionIdPattern, operatorPattern, RemediationError } from "./executionPolicy.js";
import { remediationExecutions } from "./executions.js";
import { simulatorControl } from "./simulatorControl.js";

function parse([command, id, ...args]) {
  const validId = typeof id === "string" && executionIdPattern.test(id);
  const operator = command === "request" || command === "approve" ? args[1] : args[0];
  if (command === "status" && validId && !args.length) return [command, [id]];
  if (typeof operator !== "string" || !operatorPattern.test(operator)) return null;
  if (command === "request" && isUuid(id) && args.length === 2) {
    try {
      actionFault(args[0]);
      return [command, [id, ...args]];
    } catch {
      return null;
    }
  }
  if (command === "approve" && validId && args.length === 2 && executionIdPattern.test(args[0])) {
    return [command, [id, ...args]];
  }
  if (["reject", "execute", "reconcile"].includes(command) && validId && args.length === 1) {
    return [command, [id, operator]];
  }
  return null;
}

export async function runRemediationCommand(argv, {
  database = () => import("../config/database.js"), write = console.log, report = console.error,
} = {}) {
  const input = parse(argv);
  if (!input) {
    report([
      "npm run remediate -- request <planUuid> <PROPOSE_DISABLE_SIMULATED_ERROR|PROPOSE_DISABLE_SIMULATED_LATENCY> <operator>",
      "npm run remediate -- approve <executionId> <approvalDigest> <operator>",
      "npm run remediate -- reject|execute|reconcile <executionId> <operator>",
      "npm run remediate -- status <executionId>",
    ].join("\n"));
    return 2;
  }
  let disconnect;
  let exitCode = 0;
  try {
    const [command, args] = input;
    const { prisma, disconnectDatabase } = await database();
    disconnect = disconnectDatabase;
    const controller = ["status", "reject"].includes(command) ? null : simulatorControl();
    const result = await remediationExecutions(prisma, controller)[command](...args);
    write(JSON.stringify(result, (_key, value) => typeof value === "bigint" ? value.toString() : value));
    if (["BLOCKED", "EXPIRED", "UNCERTAIN"].includes(result.state) && command !== "status") exitCode = 1;
  } catch (error) {
    report(error instanceof RemediationError ? error.code : "REMEDIATION_DATABASE_OR_RUNTIME_FAILURE");
    exitCode = 1;
  } finally {
    try {
      await disconnect?.();
    } catch {
      report("Database shutdown failed");
      exitCode = 1;
    }
  }
  return exitCode;
}

if (import.meta.main) {
  await import("dotenv/config");
  process.exitCode = await runRemediationCommand(process.argv.slice(2));
}

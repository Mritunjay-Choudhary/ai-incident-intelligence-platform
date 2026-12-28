import { digest } from "../analysis/identity.js";
import { recordVerifiedMemory } from "../memory/verified.js";
import { isUuid } from "../analysis/process.js";
import {
  actionFault, approvalDigest, currentCandidate, EXECUTION_POLICY as policy, executionIdentity,
  executionIdPattern, operatorPattern, RemediationError, requireBinding, TARGET,
} from "./executionPolicy.js";

const serializable = { isolationLevel: "Serializable" };
const expired = (row, now) => row.expiresAt.getTime() <= now;
const knownNoEffect = new Set(["FAULT_REVISION_CONFLICT", "DISPATCH_DEADLINE_EXPIRED"]);

export function remediationExecutions(prisma, controller, clock = Date.now) {
  const table = prisma.incidentRemediationExecution;

  async function load(id, tx = prisma, review) {
    if (typeof id !== "string" || !executionIdPattern.test(id)) throw new RemediationError("INVALID_EXECUTION_ID");
    const row = await tx.incidentRemediationExecution.findUnique({ where: { id } });
    if (!row) throw new RemediationError("EXECUTION_UNAVAILABLE");
    // Check the browser's reviewed revision on the same row used by the
    // transition. A separate status read could race approval or revocation.
    if (review) {
      requireBinding(row, controller.profile);
      if (review.approvalDigest !== row.approvalDigest) throw new RemediationError("APPROVAL_DIGEST_MISMATCH");
      if (review.version !== undefined && review.version !== row.version) throw new RemediationError("STALE_REVIEW");
    }
    return row;
  }

  function requireOperator(operator) {
    if (typeof operator !== "string" || !operatorPattern.test(operator)) throw new RemediationError("INVALID_OPERATOR");
  }

  function audit(tx, executionId, type, operator, now, details) {
    return tx.incidentRemediationExecutionEvent.create({
      data: { executionId, type, operator, at: new Date(now), details },
    });
  }

  async function move(tx, row, state, operator, now, details = {}, fields = {}, event = state) {
    const updated = await tx.incidentRemediationExecution.updateMany({
      where: { id: row.id, state: row.state, version: row.version },
      data: { ...fields, state, version: { increment: 1 } },
    });
    if (updated.count !== 1) throw new RemediationError("CONCURRENT_CHANGE");
    const recorded = await audit(tx, row.id, event, operator, now, details);
    const saved = await load(row.id, tx);
    if (controller?.memoryEnabled === true && state === "APPLIED") {
      await recordVerifiedMemory(tx, saved, recorded, controller.profile);
    }
    return saved;
  }

  function validateFault(row, candidate, fault, now) {
    if (Math.abs(now - fault.observedAt) > policy.maximumClockSkewMs) {
      throw new RemediationError("SIMULATOR_CLOCK_UNVERIFIED");
    }
    if (row.faultRevision !== fault.revision || row.simulatorInstance !== fault.instanceId) {
      throw new RemediationError("FAULT_REVISION_CONFLICT");
    }
    if (!fault.enabled || fault.changedAt > candidate.earliestSignalAt) {
      throw new RemediationError("FAULT_DOES_NOT_MATCH_EVIDENCE");
    }
  }

  async function request(planId, action, operator) {
    requireOperator(operator);
    actionFault(action);
    if (!isUuid(planId)) throw new RemediationError("INVALID_PLAN_ID");
    planId = planId.toLowerCase();
    const id = digest(executionIdentity({ planId, action }, policy));
    const existing = await table.findUnique({ where: { id } });
    if (existing) {
      requireBinding(existing, controller.profile);
      return existing;
    }
    await prisma.$transaction((tx) => currentCandidate(tx, planId, action, clock(), controller.profile), serializable);
    const fault = await controller.readFault(action);
    return prisma.$transaction(async (tx) => {
      const candidate = await currentCandidate(tx, planId, action, clock(), controller.profile);
      const now = clock();
      const row = {
        id, planId, planInputHash: candidate.plan.inputHash, action, target: TARGET, profile: controller.profile,
        faultRevision: fault.revision, simulatorInstance: fault.instanceId, policyVersion: policy.version, policy,
        requestedBy: operator, requestedAt: new Date(now),
        expiresAt: new Date(Math.min(candidate.expiresAt, now + policy.maximumApprovalMs)),
      };
      if (expired(row, now)) throw new RemediationError("EVIDENCE_STALE_OR_FUTURE");
      validateFault(row, candidate, fault, now);
      row.approvalDigest = approvalDigest(row, policy);
      const { count } = await tx.incidentRemediationExecution.createMany({ data: [row], skipDuplicates: true });
      if (count === 1) await audit(tx, id, "REQUESTED", operator, now, { approvalDigest: row.approvalDigest, fault });
      const saved = await load(id, tx);
      requireBinding(saved, controller.profile);
      return saved;
    }, serializable).catch(async (error) => {
      if (error.code !== "P2034" && error.code !== "P2002") throw error;
      const saved = await load(id);
      requireBinding(saved, controller.profile);
      return saved;
    });
  }

  async function approve(id, reviewedDigest, operator, version) {
    requireOperator(operator);
    const row = await load(id, prisma, { approvalDigest: reviewedDigest, version });
    if (operator.toLowerCase() === row.requestedBy.toLowerCase()) throw new RemediationError("SELF_APPROVAL");
    if (row.state !== "REQUESTED") return row;
    const fault = expired(row, clock()) ? null : await controller.readFault(row.action);
    return prisma.$transaction(async (tx) => {
      const current = await load(id, tx);
      if (current.state !== "REQUESTED") return current;
      if (expired(current, clock())) return move(tx, current, "EXPIRED", operator, clock());
      const candidate = await currentCandidate(tx, current.planId, current.action, clock(), controller.profile);
      if (candidate.plan.inputHash !== current.planInputHash) throw new RemediationError("PLAN_IDENTITY_CHANGED");
      const now = clock();
      if (expired(current, now)) return move(tx, current, "EXPIRED", operator, now);
      validateFault(current, candidate, fault, now);
      return move(tx, current, "APPROVED", operator, now, { approvalDigest: reviewedDigest }, {
        approvedBy: operator, approvedAt: new Date(now),
      });
    }, serializable).catch(async (error) => {
      if (error.code !== "P2034" && error.code !== "CONCURRENT_CHANGE") throw error;
      const current = await load(id);
      if (current.state === "REQUESTED") throw error;
      return current;
    });
  }

  async function reject(id, operator, review) {
    requireOperator(operator);
    return prisma.$transaction(async (tx) => {
      const row = await load(id, tx, review);
      if (!["REQUESTED", "APPROVED"].includes(row.state)) return row;
      const now = clock();
      return move(tx, row, expired(row, now) ? "EXPIRED" : "REJECTED", operator, now);
    });
  }

  async function finish(row, operator, state, outcome, event = state) {
    try {
      const verifying = controller?.memoryEnabled === true && state === "APPLIED" &&
        outcome.recovery?.status === "SYMPTOM_BELOW_THRESHOLD";
      return await prisma.$transaction(
        (tx) => move(tx, row, state, operator, clock(), outcome, { outcome }, event),
        verifying ? serializable : undefined,
      );
    } catch (error) {
      // A concurrent observer may have committed a newer version. An error
      // after commit can also leave this exact transition durably recorded.
      const current = await load(row.id).catch(() => null);
      if (current && current.version > row.version) return current;
      throw error;
    }
  }

  async function preflight(row, operator) {
    try {
      const candidate = await prisma.$transaction((tx) =>
        currentCandidate(tx, row.planId, row.action, clock(), controller.profile), serializable);
      if (candidate.plan.inputHash !== row.planInputHash) throw new RemediationError("PLAN_IDENTITY_CHANGED");
      const fault = await controller.readFault(row.action);
      validateFault(row, candidate, fault, clock());
      const payments = await controller.observePayments(row.action, fault, clock());
      if (payments.status !== "SYMPTOM_PRESENT") throw new RemediationError("LIVE_SYMPTOM_UNVERIFIED");
      return { fault, payments };
    } catch (error) {
      if (!(error instanceof RemediationError) ||
          ["SIMULATOR_UNAVAILABLE", "SIMULATOR_TIMEOUT", "SIMULATOR_CREDENTIAL_REQUIRED",
            "LIVE_SYMPTOM_UNVERIFIED"].includes(error.code)) throw error;
      return finish(row, operator, "BLOCKED", { application: "NOT_SENT", code: error.code });
    }
  }

  async function reserve(row, operator, preAction) {
    return prisma.$transaction(async (tx) => {
      const current = await load(row.id, tx);
      if (current.state !== "APPROVED") return { row: current };
      let now = clock();
      if (expired(current, now)) return { row: await move(tx, current, "EXPIRED", operator, now) };
      try {
        const candidate = await currentCandidate(tx, current.planId, current.action, now, controller.profile);
        now = clock();
        if (expired(current, now)) return { row: await move(tx, current, "EXPIRED", operator, now) };
        if (candidate.plan.inputHash !== current.planInputHash) throw new RemediationError("PLAN_IDENTITY_CHANGED");
        validateFault(current, candidate, preAction.fault, now);
      } catch (error) {
        if (!(error instanceof RemediationError)) throw error;
        const outcome = { application: "NOT_SENT", code: error.code };
        return { row: await move(tx, current, "BLOCKED", operator, now, outcome, { outcome }) };
      }
      const dispatchDeadline = new Date(Math.min(current.expiresAt.getTime(), now + policy.dispatchWindowMs));
      const saved = await move(tx, current, "EXECUTING", operator, now, { dispatchDeadline, preAction }, {
        dispatchDeadline, preAction,
      });
      return { row: saved, reserved: true };
    }, serializable).catch(async (error) => {
      if (!["P2034", "P2002", "CONCURRENT_CHANGE"].includes(error.code)) throw error;
      const current = await load(row.id);
      if (current.state !== "APPROVED") return { row: current };
      throw new RemediationError("TARGET_BUSY_OR_CONCURRENT_CHANGE");
    });
  }

  function receiptMatches(row, fault) {
    return fault.instanceId === row.simulatorInstance && fault.revision !== row.faultRevision &&
      fault.lastExecutionId === row.id && !fault.enabled && fault.changedAt >= row.preAction.fault.observedAt &&
      fault.changedAt < row.dispatchDeadline.getTime();
  }

  async function observeAfter(row, operator, receipt, reconciling = false) {
    const event = reconciling ? "RECONCILED" : undefined;
    const priorApplied = row.state === "APPLIED";
    const base = { application: priorApplied ? "CONFIRMED" : receipt ? "ACKNOWLEDGED" : "UNKNOWN",
      receipt: receipt ?? null, recovery: { status: "UNVERIFIED" } };
    let fault;
    try {
      fault = await controller.readFault(row.action);
      if (Math.abs(clock() - fault.observedAt) > policy.maximumClockSkewMs) {
        throw new RemediationError("SIMULATOR_CLOCK_UNVERIFIED");
      }
    } catch (error) {
      if (!(error instanceof RemediationError)) throw error;
      return finish(row, operator, priorApplied ? "APPLIED" : "UNCERTAIN", {
        ...base, faultVerification: "UNAVAILABLE", code: error.code,
      }, event);
    }
    if (receiptMatches(row, fault)) {
      const recovery = await controller.observePayments(
        row.action, fault, clock(), fault.changedAt + policy.maximumClockSkewMs,
      );
      return finish(row, operator, "APPLIED", { application: "CONFIRMED", receipt: fault, postFault: fault,
        faultVerification: "DISABLED", recovery }, event);
    }
    if (!priorApplied && !receipt && fault.instanceId === row.simulatorInstance &&
        fault.revision === row.faultRevision && fault.enabled && fault.observedAt >= row.dispatchDeadline.getTime()) {
      return finish(row, operator, "BLOCKED", { application: "NOT_APPLIED", postFault: fault,
        code: "UNCHANGED_AFTER_DISPATCH_DEADLINE" }, event);
    }
    return finish(row, operator, priorApplied ? "APPLIED" : "UNCERTAIN", {
      ...base, postFault: fault, faultVerification: "RECEIPT_NOT_OBSERVED",
    }, event);
  }

  async function execute(id, operator, review) {
    requireOperator(operator);
    const approved = await load(id, prisma, review);
    if (approved.state !== "APPROVED") return approved;
    if (approved.approvedBy.toLowerCase() === approved.requestedBy.toLowerCase()) {
      throw new RemediationError("SELF_APPROVAL");
    }
    if (!controller.enabled) throw new RemediationError("EXECUTION_DISABLED");
    requireBinding(approved, controller.profile);
    if (expired(approved, clock())) {
      return prisma.$transaction((tx) => move(tx, approved, "EXPIRED", operator, clock()));
    }
    const preAction = await preflight(approved, operator);
    if (preAction.state === "BLOCKED") return preAction;
    const { row, reserved } = await reserve(approved, operator, preAction);
    if (!reserved) return row;
    if (clock() >= row.dispatchDeadline.getTime()) {
      return finish(row, operator, "BLOCKED", { application: "NOT_SENT", code: "DISPATCH_DEADLINE_EXPIRED" });
    }
    let receipt;
    try {
      receipt = await controller.disableFault(row);
      if (!receiptMatches(row, receipt)) throw new RemediationError("INVALID_SIMULATOR_RECEIPT");
    } catch (error) {
      if (!(error instanceof RemediationError)) throw error;
      return finish(row, operator, knownNoEffect.has(error.code) ? "BLOCKED" : "UNCERTAIN", {
        application: knownNoEffect.has(error.code) ? "NOT_APPLIED" : "UNKNOWN", code: error.code,
      });
    }
    return observeAfter(row, operator, receipt);
  }

  async function reconcile(id, operator, review) {
    requireOperator(operator);
    const row = await load(id, prisma, review);
    if (!["EXECUTING", "UNCERTAIN", "APPLIED"].includes(row.state)) return row;
    if (row.state === "EXECUTING" && clock() < row.dispatchDeadline.getTime() + policy.maximumClockSkewMs) {
      throw new RemediationError("DISPATCH_STILL_ACTIVE");
    }
    if (row.state === "APPLIED" && row.outcome?.recovery?.status === "SYMPTOM_BELOW_THRESHOLD") return row;
    // Reconciliation is available while writes are disabled and keeps the original policy binding.
    requireBinding(row, controller.profile);
    return observeAfter(row, operator, row.outcome?.receipt, true);
  }

  async function status(id) {
    return prisma.$transaction(async (tx) => {
      const row = await load(id, tx);
      const events = await tx.incidentRemediationExecutionEvent.findMany({
        where: { executionId: id }, orderBy: { id: "desc" }, take: 51,
      });
      return { ...row, approvalExpired: expired(row, clock()), auditTruncated: events.length > 50,
        events: events.slice(0, 50).reverse() };
    }, { isolationLevel: "RepeatableRead" });
  }

  return { request, approve, reject, execute, reconcile, status };
}

// Tool definitions and executor. Safety rules (verification gate, own-records-only, lockout)
// are enforced here in code, independent of the system prompt.
import { z } from "zod";
import type { Claim, InsuranceRepository, Policy } from "../domain/types.js";
import type { ToolCall, ToolResult, ToolSpec } from "../llm/types.js";
import { redact, sensitiveValuesFromRecords } from "../privacy/redact.js";
import { addSensitiveValues } from "./transcript.js";
import { TRANSFER_REASONS, type CallSession, type TransferReason } from "./session.js";
import { verifyCaller } from "./verification.js";

interface ToolContext {
  repo: InsuranceRepository;
  session: CallSession;
}

const schemas = {
  verify_identity: z.object({
    full_name: z.string().trim().min(1).max(200).describe("Caller's full name as spoken"),
    date_of_birth: z.string().trim().min(1).max(100).describe("Date of birth as spoken, e.g. 1985-03-14 or March 14, 1985"),
    policy_number: z.string().max(50).nullable().describe("Policy number if the caller has it, else null"),
    phone: z.string().max(50).nullable().describe("Phone number on file if given, else null"),
    zip_code: z.string().max(20).nullable().describe("ZIP code on file if given, else null"),
  }).strict(),
  get_policy_details: z.object({
    product: z.enum(["health", "vehicle"]).nullable().describe("Filter by product, or null for all"),
  }).strict(),
  get_claim_status: z.object({
    claim_number: z.string().max(50).nullable().describe("Claim number like CLM-300101, or null to list recent claims"),
  }).strict(),
  search_faq: z.object({
    query: z.string().trim().min(1).max(500).describe("The caller's question in a few keywords"),
  }).strict(),
  schedule_callback: z.object({
    caller_name: z.string().trim().min(1).max(200),
    phone: z.string().trim().min(7).max(50).describe("Number to call back"),
    reason: z.string().trim().min(1).max(1000).describe("Short reason for the callback"),
    preferred_time: z.string().trim().min(1).max(200).describe("When the caller wants the call, in their words"),
  }).strict(),
  transfer_to_human: z.object({
    reason: z.enum(TRANSFER_REASONS),
    summary: z.string().trim().min(1).max(2000).describe("One or two sentences for the human picking up; no dates of birth or full policy numbers"),
  }).strict(),
  end_call: z.object({ resolved: z.boolean().describe("True if the caller's request was handled") }).strict(),
};

const descriptions: Record<keyof typeof schemas, string> = {
  verify_identity:
    "Verify the caller before sharing any policy or claim details. Needs full name, date of birth, and EITHER the policy number OR both the phone number on file and the ZIP code on file (pass null for what you don't have). If phone is null the caller ID is used as the phone, but the ZIP code must always come from the caller.",
  get_policy_details:
    "Get the verified caller's policy details (plan, status, coverage, deductible, premium, renewal, exclusions). Requires successful verify_identity.",
  get_claim_status:
    "Get status of one of the verified caller's claims by claim number, or list their recent claims when claim_number is null. Requires successful verify_identity.",
  search_faq: "Search general FAQs (office hours, grace periods, deductibles, how to file a claim). No verification needed.",
  schedule_callback: "Book a callback from a licensed agent. Confirm the phone number and preferred time with the caller first.",
  transfer_to_human: "Transfer the caller to a human team member. Tell the caller first.",
  end_call: "End the call after saying goodbye.",
};

// Generated from the zod schemas so the model-facing spec and the validation can't drift.
export const toolSpecs: ToolSpec[] = (Object.keys(schemas) as (keyof typeof schemas)[]).map((name) => {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(schemas[name]);
  return { name, description: descriptions[name], inputSchema: inputSchema as ToolSpec["inputSchema"] };
});

const NOT_VERIFIED = "Caller not verified. Call verify_identity first.";
const CLAIM_NOT_FOUND = "No claim with that number was found on your account.";
const LOCKED_MSG =
  "Verification locked. The call is being transferred to a human automatically. Say one brief handoff line to the caller (no details), then stop.";
const ALREADY_VERIFIED_MSG =
  "Already verified as the current caller; to discuss another person's account they must call themselves.";
const CALL_ENDED = "Call already ended.";
const PHONE_SHAPE = /^[\d+\-().\s]+$/;

const ok = (call: ToolCall, data: unknown): ToolResult => ({
  toolCallId: call.id,
  content: typeof data === "string" ? data : JSON.stringify(data),
});
const err = (call: ToolCall, message: string): ToolResult => ({
  toolCallId: call.id,
  content: message,
  isError: true,
});

const maskPolicy = (n: string): string => `ending in ${n.slice(-4)}`;

function describePolicy(p: Policy) {
  return {
    policy: maskPolicy(p.policyNumber),
    product: p.product,
    plan: p.planName,
    status: p.status,
    effective_date: p.effectiveDate,
    renewal_date: p.renewalDate,
    premium: `$${p.premium.amount} ${p.premium.frequency}, next due ${p.premium.nextDueDate}`,
    deductible: {
      amount: p.deductible.amount,
      met_to_date: p.deductible.metToDate,
      applies: p.product === "health" ? "per year" : "per claim",
    },
    coverage: p.coverage.map((c) => ({ name: c.name, description: c.description, limit: c.limit, cost_share: c.costShare })),
    exclusions: p.exclusions,
    vehicle: p.vehicle ? `${p.vehicle.year} ${p.vehicle.make} ${p.vehicle.model}` : undefined,
  };
}

function describeClaim(c: Claim) {
  return {
    claim_number: c.claimNumber,
    policy: maskPolicy(c.policyNumber),
    product: c.product,
    type: c.type,
    status: c.status,
    filed_date: c.filedDate,
    last_updated: c.lastUpdated,
    amount_claimed: c.amountClaimed,
    amount_approved: c.amountApproved,
    next_step: c.nextStep,
    documents_needed: c.documentsNeeded,
  };
}

/** Mark the call as transferred to a human (Phase 1: simulated). */
export function markTransfer(session: CallSession, reason: TransferReason): void {
  session.outcome = "transferred";
  session.transferReason = reason;
  session.ended = true;
  session.endedAt ??= new Date().toISOString();
}

async function run(ctx: ToolContext, call: ToolCall): Promise<ToolResult> {
  const { repo, session } = ctx;
  if (session.ended) return err(call, CALL_ENDED);
  switch (call.name) {
    case "verify_identity": {
      const p = schemas.verify_identity.safeParse(call.input);
      if (!p.success) return err(call, "Invalid input: need full_name, date_of_birth, policy_number, phone, zip_code (null for any you don't have).");
      const i = p.data;
      const phone = i.phone?.trim() || session.callerPhone;
      const r = verifyCaller(repo, session, {
        fullName: i.full_name,
        dateOfBirth: i.date_of_birth,
        policyNumber: i.policy_number?.trim() || undefined,
        phone,
        zip: i.zip_code?.trim() || undefined, // never taken from caller ID
      });
      if (r.ok) {
        return ok(call, {
          verified: true,
          first_name: r.holder.firstName,
          products: [...new Set(repo.listPolicies(r.holder.id).map((x) => x.product))],
        });
      }
      if ("alreadyVerified" in r) return ok(call, ALREADY_VERIFIED_MSG);
      if (r.locked) {
        if (!session.ended) markTransfer(session, "failed_verification");
        return ok(call, { verified: false, attempts_remaining: 0, instruction: LOCKED_MSG });
      }
      return ok(call, {
        verified: false,
        attempts_remaining: r.attemptsRemaining,
        instruction: "Details did not match. Ask the caller to check and try again. Do not say which detail was wrong.",
      });
    }
    case "get_policy_details": {
      const p = schemas.get_policy_details.safeParse(call.input);
      if (!p.success) return err(call, "Invalid input: product must be health, vehicle or null.");
      const holderId = session.verifiedHolderId;
      if (!holderId) return err(call, NOT_VERIFIED);
      const policies = repo
        .listPolicies(holderId)
        .filter((x) => x.holderId === holderId && (!p.data.product || x.product === p.data.product));
      addSensitiveValues(session, sensitiveValuesFromRecords({ policyholder: repo.getPolicyholder(holderId), policies }));
      if (policies.length === 0) return ok(call, "No matching policies found on this account.");
      return ok(call, { policies: policies.map(describePolicy) });
    }
    case "get_claim_status": {
      const p = schemas.get_claim_status.safeParse(call.input);
      if (!p.success) return err(call, "Invalid input: claim_number must be a string or null.");
      const holderId = session.verifiedHolderId;
      if (!holderId) return err(call, NOT_VERIFIED);
      const num = p.data.claim_number?.trim();
      let claims: Claim[];
      if (num) {
        const c = repo.getClaim(num);
        // Same answer whether the claim doesn't exist or belongs to someone else.
        if (!c || c.holderId !== holderId) return ok(call, CLAIM_NOT_FOUND);
        claims = [c];
      } else {
        claims = repo
          .listClaims(holderId)
          .filter((c) => c.holderId === holderId)
          .sort((a, b) => b.filedDate.localeCompare(a.filedDate))
          .slice(0, 5);
        if (claims.length === 0) return ok(call, "There are no claims on this account.");
      }
      addSensitiveValues(session, sensitiveValuesFromRecords({ claims }));
      return ok(call, { claims: claims.map(describeClaim), note: "A licensed agent makes final determinations." });
    }
    case "search_faq": {
      const p = schemas.search_faq.safeParse(call.input);
      if (!p.success) return err(call, "Invalid input: query must be a non-empty string.");
      // Verified callers only see FAQs for products they hold; search extra, then trim to 3.
      const held = session.verifiedHolderId
        ? new Set(repo.listPolicies(session.verifiedHolderId).map((x) => x.product))
        : undefined;
      const faqs = repo
        .searchFaqs(p.data.query, 10)
        .filter((f) => !held || !f.product || held.has(f.product))
        .slice(0, 3);
      if (faqs.length === 0) return ok(call, "No matching FAQ found. Offer a callback or transfer.");
      return ok(call, { results: faqs.map((f) => ({ question: f.question, answer: f.answer })) });
    }
    case "schedule_callback": {
      const p = schemas.schedule_callback.safeParse(call.input);
      if (!p.success) return err(call, "Invalid input: need caller_name, phone, reason, preferred_time.");
      const digits = p.data.phone.replace(/\D/g, "").length;
      if (!PHONE_SHAPE.test(p.data.phone) || digits < 7 || digits > 15) {
        return err(call, "Invalid phone number. Ask the caller to repeat the number to call back.");
      }
      const cb = repo.createCallback({
        holderId: session.verifiedHolderId, // never taken from tool input
        callerName: redact(p.data.caller_name, session.sensitiveValues),
        phone: p.data.phone,
        reason: redact(p.data.reason, session.sensitiveValues),
        preferredTime: redact(p.data.preferred_time, session.sensitiveValues),
      });
      session.callbackId = cb.id;
      if (session.outcome !== "transferred") session.outcome = "callback_scheduled";
      return ok(call, {
        scheduled: true,
        callback_id: cb.id,
        preferred_time: cb.preferredTime,
        note: "A licensed agent will call back. A text confirmation will be added in Phase 3; do not promise one now.",
      });
    }
    case "transfer_to_human": {
      const p = schemas.transfer_to_human.safeParse(call.input);
      if (!p.success) return err(call, `Invalid input: reason must be one of ${TRANSFER_REASONS.join(", ")}; summary required.`);
      markTransfer(session, p.data.reason);
      session.transferSummary = redact(p.data.summary, session.sensitiveValues);
      return ok(call, "Transfer initiated (simulated). Tell the caller they are being connected, then say goodbye.");
    }
    case "end_call": {
      const p = schemas.end_call.safeParse(call.input);
      if (!p.success) return err(call, "Invalid input: resolved must be true or false.");
      session.ended = true;
      session.endedAt ??= new Date().toISOString();
      if (session.outcome !== "callback_scheduled" && session.outcome !== "transferred") {
        session.outcome = p.data.resolved ? "resolved" : "abandoned";
      }
      return ok(call, "Call ended.");
    }
    default:
      return err(call, `Unknown tool "${call.name}".`);
  }
}

export async function executeTool(ctx: ToolContext, call: ToolCall): Promise<ToolResult> {
  try {
    return await run(ctx, call);
  } catch {
    return err(call, "The tool failed unexpectedly. Apologise and offer a callback or transfer.");
  }
}

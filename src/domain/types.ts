// Domain model for Harborline Insurance (fictional). All data is fake.
// SHARED CONTRACT — owned by the lead. Do not change without the lead's approval.

export type ProductLine = "health" | "vehicle";

/** ISO date "YYYY-MM-DD". */
export type IsoDate = string;
/** ISO timestamp, e.g. new Date().toISOString(). */
export type IsoDateTime = string;

export interface Policyholder {
  id: string; // "PH-0001"
  firstName: string;
  lastName: string;
  dateOfBirth: IsoDate;
  phone: string; // E.164, e.g. "+15555550123"
  email: string;
  zip: string;
}

export interface CoverageItem {
  name: string; // "Emergency room", "Collision"
  description: string;
  limit?: string; // "$50,000 per accident"
  costShare?: string; // "$250 copay after deductible", "20% coinsurance"
}

export type PolicyStatus = "active" | "pending_renewal" | "lapsed" | "cancelled";

export interface Policy {
  /** Health: "HL-H-######", Vehicle: "HL-V-######". */
  policyNumber: string;
  holderId: string;
  product: ProductLine;
  planName: string; // "Harborline Silver PPO", "Harborline Full Coverage Auto"
  status: PolicyStatus;
  effectiveDate: IsoDate;
  renewalDate: IsoDate;
  premium: {
    amount: number; // USD
    frequency: "monthly" | "quarterly" | "annual";
    nextDueDate: IsoDate;
  };
  deductible: {
    amount: number; // USD per year (health) or per claim (vehicle)
    metToDate?: number; // health only
  };
  coverage: CoverageItem[];
  exclusions: string[];
  vehicle?: { year: number; make: string; model: string; vinLast4: string };
}

export type ClaimStatus =
  | "received"
  | "under_review"
  | "awaiting_documents"
  | "approved"
  | "paid"
  | "denied"
  | "closed";

export interface Claim {
  /** "CLM-######" */
  claimNumber: string;
  policyNumber: string;
  holderId: string;
  product: ProductLine;
  incidentDate: IsoDate;
  filedDate: IsoDate;
  /** Short category, e.g. "Collision", "Outpatient visit". */
  type: string;
  /** Free text; for health claims this is sensitive health information. */
  description: string;
  status: ClaimStatus;
  amountClaimed: number;
  amountApproved?: number;
  lastUpdated: IsoDate;
  /** What happens next, phrased so the agent can read it to the caller. */
  nextStep: string;
  documentsNeeded?: string[];
}

export interface Faq {
  id: string;
  question: string;
  answer: string;
  tags: string[];
  product?: ProductLine; // omitted = applies to both
}

export interface CallbackRequest {
  id: string; // "CB-0001"
  holderId?: string; // set only when the caller was verified
  callerName: string;
  phone: string;
  reason: string;
  preferredTime: string; // free text from caller, e.g. "tomorrow after 2pm"
  createdAt: IsoDateTime;
  status: "scheduled" | "completed" | "cancelled";
}

/** Read/write access to company data. In-memory for Phase 1; swappable for a DB later. */
export interface InsuranceRepository {
  getPolicyholder(id: string): Policyholder | undefined;
  /** Phone lookup; normalises formatting (spaces, dashes, missing +1). */
  findPolicyholdersByPhone(phone: string): Policyholder[];
  /** Case-insensitive; tolerates missing dashes, e.g. "hlh100234". */
  getPolicy(policyNumber: string): Policy | undefined;
  listPolicies(holderId: string): Policy[];
  /** Case-insensitive; tolerates missing dashes. */
  getClaim(claimNumber: string): Claim | undefined;
  listClaims(holderId: string): Claim[];
  /** Keyword search over question, answer and tags; best match first. */
  searchFaqs(query: string, limit?: number): Faq[];
  createCallback(input: Omit<CallbackRequest, "id" | "createdAt" | "status">): CallbackRequest;
  listCallbacks(): CallbackRequest[];
}

import type { CallbackRequest, Claim, Faq, InsuranceRepository, Policy, Policyholder } from "../domain/types.js";
import { seedClaims, seedFaqs, seedPolicies, seedPolicyholders } from "./seed.js";

interface RepositorySeed {
  policyholders: Policyholder[];
  policies: Policy[];
  claims: Claim[];
  faqs: Faq[];
}

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "at", "for", "is", "are", "am", "was", "were", "be",
  "do", "does", "did", "i", "you", "your", "my", "me", "we", "it", "this", "that", "what", "when", "how",
  "can", "could", "would", "should", "with", "if", "so", "about", "have", "has", "get", "there", "any",
]);

export function normalizePhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  // A leading "+" means the country code is already included — only assume US for bare 10-digit input.
  if (digits.length === 10 && !phone.trim().startsWith("+")) return `+1${digits}`;
  return `+${digits}`;
}

function normalizeKey(value: string): string {
  return value.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
}

function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (!raw || STOPWORDS.has(raw)) continue;
    out.push(stem(raw));
  }
  return out;
}

function stem(word: string): string {
  return word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

const clone = <T>(value: T): T => structuredClone(value);

export class InMemoryRepository implements InsuranceRepository {
  private readonly policyholders: Policyholder[];
  private readonly policies: Policy[];
  private readonly claims: Claim[];
  private readonly faqs: Faq[];
  private readonly callbacks: CallbackRequest[] = [];

  constructor(seed?: RepositorySeed) {
    const s = seed ?? {
      policyholders: seedPolicyholders,
      policies: seedPolicies,
      claims: seedClaims,
      faqs: seedFaqs,
    };
    this.policyholders = clone(s.policyholders);
    this.policies = clone(s.policies);
    this.claims = clone(s.claims);
    this.faqs = clone(s.faqs);
  }

  getPolicyholder(id: string): Policyholder | undefined {
    const found = this.policyholders.find((p) => p.id.toUpperCase() === id.trim().toUpperCase());
    return found && clone(found);
  }

  findPolicyholdersByPhone(phone: string): Policyholder[] {
    const target = normalizePhone(phone);
    return this.policyholders.filter((p) => normalizePhone(p.phone) === target).map(clone);
  }

  getPolicy(policyNumber: string): Policy | undefined {
    const key = normalizeKey(policyNumber);
    const found = this.policies.find((p) => normalizeKey(p.policyNumber) === key);
    return found && clone(found);
  }

  listPolicies(holderId: string): Policy[] {
    return this.policies.filter((p) => p.holderId === holderId).map(clone);
  }

  getClaim(claimNumber: string): Claim | undefined {
    const key = normalizeKey(claimNumber);
    const found = this.claims.find((c) => normalizeKey(c.claimNumber) === key);
    return found && clone(found);
  }

  listClaims(holderId: string): Claim[] {
    return this.claims.filter((c) => c.holderId === holderId).map(clone);
  }

  searchFaqs(query: string, limit = 3): Faq[] {
    const tokens = [...new Set(tokenize(query))];
    if (tokens.length === 0) return [];
    const scored: { faq: Faq; score: number }[] = [];
    for (const faq of this.faqs) {
      const tags = new Set(faq.tags.flatMap(tokenize));
      const question = new Set(tokenize(faq.question));
      const answer = new Set(tokenize(faq.answer));
      let score = 0;
      for (const t of tokens) {
        if (tags.has(t)) score += 3;
        if (question.has(t)) score += 2;
        if (answer.has(t)) score += 1;
      }
      if (score > 0) scored.push({ faq, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, Math.max(0, limit)).map((s) => clone(s.faq));
  }

  createCallback(input: Omit<CallbackRequest, "id" | "createdAt" | "status">): CallbackRequest {
    // shortcut: ids restart per process, upgrade to a DB sequence/UUID when a real store lands in Phase 3.
    const cb: CallbackRequest = {
      ...input,
      id: `CB-${String(this.callbacks.length + 1).padStart(4, "0")}`,
      createdAt: new Date().toISOString(),
      status: "scheduled",
    };
    this.callbacks.push(cb);
    return clone(cb);
  }

  listCallbacks(): CallbackRequest[] {
    return this.callbacks.map(clone);
  }
}

export function createRepository(): InsuranceRepository {
  return new InMemoryRepository();
}

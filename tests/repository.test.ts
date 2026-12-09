import { describe, expect, it } from "vitest";
import { InMemoryRepository, createRepository } from "../src/data/repository.js";
import { seedClaims, seedFaqs, seedPolicies, seedPolicyholders } from "../src/data/seed.js";
import type { ClaimStatus } from "../src/domain/types.js";

describe("InMemoryRepository", () => {
  const repo = createRepository();

  it("looks up policyholders by id", () => {
    expect(repo.getPolicyholder("PH-0001")?.lastName).toBe("Gonzalez");
    expect(repo.getPolicyholder("PH-9999")).toBeUndefined();
  });

  it("normalises phone formats", () => {
    for (const p of ["+15555550101", "5555550101", "(555) 555-0101", "1-555-555-0101", "+1 555 555 0101"]) {
      expect(repo.findPolicyholdersByPhone(p).map((h) => h.id)).toEqual(["PH-0001"]);
    }
    expect(repo.findPolicyholdersByPhone("5555559999")).toEqual([]);
  });

  it("returns both members of a household sharing a phone", () => {
    const ids = repo.findPolicyholdersByPhone("555-555-0107").map((h) => h.id).sort();
    expect(ids).toEqual(["PH-0007", "PH-0008"]);
  });

  it("finds policies tolerant of case, dashes and spaces", () => {
    for (const q of ["HL-H-100234", "hl h 100234", "HLH100234", " hl-h100234 "]) {
      expect(repo.getPolicy(q)?.policyNumber).toBe("HL-H-100234");
    }
    expect(repo.getPolicy("HL-H-999999")).toBeUndefined();
  });

  it("finds claims tolerant of formats", () => {
    for (const q of ["CLM-300101", "clm300101", "clm 300101"]) {
      expect(repo.getClaim(q)?.claimNumber).toBe("CLM-300101");
    }
    expect(repo.getClaim("CLM-000000")).toBeUndefined();
  });

  it("scopes listPolicies and listClaims by holder", () => {
    const pols = repo.listPolicies("PH-0001");
    expect(pols.map((p) => p.policyNumber).sort()).toEqual(["HL-H-100234", "HL-V-200451"]);
    expect(repo.listClaims("PH-0001").every((c) => c.holderId === "PH-0001")).toBe(true);
    expect(repo.listClaims("PH-0001").length).toBe(2);
    expect(repo.listPolicies("PH-9999")).toEqual([]);
  });

  it("returns office hours for 'what time are you open'", () => {
    const res = repo.searchFaqs("what time are you open");
    expect(res[0]?.id).toBe("FAQ-001");
  });

  it("respects limit and returns nothing for gibberish", () => {
    expect(repo.searchFaqs("claim", 2).length).toBeLessThanOrEqual(2);
    expect(repo.searchFaqs("zzzqqq")).toEqual([]);
    expect(repo.searchFaqs("the and of")).toEqual([]);
  });

  it("finds roadside number", () => {
    expect(repo.searchFaqs("roadside assistance number")[0]?.answer).toContain("1-800-555-0199");
  });

  it("creates and lists callbacks", () => {
    const r = new InMemoryRepository();
    const a = r.createCallback({ callerName: "A", phone: "+15555550101", reason: "cancel", preferredTime: "tomorrow", holderId: "PH-0001" });
    const b = r.createCallback({ callerName: "B", phone: "+15555550102", reason: "address", preferredTime: "Friday" });
    expect(a.id).toBe("CB-0001");
    expect(b.id).toBe("CB-0002");
    expect(a.status).toBe("scheduled");
    expect(Number.isNaN(Date.parse(a.createdAt))).toBe(false);
    expect(r.listCallbacks()).toHaveLength(2);
    expect(createRepository().listCallbacks()).toHaveLength(0);
  });

  it("does not let callers mutate seed data", () => {
    const r = new InMemoryRepository();
    r.getPolicyholder("PH-0001")!.firstName = "Hacked";
    expect(new InMemoryRepository().getPolicyholder("PH-0001")?.firstName).toBe("Maria");
    expect(r.getPolicyholder("PH-0001")?.firstName).toBe("Maria");
    expect(seedPolicyholders[0]?.firstName).toBe("Maria");
  });
});

describe("seed data integrity", () => {
  it("has expected counts and unique keys", () => {
    expect(seedPolicyholders).toHaveLength(8);
    expect(seedPolicies.length).toBeGreaterThanOrEqual(11);
    expect(seedClaims.length).toBeGreaterThanOrEqual(10);
    expect(seedFaqs.length).toBeGreaterThanOrEqual(15);
    expect(new Set(seedPolicies.map((p) => p.policyNumber)).size).toBe(seedPolicies.length);
    expect(new Set(seedClaims.map((c) => c.claimNumber)).size).toBe(seedClaims.length);
  });

  it("policies reference real holders and use correct formats", () => {
    const ids = new Set(seedPolicyholders.map((h) => h.id));
    for (const p of seedPolicies) {
      expect(ids.has(p.holderId)).toBe(true);
      expect(p.policyNumber).toMatch(p.product === "health" ? /^HL-H-\d{6}$/ : /^HL-V-\d{6}$/);
      if (p.product === "vehicle") expect(p.vehicle).toBeDefined();
    }
  });

  it("claims reference real policies with matching holder and product", () => {
    for (const c of seedClaims) {
      expect(c.claimNumber).toMatch(/^CLM-\d{6}$/);
      const pol = seedPolicies.find((p) => p.policyNumber === c.policyNumber);
      expect(pol).toBeDefined();
      expect(pol?.holderId).toBe(c.holderId);
      expect(pol?.product).toBe(c.product);
      if (c.status === "awaiting_documents") expect(c.documentsNeeded?.length).toBeGreaterThan(0);
    }
  });

  it("represents every claim status", () => {
    const all: ClaimStatus[] = ["received", "under_review", "awaiting_documents", "approved", "paid", "denied", "closed"];
    const present = new Set(seedClaims.map((c) => c.status));
    for (const s of all) expect(present.has(s)).toBe(true);
  });

  it("phones are fake 555-01xx and emails use example.com", () => {
    for (const h of seedPolicyholders) {
      expect(h.phone).toMatch(/^\+1555555\d{4}$/);
      expect(h.email.endsWith("@example.com")).toBe(true);
    }
  });
});

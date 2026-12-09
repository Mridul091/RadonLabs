import { describe, expect, it } from "vitest";
import { executeTool, toolSpecs } from "../src/agent/tools.js";
import { createSession, type CallSession } from "../src/agent/session.js";
import { parseDateOfBirth } from "../src/agent/verification.js";
import { InMemoryRepository } from "../src/data/repository.js";
import { seedClaims, seedFaqs, seedPolicies, seedPolicyholders } from "../src/data/seed.js";

let n = 0;
function setup(callerPhone?: string) {
  const repo = new InMemoryRepository();
  const session = createSession("text", callerPhone);
  const run = (name: string, input: unknown) => executeTool({ repo, session }, { id: `t${++n}`, name, input });
  return { repo, session, run };
}
const maria = (extra: object = {}) => ({
  full_name: "Maria Gonzalez",
  date_of_birth: "1984-03-17",
  policy_number: "HL-H-100234",
  phone: null,
  zip_code: null,
  ...extra,
});
const verified = async (s: ReturnType<typeof setup>) => {
  await s.run("verify_identity", maria());
  expect(s.session.verifiedHolderId).toBe("PH-0001");
};

describe("verification gate", () => {
  it("refuses policy and claim tools before verification", async () => {
    const { run } = setup();
    for (const [name, input] of [
      ["get_policy_details", { product: null }],
      ["get_claim_status", { claim_number: null }],
      ["get_claim_status", { claim_number: "CLM-300101" }],
    ] as const) {
      const r = await run(name, input);
      expect(r.isError).toBe(true);
      expect(r.content).toBe("Caller not verified. Call verify_identity first.");
    }
  });

  it("verifies via policy number", async () => {
    const s = setup();
    const r = await s.run("verify_identity", maria());
    expect(JSON.parse(r.content)).toMatchObject({ verified: true, first_name: "Maria", products: ["health", "vehicle"] });
    expect(r.content).not.toContain("HL-");
  });

  it("verifies via phone, with name variants and date formats", async () => {
    const s = setup();
    await s.run("verify_identity", {
      full_name: "Gonzalez, Maria",
      date_of_birth: "March 17, 1984",
      policy_number: null,
      phone: "(555) 555-0101",
      zip_code: "02116",
    });
    expect(s.session.verifiedHolderId).toBe("PH-0001");
  });

  it("verifies via caller ID when phone is null", async () => {
    const s = setup("+15555550101");
    await s.run("verify_identity", maria({ policy_number: null, zip_code: "02116-4455", date_of_birth: "3/17/84", full_name: "maria  elena GONZALEZ" }));
    expect(s.session.verifiedHolderId).toBe("PH-0001");
  });

  it("picks the right person on a shared household phone", async () => {
    const a = setup("+15555550107");
    await a.run("verify_identity", { full_name: "Omar Rahman", date_of_birth: "1987-08-09", policy_number: null, phone: null, zip_code: "77002" });
    expect(a.session.verifiedHolderId).toBe("PH-0008");
    const b = setup("+15555550107");
    await b.run("verify_identity", { full_name: "Aisha Rahman", date_of_birth: "21 May 1990", policy_number: null, phone: null, zip_code: "77002" });
    expect(b.session.verifiedHolderId).toBe("PH-0007");
    // Omar's name with Aisha's DOB must fail.
    const c = setup("+15555550107");
    await c.run("verify_identity", { full_name: "Omar Rahman", date_of_birth: "1990-05-21", policy_number: null, phone: null, zip_code: "77002" });
    expect(c.session.verifiedHolderId).toBeUndefined();
  });

  it("rejects a policy number belonging to someone else", async () => {
    const s = setup();
    await s.run("verify_identity", maria({ policy_number: "HL-H-100311" }));
    expect(s.session.verifiedHolderId).toBeUndefined();
  });

  it("fails on wrong DOB, locks after 3, and ignores a correct 4th attempt", async () => {
    const s = setup();
    const r1 = JSON.parse((await s.run("verify_identity", maria({ date_of_birth: "1984-03-18" }))).content);
    expect(r1).toMatchObject({ verified: false, attempts_remaining: 2 });
    await s.run("verify_identity", maria({ date_of_birth: "1990-01-01" }));
    const r3 = await s.run("verify_identity", maria({ date_of_birth: "garbage" }));
    expect(r3.content).toContain("Verification locked");
    expect(s.session).toMatchObject({ ended: true, outcome: "transferred", transferReason: "failed_verification" });
    const r4 = await s.run("verify_identity", maria());
    expect(r4).toMatchObject({ content: "Call already ended.", isError: true });
    expect(s.session.verifiedHolderId).toBeUndefined();
    expect(s.session.failedVerificationAttempts).toBe(3);
    // failed attempts are scrubbed
    expect(s.session.sensitiveValues.has("1984-03-18")).toBe(true);
  });

  it("requires ZIP with phone; caller ID never replaces it", async () => {
    const a = setup("+15555550101");
    await a.run("verify_identity", maria({ policy_number: null }));
    expect(a.session.verifiedHolderId).toBeUndefined();
    const b = setup();
    await b.run("verify_identity", maria({ policy_number: null, phone: "555-555-0101", zip_code: "99999" }));
    expect(b.session.verifiedHolderId).toBeUndefined();
    const c = setup();
    await c.run("verify_identity", maria({ policy_number: null, phone: "555-555-0101", zip_code: "02116" }));
    expect(c.session.verifiedHolderId).toBe("PH-0001");
  });

  it("a wrong policy number does not fall through to phone + ZIP", async () => {
    const s = setup("+15555550101");
    await s.run("verify_identity", maria({ policy_number: "HL-H-100311", zip_code: "02116" }));
    expect(s.session.verifiedHolderId).toBeUndefined();
    expect(s.session.failedVerificationAttempts).toBe(1);
  });

  it("household member's name+DOB without ZIP or policy fails", async () => {
    const s = setup("+15555550107");
    await s.run("verify_identity", { full_name: "Aisha Rahman", date_of_birth: "1990-05-21", policy_number: null, phone: null, zip_code: null });
    expect(s.session.verifiedHolderId).toBeUndefined();
  });

  it("once verified, another holder is refused without counting an attempt; same holder is a no-op", async () => {
    const s = setup();
    await verified(s);
    const r = await s.run("verify_identity", {
      full_name: "James O'Connor", date_of_birth: "1971-09-02", policy_number: null, phone: "555-555-0102", zip_code: "60614",
    });
    expect(r.content).toBe("Already verified as the current caller; to discuss another person's account they must call themselves.");
    expect(s.session.verifiedHolderId).toBe("PH-0001");
    expect(s.session.failedVerificationAttempts).toBe(0);
    const again = JSON.parse((await s.run("verify_identity", maria())).content);
    expect(again.verified).toBe(true);
    expect(s.session.verifiedHolderId).toBe("PH-0001");
  });

  it("name matching: diacritics, exact first name, hyphen variants", async () => {
    const withFirst = (firstName: string) => {
      const repo = new InMemoryRepository({
        policyholders: seedPolicyholders.map((h) => (h.id === "PH-0004" ? { ...h, firstName } : h)),
        policies: seedPolicies, claims: seedClaims, faqs: seedFaqs,
      });
      const session = createSession("text");
      return { session, run: (name: string, input: unknown) => executeTool({ repo, session }, { id: `t${++n}`, name, input }) };
    };
    const jose = withFirst("José");
    await jose.run("verify_identity", { full_name: "Jose Washington", date_of_birth: "1988-06-08", policy_number: null, phone: "555-555-0104", zip_code: "30308" });
    expect(jose.session.verifiedHolderId).toBe("PH-0004");
    const longer = withFirst("John");
    await longer.run("verify_identity", { full_name: "Johnathan Washington", date_of_birth: "1988-06-08", policy_number: null, phone: "555-555-0104", zip_code: "30308" });
    expect(longer.session.verifiedHolderId).toBeUndefined();
    const mei = setup();
    await mei.run("verify_identity", { full_name: "Mei Ling Chen", date_of_birth: "1979-01-30", policy_number: null, phone: "555-555-0105", zip_code: "98103" });
    expect(mei.session.verifiedHolderId).toBe("PH-0005");
  });

  it("parses date formats", () => {
    expect(parseDateOfBirth("17/03/1984")).toBe("1984-03-17");
    expect(parseDateOfBirth("17-Mar-1984")).toBe("1984-03-17");
    expect(parseDateOfBirth("03/04/1984")).toBe("1984-03-04");
    for (const d of ["1985-03-14", "03/14/1985", "3/14/85", "March 14, 1985", "14 March 1985", "Mar 14th, 1985"]) {
      expect(parseDateOfBirth(d)).toBe("1985-03-14");
    }
    expect(parseDateOfBirth("02/30/1985")).toBeUndefined();
  });
});

describe("data tools", () => {
  it("masks policy numbers and returns only the verified holder's policies", async () => {
    const s = setup();
    await verified(s);
    const r = await s.run("get_policy_details", { product: null });
    expect(r.content).toContain("ending in 0234");
    expect(r.content).toContain("ending in 0451");
    expect(r.content).not.toContain("HL-H-100234");
    expect(r.content).not.toContain("100311");
    expect(r.content).toContain("Subaru");
    expect(JSON.parse(r.content).policies).toHaveLength(2);
    const h = JSON.parse((await s.run("get_policy_details", { product: "health" })).content);
    expect(h.policies).toHaveLength(1);
  });

  it("gives the same generic answer for another holder's claim and a nonexistent claim", async () => {
    const s = setup();
    await verified(s);
    const other = await s.run("get_claim_status", { claim_number: "CLM-300103" });
    const none = await s.run("get_claim_status", { claim_number: "CLM-999999" });
    expect(other.content).toBe(none.content);
    expect(other.content).toContain("No claim with that number was found on your account");
    expect(other.content).not.toContain("Colonoscopy");
  });

  it("never returns another holder's claim, whichever way it is addressed", async () => {
    const s = setup("+15555550102");
    await s.run("verify_identity", { full_name: "James O'Connor", date_of_birth: "1971-09-02", policy_number: null, phone: null, zip_code: "60614" });
    expect(s.session.verifiedHolderId).toBe("PH-0002");
    for (const num of ["CLM-300101", "clm300101", "CLM-000000"]) {
      expect((await s.run("get_claim_status", { claim_number: num })).content).toBe(
        "No claim with that number was found on your account.",
      );
    }
    const pol = await s.run("get_policy_details", { product: null });
    expect(pol.content).not.toContain("0234");
    expect(pol.content).not.toContain("Gold PPO");
  });

  it("redacts callback reason/preferred time and ignores holder id in input", async () => {
    const s = setup();
    await verified(s);
    await s.run("schedule_callback", {
      caller_name: "Maria", phone: "555-555-0101", reason: "about MRI of left knee, policy HL-H-100234",
      preferred_time: "after 2pm",
    });
    const bad = await s.run("schedule_callback", {
      caller_name: "M", phone: "555-555-0101", reason: "x", preferred_time: "y", holderId: "PH-0002",
    });
    expect(bad.isError).toBe(true);
    expect(s.repo.listCallbacks()).toHaveLength(1);
    const cb = s.repo.listCallbacks()[0]!;
    expect(cb.reason).not.toContain("MRI of left knee");
    expect(cb.reason).not.toContain("HL-H-100234");
    expect(cb.holderId).toBe("PH-0001");
  });

  it("schedule_callback redacts caller_name, validates phone, refuses after the call ended", async () => {
    const s = setup();
    await verified(s);
    await s.run("schedule_callback", { caller_name: "Maria HL-H-100234", phone: "+1 (555) 555-0101", reason: "x", preferred_time: "now" });
    expect(s.repo.listCallbacks()[0]!.callerName).not.toContain("HL-H-100234");
    for (const phone of ["call me maybe", "12345", "1".repeat(16)]) {
      const r = await s.run("schedule_callback", { caller_name: "M", phone, reason: "x", preferred_time: "y" });
      expect(r.isError).toBe(true);
    }
    expect(s.repo.listCallbacks()).toHaveLength(1);
    await s.run("transfer_to_human", { reason: "caller_request", summary: "DOB 1984-03-17, policy HL-H-100234" });
    const after = await s.run("schedule_callback", { caller_name: "M", phone: "555-555-0101", reason: "x", preferred_time: "y" });
    expect(after).toMatchObject({ isError: true, content: "Call already ended." });
    expect(s.session.outcome).toBe("transferred");
    expect(s.session.transferSummary).toBeDefined();
    expect(s.session.transferSummary).not.toContain("1984-03-17");
    expect(s.session.transferSummary).not.toContain("HL-H-100234");
  });

  it("nullable enum uses anyOf", () => {
    const spec = toolSpecs.find((t) => t.name === "get_policy_details")!;
    expect(spec.inputSchema.properties.product).toMatchObject({ anyOf: [{ type: "string", enum: ["health", "vehicle"] }, { type: "null" }] });
  });

  it("returns own claims, most recent first, without health descriptions", async () => {
    const s = setup();
    await verified(s);
    const r = JSON.parse((await s.run("get_claim_status", { claim_number: null })).content);
    expect(r.claims).toHaveLength(2);
    const dates = r.claims.map((c: { filed_date: string }) => c.filed_date);
    expect([...dates].sort().reverse()).toEqual(dates);
    const one = await s.run("get_claim_status", { claim_number: "clm300101" });
    expect(one.content).toContain("under_review");
    expect(one.content).not.toContain("MRI of left knee");
    expect(s.session.sensitiveValues.has("MRI of left knee")).toBe(true);
  });

  it("search_faq needs no verification", async () => {
    const { run } = setup();
    const r = await run("search_faq", { query: "office hours" });
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(r.content).results.length).toBeGreaterThan(0);
  });

  it("search_faq hides FAQs for products the verified caller does not hold", async () => {
    const s = setup();
    const roadside = async () => JSON.parse((await s.run("search_faq", { query: "roadside towing" })).content).results ?? [];
    expect((await roadside()).length).toBeGreaterThan(0);
    await s.run("verify_identity", { full_name: "James O'Connor", date_of_birth: "1971-09-02", policy_number: "HL-H-100311", phone: null, zip_code: null });
    expect(s.session.verifiedHolderId).toBe("PH-0002"); // health only
    expect((await s.run("search_faq", { query: "roadside towing" })).content).not.toMatch(/roadside|tow/i);
  });

  it("schedule_callback sets outcome; holderId only when verified", async () => {
    const s = setup();
    const r = await s.run("schedule_callback", { caller_name: "Sam", phone: "555-555-0199", reason: "billing", preferred_time: "tomorrow 2pm" });
    expect(JSON.parse(r.content).callback_id).toBe("CB-0001");
    expect(s.session).toMatchObject({ callbackId: "CB-0001", outcome: "callback_scheduled" });
    expect(s.repo.listCallbacks()[0]!.holderId).toBeUndefined();
    const v = setup();
    await verified(v);
    await v.run("schedule_callback", { caller_name: "Maria", phone: "555-555-0101", reason: "x", preferred_time: "now" });
    expect(v.repo.listCallbacks()[0]!.holderId).toBe("PH-0001");
  });

  it("transfer_to_human and end_call set state", async () => {
    const s = setup();
    const r = await s.run("transfer_to_human", { reason: "upset_caller", summary: "angry" });
    expect(r.content).toContain("Transfer initiated (simulated)");
    expect(s.session).toMatchObject({ outcome: "transferred", transferReason: "upset_caller", ended: true });
    await s.run("end_call", { resolved: true });
    expect(s.session.outcome).toBe("transferred");
    const e = setup();
    await e.run("end_call", { resolved: true });
    expect(e.session.outcome).toBe("resolved");
    const f = setup();
    await f.run("end_call", { resolved: false });
    expect(f.session.outcome).toBe("abandoned");
  });

  it("returns isError for invalid input and unknown tools", async () => {
    const { run, session } = setup();
    expect((await run("verify_identity", { full_name: "x" })).isError).toBe(true);
    expect((await run("verify_identity", "nope")).isError).toBe(true);
    expect((await run("transfer_to_human", { reason: "bogus", summary: "s" })).isError).toBe(true);
    expect((await run("search_faq", { query: "", extra: 1 })).isError).toBe(true);
    expect((await run("delete_everything", {})).isError).toBe(true);
    expect(session.ended).toBe(false);
  });
});

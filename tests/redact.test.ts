import { describe, expect, it } from "vitest";
import { identityValues, redact, sensitiveValuesFromRecords } from "../src/privacy/redact.js";
import { addSensitiveValues, recordTurn, redactForLog } from "../src/agent/transcript.js";
import { createSession } from "../src/agent/session.js";
import type { Claim, Policy, Policyholder } from "../src/domain/types.js";

describe("pattern rules", () => {
  it("redacts policy numbers incl. variants", () => {
    for (const v of ["HL-H-123456", "HL-V-654321", "HLH123456", "hl h 123456", "hlv-123456"]) {
      expect(redact(`my policy is ${v} thanks`)).toBe("my policy is [POLICY_NUMBER] thanks");
    }
  });
  it("keeps claim numbers and phone numbers", () => {
    expect(redact("claim CLM-123456")).toBe("claim CLM-123456");
    expect(redact("call me on +15555550123 or (555) 555-0123")).toBe("call me on +15555550123 or (555) 555-0123");
  });
  it("redacts dates of birth in common forms", () => {
    for (const d of [
      "1985-03-14", "03/14/1985", "3/14/85", "March 14, 1985", "14 March 1985",
      "Mar 14th 1985", "14th of March, 1985", "2005-01-02",
    ]) {
      expect(redact(`born ${d}.`)).toBe("born [DOB].");
    }
  });
  it("keeps future/recent dates", () => {
    expect(redact("renewal 2027-01-15")).toBe("renewal 2027-01-15");
    expect(redact("due 1/15/2027 or March 3, 2026")).toBe("due 1/15/2027 or March 3, 2026");
  });
  it("redacts SSN", () => {
    expect(redact("ssn 123-45-6789 ok")).toBe("ssn [SSN] ok");
    expect(redact("123-45-678")).toBe("123-45-678");
  });
  it("redacts card numbers", () => {
    expect(redact("4111 1111 1111 1111")).toBe("[CARD]");
    expect(redact("4111-1111-1111-1111 x")).toBe("[CARD] x");
    expect(redact("4222222222222")).toBe("[CARD]"); // 13 digits, passes Luhn
    expect(redact("4111111111111")).toBe("4111111111111"); // 13 bare digits failing Luhn
    expect(redact("123456789012")).toBe("123456789012");
  });
  it("redacts VINs but not ordinary words", () => {
    expect(redact("vin 1HGCM82633A004352")).toBe("vin [VIN]");
    expect(redact("internationalizations")).toBe("internationalizations");
    expect(redact("1HGCM82633A00435I")).toBe("1HGCM82633A00435I"); // contains I
  });
  it("redacts emails", () => {
    expect(redact("mail jane.doe+x@example.co.uk now")).toBe("mail [EMAIL] now");
  });
});

describe("known values", () => {
  it("is case-insensitive, longest first, skips short values", () => {
    expect(redact("I had KNEE SURGERY last year", ["knee surgery"])).toBe("I had [REDACTED] last year");
    expect(redact("knee surgery recovery", ["knee", "knee surgery recovery"])).toBe("[REDACTED]");
    expect(redact("cat sat", ["cat"])).toBe("cat sat");
  });
  it("uses typed placeholders when recognisable", () => {
    expect(redact("it is hl-h-100234", ["HL-H-100234"])).toBe("it is [POLICY_NUMBER]");
    expect(redact("dob 1985-03-14", ["1985-03-14"])).toBe("dob [DOB]");
  });
  it("is idempotent even when a known value appears inside a placeholder", () => {
    const once = redact("my dob is 1985-03-14 redacted", ["redacted", "dob"]);
    expect(redact(once, ["redacted", "dob"])).toBe(once);
  });
});

const holder: Policyholder = {
  id: "PH-0001", firstName: "Ana", lastName: "Lee", dateOfBirth: "1985-03-14",
  phone: "+15555550123", email: "ana.lee@example.com", zip: "12345",
};
const policy: Policy = {
  policyNumber: "HL-H-100234", holderId: "PH-0001", product: "health", planName: "Silver",
  status: "active", effectiveDate: "2026-01-01", renewalDate: "2027-01-01",
  premium: { amount: 100, frequency: "monthly", nextDueDate: "2027-01-01" },
  deductible: { amount: 500 }, coverage: [], exclusions: [],
};
const healthClaim: Claim = {
  claimNumber: "CLM-100001", policyNumber: "HL-H-100234", holderId: "PH-0001", product: "health",
  incidentDate: "2026-05-01", filedDate: "2026-05-02", type: "Outpatient visit",
  description: "Physical therapy for lower back strain", status: "paid", amountClaimed: 100,
  lastUpdated: "2026-06-01", nextStep: "none",
};
const carClaim: Claim = {
  ...healthClaim, claimNumber: "CLM-100002", policyNumber: "HL-V-100999", product: "vehicle",
  type: "Collision", description: "Rear-ended at a stop light",
};

describe("sensitiveValuesFromRecords", () => {
  const values = sensitiveValuesFromRecords({ policyholder: holder, policies: [policy], claims: [healthClaim, carClaim] });
  it("collects DOB formats, policy number, email, health claim info only", () => {
    for (const v of ["1985-03-14", "03/14/1985", "3/14/1985", "March 14, 1985", "HL-H-100234", "ana.lee@example.com",
      "Physical therapy for lower back strain", "therapy", "strain"]) {
      expect(values).toContain(v);
    }
    expect(values).not.toContain("Rear-ended at a stop light");
    expect(values).not.toContain("Collision");
    expect(values).not.toContain("Outpatient visit"); // type values collide with coverage names
  });
  it("scrubs a health description from a free-text sentence", () => {
    const out = redact("It was for PHYSICAL THERAPY FOR LOWER BACK STRAIN, I think", values);
    expect(out).not.toMatch(/back strain/i);
  });
  it("leaves vehicle claim text alone", () => {
    expect(redact("Rear-ended at a stop light", values)).toBe("Rear-ended at a stop light");
  });
});

describe("recordTurn", () => {
  it("never stores the raw value", () => {
    const s = createSession();
    addSensitiveValues(s, sensitiveValuesFromRecords({ policyholder: holder, claims: [healthClaim] }));
    const e = recordTurn(s, "caller", "Born March 14, 1985, my claim was physical therapy for lower back strain, ana.lee@example.com");
    expect(s.transcript).toEqual([e]);
    expect(JSON.stringify(s.transcript)).not.toMatch(/1985|back strain|ana\.lee/i);
  });
  it("redactForLog handles objects and strings", () => {
    const s = createSession();
    addSensitiveValues(s, ["secret-value"]);
    expect(redactForLog(s, { a: "Secret-Value", p: "HL-H-123456" })).toBe('{"a":"[REDACTED]","p":"[POLICY_NUMBER]"}');
    expect(redactForLog(s, "secret-value")).toBe("[REDACTED]");
    expect(typeof redactForLog(s, undefined)).toBe("string");
  });
});

describe("robustness", () => {
  it("is idempotent", () => {
    const x = "HL-H-123456 born 3/14/85, 4111 1111 1111 1111, a@b.com, 123-45-6789 knee surgery";
    const once = redact(x, ["knee surgery"]);
    expect(redact(once, ["knee surgery"])).toBe(once);
  });
  it("never throws and stays idempotent on random strings", () => {
    const alphabet = "abcHLHV-/ .,0123456789@:[]()+AZMarchJan\n\t%$\\^*0123456789-/ ssnMRIknee";
    const pieces = ["[DOB]", "[SSN]", "[CARD]", "[REDACTED]", "[HEALTH_INFO]", "[EMAIL]", "HL-H-", "3/14/85", "MRI", "ssn "];
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let i = 0; i < 3000; i++) {
      let s = "";
      const len = Math.floor(rnd() * 80);
      for (let j = 0; j < len; j++) {
        s += rnd() < 0.1 ? pieces[Math.floor(rnd() * pieces.length)] : alphabet[Math.floor(rnd() * alphabet.length)];
      }
      const known = ["a.b", "(x", "[DOB]", "HL-H", "knee", "1985-03-14"];
      for (let k = 0; k < 2; k++) {
        let kv = "";
        const kl = 4 + Math.floor(rnd() * 8);
        for (let j = 0; j < kl; j++) kv += alphabet[Math.floor(rnd() * alphabet.length)];
        known.push(kv);
      }
      const once = redact(s, known);
      expect(redact(once, known)).toBe(once);
    }
  });
  it("redacts a 100KB string quickly (linear-time regexes)", () => {
    const inputs = [
      "a".repeat(100_000),
      "a@".repeat(50_000),
      "a.".repeat(50_000) + "@",
      "x@" + "a.".repeat(50_000),
      "H ".repeat(50_000),
      "HL-H-1 ".repeat(14_000),
      "1 ".repeat(50_000),
      "1/".repeat(50_000),
      " ".repeat(100_000) + "Mar",
      "Mar ".repeat(25_000),
      "ssn " + "1".repeat(100_000),
      "A1".repeat(50_000),
    ];
    for (const s of inputs) {
      const t0 = performance.now();
      redact(s, ["knee", "HL-H-100234"]);
      expect(performance.now() - t0).toBeLessThan(200);
    }
    const t0 = performance.now();
    const out = redact("contact jane.doe@example.com ".repeat(3500));
    expect(performance.now() - t0).toBeLessThan(200);
    expect(out).not.toContain("jane.doe");
  });
});

const NOW = new Date("2026-12-06T12:00:00Z");
const r = (t: string, known?: string[]) => redact(t, known, { now: NOW });

describe("numeric date of birth forms", () => {
  it("accepts day-first, dotted, dashed two-digit and whitespace forms", () => {
    for (const d of ["14/03/1985", "14.03.1985", "14/3/85", "03-14-85", "3 14 1985", "14-03-85", "3.14.85"]) {
      expect(r(`born ${d}.`)).toBe("born [DOB].");
    }
  });
  it("keeps non-dates", () => {
    expect(r("call 555-12-34 later")).toBe("call 555-12-34 later");
    expect(r("13/13/1985")).toBe("13/13/1985");
    expect(r("I have 3 14 85 things")).toBe("I have 3 14 85 things");
  });
});

describe("date window", () => {
  it("keeps renewals, recent and future dates", () => {
    expect(r("renewal 2027-01-15")).toBe("renewal 2027-01-15");
    expect(r("claim filed 2026-11-04 and on November 4, 2026 and 4 Nov 2026")).toBe(
      "claim filed 2026-11-04 and on November 4, 2026 and 4 Nov 2026",
    );
    expect(r("due 15/01/2027 or 1/15/2027")).toBe("due 15/01/2027 or 1/15/2027");
    expect(r("effective 2026-01-01")).toBe("effective 2026-01-01");
  });
  it("redacts anything at least a year old, relative to the injected now", () => {
    expect(r("2025-12-06")).toBe("[DOB]");
    expect(r("2025-12-07")).toBe("2025-12-07");
    expect(r("March 3, 2020")).toBe("[DOB]");
    expect(redact("2025-12-07", undefined, { now: new Date("2027-06-01T00:00:00Z") })).toBe("[DOB]");
  });
  it("expands two-digit years to the most recent past year", () => {
    expect(r("3/14/26")).toBe("3/14/26"); // 2026, within a year
    expect(r("3/14/27")).toBe("[DOB]"); // 2027 is in the future -> 1927
    expect(r("3/14/25")).toBe("[DOB]"); // 2025-03-14, over a year ago
  });
});

describe("policy number variants", () => {
  it("allows any separators between segments and digits", () => {
    for (const v of ["HL-H-100 234", "HL_H_100234", "H L H 1 0 0 2 3 4", "HL.H.100234", "HL/V/100-234", "hl h 100 . 234"]) {
      expect(r(`policy ${v} ok`)).toBe("policy [POLICY_NUMBER] ok");
    }
  });
  it("does not touch ordinary text", () => {
    expect(r("HL-H-12345 and CLM-100234")).toBe("HL-H-12345 and CLM-100234");
    expect(r("the hall has 100234 bricks")).toBe("the hall has 100234 bricks");
  });
});

describe("cards and SSNs", () => {
  it("allows separators of 1-2 chars between groups", () => {
    expect(r("4111, 1111, 1111, 1111")).toBe("[CARD]");
    expect(r("4111 -1111- 1111 -1111")).toBe("[CARD]");
    expect(r("4111.1111.1111.1111")).toBe("[CARD]");
    expect(r("4111  1111  1111  1111")).toBe("[CARD]");
  });
  it("does not treat epoch timestamps or phone numbers as cards", () => {
    expect(r("ts 1765022400000 end")).toBe("ts 1765022400000 end");
    expect(r("+15555550123 and (555) 555-0123 and 1-800-555-0199")).toBe(
      "+15555550123 and (555) 555-0123 and 1-800-555-0199",
    );
  });
  it("redacts SSN with spaces and bare digits near a keyword", () => {
    expect(r("ssn 123 45 6789")).toBe("ssn [SSN]");
    expect(r("my social is 123456789 ok")).toBe("my social is [SSN] ok");
    expect(r("123456789 is my SSN")).toBe("[SSN] is my SSN");
    expect(r("order 123456789 shipped")).toBe("order 123456789 shipped");
    expect(r("123456789 and a long unrelated sentence of words here ssn")).toBe(
      "123456789 and a long unrelated sentence of words here ssn",
    );
  });
});

describe("medical lexicon", () => {
  it("redacts health terms with no session values", () => {
    expect(redact("I need my knee MRI claim checked")).toBe("I need my knee [HEALTH_INFO] claim checked");
    expect(redact("the colonoscopy one")).toBe("the [HEALTH_INFO] one");
    expect(redact("My Diabetes and asthma, plus biopsies, CT scan, chemo, HIV")).toBe(
      "My [HEALTH_INFO] and [HEALTH_INFO], plus [HEALTH_INFO], [HEALTH_INFO], [HEALTH_INFO], [HEALTH_INFO]",
    );
    expect(redact("two MRIs and X-rays and a sprained wrist")).toBe(
      "two [HEALTH_INFO] and [HEALTH_INFO] and a [HEALTH_INFO] wrist",
    );
  });
  it("does not redact inside other words or coverage language", () => {
    expect(redact("Your Urgent care copay is $50 and Prescription drugs are covered.")).toBe(
      "Your Urgent care copay is $50 and Prescription drugs are covered.",
    );
    expect(redact("Mental health: outpatient therapy and counseling. Emergency room visit.")).toBe(
      "Mental health: outpatient therapy and counseling. Emergency room visit.",
    );
    expect(redact("a primrise mrinal ctscanner")).toBe("a primrise mrinal ctscanner");
  });
});

describe("health claim words", () => {
  const claim: Claim = {
    ...healthClaim, type: "Outpatient procedure", description: "Colonoscopy with polyp removal",
    documentsNeeded: ["Itemized bill from the facility", "Pathology report", "Biopsy results"],
  };
  const imaging: Claim = { ...healthClaim, type: "Urgent care", description: "MRI of left knee" };
  const vals = sensitiveValuesFromRecords({ claims: [claim, imaging] });
  it("collects distinctive words, not generic insurance words or types", () => {
    for (const w of ["colonoscopy", "polyp", "knee", "pathology", "biopsy"]) expect(vals).toContain(w);
    for (const w of ["with", "bill", "report", "left", "facility", "Urgent care", "Outpatient procedure"]) {
      expect(vals).not.toContain(w);
    }
  });
  it("scrubs paraphrases as whole words and spares coverage sentences", () => {
    const k = ["knee", "kneecap"]; // words from a claim
    expect(redact("your left KNEE one", k)).toBe("your left [REDACTED] one");
    expect(redact("knees and kneeling", k)).toBe("[REDACTED] and kneeling");
    expect(redact("Urgent care is covered with a $50 copay", vals)).toBe("Urgent care is covered with a $50 copay");
    expect(redact("the polyp thing", vals)).toBe("the [REDACTED] thing");
  });
});

describe("transcript retroactive redaction and log walking", () => {
  it("addSensitiveValues re-redacts existing transcript entries", () => {
    const s = createSession();
    recordTurn(s, "caller", "my name is Zed Quillfeather and the plan is Zelda99");
    expect(s.transcript[0]!.text).toContain("Zelda99");
    addSensitiveValues(s, ["Zelda99"]);
    expect(s.transcript[0]!.text).toBe("my name is Zed Quillfeather and the plan is [REDACTED]");
  });
  it("redactForLog redacts leaves, errors and circular structures", () => {
    const s = createSession();
    addSensitiveValues(s, ["secret-value"]);
    const err = new Error("failed for HL-H-123456 and secret-value");
    expect(JSON.parse(redactForLog(s, err))).toEqual({
      name: "Error",
      message: "failed for [POLICY_NUMBER] and [REDACTED]",
    });
    const a: Record<string, unknown> = { note: "dob 3/14/1985", n: 4111111111111111, arr: ["MRI"] };
    a.self = a;
    const out = redactForLog(s, a);
    expect(out).toContain('"self":"[circular]"');
    expect(out).toContain("[DOB]");
    expect(out).toContain("[CARD]");
    expect(out).toContain("[HEALTH_INFO]");
    expect(out).not.toMatch(/1985|4111/);
    const shared = { x: "ok" };
    expect(redactForLog(s, [shared, shared])).toBe('[{"x":"ok"},{"x":"ok"}]');
    expect(redactForLog(s, 5n)).toBe('"5"');
  });
});

describe("identityValues (name, phone, ZIP)", () => {
  const vals = identityValues({ fullName: "Maria Gonzalez", phone: "+15555550101", zip: "02116" });
  it("covers the forms speech-to-text produces", () => {
    for (const text of [
      "I'm Maria Gonzalez", "maria here", "GONZALEZ", "call 555-555-0101", "(555) 555-0101", "5555550101",
      "+1 555-555-0101", "555.555.0101", "zip 02116", "zip 0 2 1 1 6",
    ]) {
      const out = redact(text, vals);
      expect(out, text).not.toMatch(/Maria|Gonzalez|555|0101|02116|0 2 1 1 6/i);
    }
  });
  it("skips short name parts (keeps the full name) and junk", () => {
    expect(identityValues({ fullName: "Al Li", phone: "12", zip: "abc" })).toEqual(["Al Li"]);
  });
});


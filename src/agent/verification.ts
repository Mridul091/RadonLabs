// Identity verification. Enforced in code: the only place session.verifiedHolderId is set.
import type { InsuranceRepository, IsoDate, Policyholder } from "../domain/types.js";
import { normalizePhone } from "../data/repository.js";
import { MONTH_NAMES, expandYear, sensitiveValuesFromRecords, identityValues } from "../privacy/redact.js";
import { addSensitiveValues } from "./transcript.js";
import { MAX_VERIFICATION_ATTEMPTS, type CallSession } from "./session.js";

interface VerificationInput {
  fullName: string;
  dateOfBirth: string;
  policyNumber?: string;
  /** Phone on file. May come from caller ID. */
  phone?: string;
  /** ZIP code on file. Required together with phone; caller ID never supplies it. */
  zip?: string;
}

type VerificationResult =
  | { ok: true; holder: Policyholder }
  | { ok: false; attemptsRemaining: number; locked: boolean }
  /** Caller is already verified and asked to verify someone else; nothing changed. */
  | { ok: false; alreadyVerified: true; attemptsRemaining: number; locked: false };

function monthFromName(name: string): number | undefined {
  const n = name.toLowerCase().replace(/\.$/, "");
  if (n.length < 3) return undefined;
  const i = MONTH_NAMES.findIndex((m) => m.toLowerCase().startsWith(n));
  return i >= 0 ? i + 1 : undefined;
}

function toIso(year: number, month: number, day: number): IsoDate | undefined {
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return undefined;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Normalise a spoken/typed date of birth to ISO, or undefined if it can't be parsed. */
export function parseDateOfBirth(input: string): IsoDate | undefined {
  const s = input.trim().replace(/\s+/g, " ");
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  if (m) return toIso(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})$/.exec(s);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    // Month-first by default; day-first only when unambiguous (first part can't be a month).
    return a > 12 && b <= 12 ? toIso(expandYear(m[3]!, new Date()), b, a) : toIso(expandYear(m[3]!, new Date()), a, b);
  }
  m = /^([A-Za-z]+)\.?[\s,\-/]+(\d{1,2})(?:st|nd|rd|th)?[\s,\-/]+(\d{4})$/.exec(s);
  if (m) {
    const mo = monthFromName(m[1]!);
    return mo ? toIso(Number(m[3]), mo, Number(m[2])) : undefined;
  }
  m = /^(\d{1,2})(?:st|nd|rd|th)?[\s,\-/]+(?:of )?([A-Za-z]+)\.?[\s,\-/]+(\d{4})$/.exec(s);
  if (m) {
    const mo = monthFromName(m[2]!);
    return mo ? toIso(Number(m[3]), mo, Number(m[1])) : undefined;
  }
  return undefined;
}

/** Lowercase, strip diacritics, split on spaces/hyphens/apostrophes, keep letters only. */
function nameTokens(name: string): string[] {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[-'’.]/g, " ")
    .replace(/[^a-z\s]/g, "")
    .split(/\s+/)
    .filter(Boolean);
}

function nameMatches(holder: Policyholder, fullName: string): boolean {
  let name = fullName.trim();
  const comma = name.indexOf(",");
  if (comma >= 0) name = `${name.slice(comma + 1)} ${name.slice(0, comma)}`; // "Last, First" -> "First Last"
  const given = nameTokens(name);
  const first = nameTokens(holder.firstName);
  const last = nameTokens(holder.lastName);
  if (first.length === 0 || last.length === 0 || given.length < first.length + last.length) return false;
  // Exact token match on the first and last names; anything in between is a middle name.
  return (
    first.every((t, i) => given[i] === t) &&
    last.every((t, i) => given[given.length - last.length + i] === t)
  );
}

function zipKey(z: string | undefined): string | undefined {
  const d = (z ?? "").replace(/\D/g, "");
  return d.length === 5 || d.length === 9 ? d.slice(0, 5) : undefined;
}

/** Find the policyholder whose factors all match, without touching session state. */
function findMatch(repo: InsuranceRepository, input: VerificationInput): Policyholder | undefined {
  const dob = parseDateOfBirth(input.dateOfBirth);
  if (!dob) return undefined;
  const ok = (h: Policyholder | undefined): h is Policyholder =>
    !!h && h.dateOfBirth === dob && nameMatches(h, input.fullName);

  // Factor set 1: policy number belonging to that holder. If supplied it is decisive: no fall-through.
  if (input.policyNumber?.trim()) {
    const policy = repo.getPolicy(input.policyNumber);
    const holder = policy ? repo.getPolicyholder(policy.holderId) : undefined;
    return ok(holder) ? holder : undefined;
  }

  // Factor set 2: phone on file AND ZIP on file. Caller ID may supply the phone, never the ZIP.
  const zip = zipKey(input.zip);
  if (zip && input.phone?.trim() && normalizePhone(input.phone).length > 10) {
    for (const h of repo.findPolicyholdersByPhone(input.phone)) {
      if (ok(h) && zipKey(h.zip) === zip) return h;
    }
  }
  return undefined;
}

export function verifyCaller(
  repo: InsuranceRepository,
  session: CallSession,
  input: VerificationInput,
): VerificationResult {
  // Scrub whatever the caller said, even on failure (and retroactively in transcript and trace).
  addSensitiveValues(session, [
    input.dateOfBirth,
    input.policyNumber ?? "",
    ...identityValues({ fullName: input.fullName, phone: input.phone, zip: input.zip }),
  ]);

  // shortcut: lockout counts per call only, upgrade to a per caller-ID/holder counter across calls in Phase 3.
  const locked = () => session.failedVerificationAttempts >= MAX_VERIFICATION_ATTEMPTS;

  if (session.verifiedHolderId) {
    const again = findMatch(repo, input);
    if (again && again.id === session.verifiedHolderId) return { ok: true, holder: again };
    return {
      ok: false,
      alreadyVerified: true,
      attemptsRemaining: Math.max(0, MAX_VERIFICATION_ATTEMPTS - session.failedVerificationAttempts),
      locked: false,
    };
  }

  if (locked()) return { ok: false, attemptsRemaining: 0, locked: true };

  const matched = findMatch(repo, input);
  if (!matched) {
    session.failedVerificationAttempts += 1;
    return {
      ok: false,
      attemptsRemaining: Math.max(0, MAX_VERIFICATION_ATTEMPTS - session.failedVerificationAttempts),
      locked: locked(),
    };
  }

  session.verifiedHolderId = matched.id;
  addSensitiveValues(
    session,
    sensitiveValuesFromRecords({
      policyholder: matched,
      policies: repo.listPolicies(matched.id),
      claims: repo.listClaims(matched.id),
    }),
  );
  return { ok: true, holder: matched };
}

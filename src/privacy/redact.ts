// Redaction of sensitive data before anything is stored or logged.
import type { Claim, Policy, Policyholder } from "../domain/types.js";

const PLACEHOLDERS = [
  "REDACTED",
  "POLICY_NUMBER",
  "DOB",
  "SSN",
  "CARD",
  "VIN",
  "EMAIL",
  "HEALTH_INFO",
] as const;

interface RedactOptions {
  /** Current time; injectable for tests. Defaults to the real clock at call time. */
  now?: Date;
}

const PLACEHOLDER_SRC = `\\[(?:${PLACEHOLDERS.join("|")})\\]`;
const PLACEHOLDER_RE = new RegExp(`^${PLACEHOLDER_SRC}$`);

const MONTH =
  "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?";
const YEAR4 = "(?:19|20)\\d\\d";
const SEP = "[\\s._/-]*"; // separator allowed inside policy numbers

// All quantifiers below are bounded or run over character classes disjoint from their neighbours,
// so matching is linear (no nested/overlapping unbounded groups).
const POLICY_RE = new RegExp(`(?<![A-Za-z])H${SEP}L${SEP}[HV]${SEP}(?:\\d${SEP}){5}\\d(?!\\d)`, "gi");
const SSN_RE = /(?<![\d-])\d{3}[- ]\d{2}[- ]\d{4}(?![\d-])/g;
const SSN_AFTER_KW_RE = /(?<!\[)\b(ssn|social(?:\s+security)?)([^\d[\]\n]{0,20})(?<!\d)\d{9}(?!\d)/gi;
const SSN_BEFORE_KW_RE = /(?<!\d)\d{9}(?!\d)([^\d[\]\n]{0,20})(?<!\[)\b(ssn|social)\b/gi;
const ISO_DATE_RE = new RegExp(
  `(?<!\\d)(${YEAR4})[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\\d|3[01])(?!\\d)`,
  "g",
);
const MDY_TEXT_RE = new RegExp(`\\b(${MONTH})\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(${YEAR4})(?!\\d)`, "gi");
const DMY_TEXT_RE = new RegExp(`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH}),?\\s+(${YEAR4})(?!\\d)`, "gi");
const NUMERIC_DATE_RE = /(?<![\d/.-])(\d{1,2})([/. -])(\d{1,2})\2(\d{4}|\d{2})(?!\d)(?![/.-]\d)/g;
// 13-19 digits with up to 2 separator chars between any two digits.
const CARD_RE = /(?<!\d)\d(?:[ ,.\-/]{0,2}\d){12,18}(?!\d)/g;
const VIN_RE = /\b(?=[A-HJ-NPR-Z0-9]*\d)(?=[A-HJ-NPR-Z0-9]*[A-HJ-NPR-Z])[A-HJ-NPR-Z0-9]{17}\b/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/g;

// ---- dates -------------------------------------------------------------------------------------

export const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function monthIndex(name: string): number {
  const k = name.slice(0, 3).toLowerCase();
  return MONTH_NAMES.findIndex((m) => m.slice(0, 3).toLowerCase() === k) + 1;
}

/** A date is treated as a (possible) date of birth when it is at least one year before `now`. */
function isOldDate(y: number, m: number, d: number, now: Date): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const cutoff = new Date(now.getTime());
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
  return Date.UTC(y, m - 1, d) <= cutoff.getTime();
}

export function expandYear(yearStr: string, now: Date): number {
  if (yearStr.length === 4) return Number(yearStr);
  const yy = Number(yearStr);
  const ny = now.getUTCFullYear();
  const c2000 = 2000 + yy;
  return c2000 <= ny ? c2000 : 1900 + yy;
}

function numericDateIsDob(a: number, sep: string, b: number, yearStr: string, now: Date): boolean {
  // Whitespace-separated dates need a 4-digit year (avoids eating ordinary number lists).
  if (sep === " " && yearStr.length !== 4) return false;
  if (yearStr.length === 4 && !/^(?:19|20)/.test(yearStr)) return false;
  const y = expandYear(yearStr, now);
  // Either order is accepted when one part <= 12 and the other <= 31.
  return (a <= 12 && b <= 31 && isOldDate(y, a, b, now)) || (b <= 12 && a <= 31 && isOldDate(y, b, a, now));
}

// ---- medical lexicon ---------------------------------------------------------------------------

const MEDICAL_TERMS = [
  // procedures / tests
  "mri", "ct scan", "cat scan", "pet scan", "x-ray", "ultrasound", "sonogram", "mammogram", "mammography",
  "colonoscopy", "endoscopy", "colposcopy", "laparoscopy", "arthroscopy", "biopsy", "chemo", "chemotherapy",
  "radiation therapy", "radiotherapy", "dialysis", "surgery", "appendectomy", "mastectomy", "hysterectomy",
  "vasectomy", "colectomy", "tonsillectomy", "cesarean", "c-section", "angioplasty", "stent", "pacemaker",
  "transplant", "amputation", "ecg", "ekg", "echocardiogram", "transfusion", "infusion", "intubation",
  "ventilator", "polyp", "pathology", "diagnosis", "diagnosed", "prognosis",
  // specialties
  "cardiologist", "oncologist", "neurologist", "dermatologist", "psychiatrist", "urologist", "gynecologist",
  "oncology", "cardiology", "neurology", "dermatology", "psychiatry", "urology", "gynecology",
  // conditions
  "cancer", "tumor", "tumour", "leukemia", "lymphoma", "melanoma", "diabetes", "diabetic", "asthma", "copd",
  "depression", "anxiety", "bipolar", "schizophrenia", "adhd", "autism", "ptsd", "pregnancy", "pregnant",
  "miscarriage", "infertility", "ivf", "hiv", "hepatitis", "tuberculosis", "covid", "pneumonia", "bronchitis",
  "fracture", "broken bone", "sprain", "sprained", "hypertension", "hypotension", "high blood pressure",
  "cholesterol", "stroke", "heart attack", "heart disease", "arrhythmia", "angina", "epilepsy", "seizure",
  "migraine", "concussion", "dementia", "alzheimer", "parkinson", "multiple sclerosis", "arthritis",
  "osteoporosis", "kidney stone", "kidney failure", "cirrhosis", "ulcer", "crohn", "colitis", "ibs", "gerd",
  "anemia", "sepsis", "infection", "allergy", "allergic", "eczema", "psoriasis", "obesity", "sleep apnea",
  "insomnia", "addiction", "alcoholism", "overdose", "eating disorder", "anorexia", "bulimia", "hernia",
  "appendicitis", "gallstone", "cataract", "glaucoma", "herpes", "chlamydia", "std", "sti", "back pain",
  "chest pain",
  // medications
  "insulin", "metformin", "ibuprofen", "acetaminophen", "tylenol", "aspirin", "antibiotic", "antidepressant",
  "antipsychotic", "opioid", "oxycodone", "hydrocodone", "morphine", "statin", "lisinopril", "amoxicillin",
  "prednisone", "birth control", "antihistamine", "inhaler", "steroid", "sertraline", "prozac", "xanax",
  "adderall", "ozempic", "blood thinner", "anti-inflammatory",
];

function termToPattern(term: string): string {
  const esc = term
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\\?-/g, "[-\\s]?")
    .replace(/ /g, "\\s+");
  if (/^[a-z]+y$/.test(term)) return `${esc.slice(0, -1)}(?:y|ies)`;
  return `${esc}(?:e?s)?`;
}

const MEDICAL_RE = new RegExp(
  `(?<![A-Za-z0-9])(?:${MEDICAL_TERMS.map(termToPattern).join("|")})(?![A-Za-z0-9])`,
  "gi",
);

// ---- known values ------------------------------------------------------------------------------

function luhnOk(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (dbl) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/** Choose a typed placeholder for an exact known-sensitive value. */
function placeholderFor(value: string): string {
  const v = value.trim();
  if (new RegExp(`^${POLICY_RE.source}$`, "i").test(v)) return "[POLICY_NUMBER]";
  if (/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(v)) return "[EMAIL]";
  if (/^\d{3}[- ]\d{2}[- ]\d{4}$/.test(v)) return "[SSN]";
  if (/^\d(?:[ ,.\-/]{0,2}\d){12,18}$/.test(v)) return "[CARD]";
  if (/^[A-HJ-NPR-Z0-9]{17}$/i.test(v) && /\d/.test(v) && /[A-Za-z]/.test(v)) return "[VIN]";
  const asDate = new RegExp(
    `^(?:${YEAR4}[-/.]\\d{1,2}[-/.]\\d{1,2}|\\d{1,2}[/. -]\\d{1,2}[/. -](?:\\d{4}|\\d{2})|${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH},?\\s+\\d{4})$`,
    "i",
  );
  if (asDate.test(v)) return "[DOB]";
  return "[REDACTED]";
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildKnownRe(known: Iterable<string>): RegExp | undefined {
  const seen = new Set<string>();
  const values: string[] = [];
  for (const raw of known) {
    if (typeof raw !== "string") continue;
    const v = raw.trim();
    if (v.length < 4) continue;
    const key = v.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    values.push(v);
  }
  if (values.length === 0) return undefined;
  values.sort((a, b) => b.length - a.length);
  const alternatives = values.map((v) => {
    const body = escapeRegExp(v).replace(/\s+/g, "\\s+");
    // Whole-word matching where the value starts/ends with a word character; tolerate plurals.
    const lead = /^[A-Za-z0-9]/.test(v) ? "(?<![A-Za-z0-9])" : "";
    const trail = /[A-Za-z0-9]$/.test(v) ? "(?:e?s)?(?![A-Za-z0-9])" : "";
    return `${lead}${body}${trail}`;
  });
  // Existing placeholders are matched first so they are never re-redacted (idempotency).
  return new RegExp(`${PLACEHOLDER_SRC}|${alternatives.join("|")}`, "gi");
}

// Sessions only ever add to their Set, so size identifies its contents; avoids recompiling per redact().
const knownCache = new WeakMap<Set<string>, { size: number; re: RegExp | undefined }>();

function redactKnown(text: string, known: Iterable<string>): string {
  const hit = known instanceof Set ? knownCache.get(known) : undefined;
  let re = hit?.re;
  if (!hit || hit.size !== (known as Set<string>).size) {
    re = buildKnownRe(known);
    if (known instanceof Set) knownCache.set(known, { size: known.size, re });
  }
  if (!re) return text;
  return text.replace(re, (m) => (PLACEHOLDER_RE.test(m) ? m : placeholderFor(m)));
}

function redactPatterns(text: string, now: Date): string {
  let out = text;
  out = out.replace(EMAIL_RE, "[EMAIL]");
  out = out.replace(POLICY_RE, "[POLICY_NUMBER]");
  out = out.replace(SSN_RE, "[SSN]");
  out = out.replace(SSN_AFTER_KW_RE, (_m, kw: string, gap: string) => `${kw}${gap}[SSN]`);
  out = out.replace(SSN_BEFORE_KW_RE, (_m, gap: string, kw: string) => `[SSN]${gap}${kw}`);
  out = out.replace(ISO_DATE_RE, (m, y: string, mo: string, d: string) =>
    isOldDate(Number(y), Number(mo), Number(d), now) ? "[DOB]" : m,
  );
  out = out.replace(MDY_TEXT_RE, (m, mon: string, d: string, y: string) =>
    isOldDate(Number(y), monthIndex(mon), Number(d), now) ? "[DOB]" : m,
  );
  out = out.replace(DMY_TEXT_RE, (m, d: string, mon: string, y: string) =>
    isOldDate(Number(y), monthIndex(mon), Number(d), now) ? "[DOB]" : m,
  );
  out = out.replace(NUMERIC_DATE_RE, (m, a: string, sep: string, b: string, y: string) =>
    numericDateIsDob(Number(a), sep, Number(b), y, now) ? "[DOB]" : m,
  );
  out = out.replace(CARD_RE, (m) => {
    const digits = m.replace(/\D/g, "");
    if (digits.length === 13 && m.length === 13 && !luhnOk(digits)) return m; // bare 13-digit run: epoch etc.
    if (/[,./]/.test(m) && !luhnOk(digits)) return m; // date/number lists; real cards pass Luhn
    return "[CARD]";
  });
  out = out.replace(VIN_RE, "[VIN]");
  out = out.replace(MEDICAL_RE, "[HEALTH_INFO]");
  return out;
}

/**
 * Remove sensitive data from free text. Known exact values are replaced first, then pattern rules.
 * Idempotent and never throws; on an unexpected internal error the whole text is withheld.
 */
export function redact(text: string, knownSensitive?: Iterable<string>, options?: RedactOptions): string {
  try {
    if (typeof text !== "string") return "[REDACTED]";
    const now = options?.now ?? new Date();
    let out = text;
    if (knownSensitive) out = redactKnown(out, knownSensitive);
    return redactPatterns(out, now);
  } catch {
    return "[REDACTED]";
  }
}

function dobVariants(iso: string): string[] {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return [iso];
  const [, y, mm, dd] = m;
  const mi = Number(mm);
  const di = Number(dd);
  const out = [iso, `${mm}/${dd}/${y}`, `${mi}/${di}/${y}`, `${dd}/${mm}/${y}`, `${di}/${mi}/${y}`];
  const name = MONTH_NAMES[mi - 1];
  if (name) {
    out.push(`${name} ${di}, ${y}`, `${name} ${di} ${y}`, `${di} ${name} ${y}`);
  }
  return out;
}

/** Words too generic to treat as health information (insurance vocabulary, filler). */
const GENERIC_WORDS = new Set([
  "claim", "claims", "visit", "visits", "care", "urgent", "prescription", "office", "primary", "review",
  "report", "bill", "itemized", "facility", "provider", "session", "sessions", "form", "forms", "document",
  "documents", "copy", "proof", "receipt", "statement", "letter", "payment", "insurance", "coverage",
  "outpatient", "inpatient", "from", "with", "that", "this", "have", "been", "were", "your", "their", "there",
  "after", "before", "following", "needed", "required", "left", "right", "upper", "lower", "also", "other",
  "such", "some", "than", "then", "into", "onto", "over", "under", "each", "both", "only", "will", "would",
  "could", "should", "about", "which", "when", "what", "where", "while", "plan", "type", "date", "number",
  "name", "service", "services", "fill", "fills", "refill", "pharmacy", "medical", "health",
]);

function distinctiveWords(text: string): string[] {
  const out: string[] = [];
  for (const w of text.match(/[A-Za-z]+/g) ?? []) {
    const lw = w.toLowerCase();
    if (lw.length >= 4 && !GENERIC_WORDS.has(lw)) out.push(lw);
  }
  return out;
}

/** Collect values from a verified caller's records that must be scrubbed from stored text. */
/**
 * Exact values to scrub for a caller's name, phone and ZIP, in the forms speech-to-text produces.
 * shortcut: name parts under 4 letters (e.g. "Al", "Li") aren't scrubbed (too many false hits); upgrade with NER if needed.
 */
export function identityValues(id: { fullName?: string; phone?: string; zip?: string }): string[] {
  const out = new Set<string>();
  const name = id.fullName?.trim();
  if (name) {
    out.add(name);
    for (const part of name.split(/\s+/)) out.add(part);
  }
  const phone = id.phone?.trim();
  if (phone) {
    out.add(phone);
    const ten = phone.replace(/\D/g, "").slice(-10);
    if (ten.length === 10) {
      const [a, b, c] = [ten.slice(0, 3), ten.slice(3, 6), ten.slice(6)];
      for (const v of [ten, `1${ten}`, `+1${ten}`, `${a}-${b}-${c}`, `${a} ${b} ${c}`, `${a}.${b}.${c}`, `(${a}) ${b}-${c}`, `(${a})${b}-${c}`, `1-${a}-${b}-${c}`, `+1 ${a}-${b}-${c}`, `+1 (${a}) ${b}-${c}`]) out.add(v);
    }
  }
  const zip = id.zip?.replace(/\D/g, "").slice(0, 5);
  if (zip && zip.length === 5) {
    out.add(zip);
    out.add(zip.split("").join(" ")); // spoken digit by digit: "0 2 1 1 6"
  }
  return [...out].filter((v) => v.length >= 4);
}

export function sensitiveValuesFromRecords(records: {
  policyholder?: Policyholder;
  policies?: Policy[];
  claims?: Claim[];
}): string[] {
  const out = new Set<string>();
  const { policyholder, policies, claims } = records;
  if (policyholder) {
    for (const v of dobVariants(policyholder.dateOfBirth)) out.add(v);
    if (policyholder.email) out.add(policyholder.email);
    const { firstName, lastName, phone, zip } = policyholder;
    for (const v of identityValues({ fullName: `${firstName} ${lastName}`, phone, zip })) out.add(v);
  }
  for (const p of policies ?? []) out.add(p.policyNumber);
  for (const c of claims ?? []) {
    out.add(c.policyNumber);
    if (c.product === "health") {
      out.add(c.description);
      for (const w of distinctiveWords(c.description)) out.add(w);
      for (const doc of c.documentsNeeded ?? []) {
        for (const w of distinctiveWords(doc)) out.add(w);
      }
    }
  }
  return [...out].filter((v) => typeof v === "string" && v.trim().length >= 4);
}

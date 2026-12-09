// Fake data for Harborline Insurance (fictional). "Today" in this data set is 2026-12-06.
import type { Claim, CoverageItem, Faq, Policy, Policyholder } from "../domain/types.js";

export const seedPolicyholders: Policyholder[] = [
  { id: "PH-0001", firstName: "Maria", lastName: "Gonzalez", dateOfBirth: "1984-03-17", phone: "+15555550101", email: "maria.gonzalez@example.com", zip: "02116" },
  { id: "PH-0002", firstName: "James", lastName: "O'Connor", dateOfBirth: "1971-09-02", phone: "+15555550102", email: "james.oconnor@example.com", zip: "60614" },
  { id: "PH-0003", firstName: "Priya", lastName: "Raman", dateOfBirth: "1992-11-25", phone: "+15555550103", email: "priya.raman@example.com", zip: "94110" },
  { id: "PH-0004", firstName: "Darnell", lastName: "Washington", dateOfBirth: "1988-06-08", phone: "+15555550104", email: "darnell.washington@example.com", zip: "30308" },
  { id: "PH-0005", firstName: "Mei-Ling", lastName: "Chen", dateOfBirth: "1979-01-30", phone: "+15555550105", email: "meiling.chen@example.com", zip: "98103" },
  { id: "PH-0006", firstName: "Robert", lastName: "Kowalski", dateOfBirth: "1965-12-14", phone: "+15555550106", email: "robert.kowalski@example.com", zip: "48226" },
  { id: "PH-0007", firstName: "Aisha", lastName: "Rahman", dateOfBirth: "1990-05-21", phone: "+15555550107", email: "aisha.rahman@example.com", zip: "77002" },
  { id: "PH-0008", firstName: "Omar", lastName: "Rahman", dateOfBirth: "1987-08-09", phone: "+15555550107", email: "omar.rahman@example.com", zip: "77002" },
];

function healthCoverage(tier: "Bronze" | "Silver" | "Gold"): CoverageItem[] {
  const t = {
    Bronze: { primary: "$40 copay", specialist: "$80 copay after deductible", er: "$500 copay after deductible", urgent: "$100 copay", rx: "$15 generic / $50 brand", mh: "$40 copay", prev: "Covered at 100%" },
    Silver: { primary: "$30 copay", specialist: "$60 copay", er: "$350 copay after deductible", urgent: "$75 copay", rx: "$10 generic / $40 brand", mh: "$30 copay", prev: "Covered at 100%" },
    Gold: { primary: "$20 copay", specialist: "$40 copay", er: "$250 copay", urgent: "$50 copay", rx: "$5 generic / $30 brand", mh: "$20 copay", prev: "Covered at 100%" },
  }[tier];
  return [
    { name: "Preventive care", description: "Annual physical, routine screenings and vaccinations from in-network providers.", costShare: t.prev },
    { name: "Primary care visit", description: "Visits with your primary care physician.", costShare: t.primary },
    { name: "Specialist visit", description: "Visits with in-network specialists.", costShare: t.specialist },
    { name: "Emergency room", description: "Emergency care for a sudden, serious condition.", costShare: t.er },
    { name: "Urgent care", description: "Same-day care for non-life-threatening conditions.", costShare: t.urgent },
    { name: "Prescription drugs", description: "Drugs on the Harborline formulary.", costShare: t.rx },
    { name: "Mental health", description: "Outpatient therapy and counseling.", costShare: t.mh },
  ];
}

const healthExclusions = [
  "Cosmetic procedures",
  "Experimental or investigational treatments",
  "Care received outside the United States except emergencies",
  "Long-term custodial care",
];

function vehicleCoverage(full: boolean): CoverageItem[] {
  const items: CoverageItem[] = [
    { name: "Liability", description: "Injury and property damage you cause to others.", limit: "$100,000 per person / $300,000 per accident / $100,000 property damage" },
  ];
  if (full) {
    items.push(
      { name: "Collision", description: "Damage to your vehicle from a collision.", limit: "Actual cash value", costShare: "Subject to per-claim deductible" },
      { name: "Comprehensive", description: "Theft, vandalism, weather, fire and animal strikes.", limit: "Actual cash value", costShare: "Subject to per-claim deductible" },
      { name: "Roadside assistance", description: "Towing, battery jump, flat tire, lockout.", limit: "Up to 4 service calls per year" },
      { name: "Rental reimbursement", description: "Rental car while your vehicle is being repaired after a covered claim.", limit: "$40 per day, up to 30 days" },
    );
  } else {
    items.push({ name: "Roadside assistance", description: "Towing, battery jump, flat tire, lockout.", limit: "Up to 2 service calls per year" });
  }
  return items;
}

const vehicleExclusions = [
  "Ride-share or delivery use unless endorsed",
  "Racing or competition",
  "Intentional damage",
  "Normal wear and tear",
];

export const seedPolicies: Policy[] = [
  {
    policyNumber: "HL-H-100234", holderId: "PH-0001", product: "health", planName: "Harborline Gold PPO", status: "active",
    effectiveDate: "2026-01-01", renewalDate: "2027-01-01",
    premium: { amount: 412.5, frequency: "monthly", nextDueDate: "2026-12-15" },
    deductible: { amount: 1000, metToDate: 640 }, coverage: healthCoverage("Gold"), exclusions: healthExclusions,
  },
  {
    policyNumber: "HL-V-200451", holderId: "PH-0001", product: "vehicle", planName: "Harborline Full Coverage Auto", status: "active",
    effectiveDate: "2026-04-01", renewalDate: "2027-04-01",
    premium: { amount: 612, frequency: "quarterly", nextDueDate: "2027-01-01" },
    deductible: { amount: 500 }, coverage: vehicleCoverage(true), exclusions: vehicleExclusions,
    vehicle: { year: 2021, make: "Subaru", model: "Outback", vinLast4: "4821" },
  },
  {
    policyNumber: "HL-H-100311", holderId: "PH-0002", product: "health", planName: "Harborline Silver PPO", status: "pending_renewal",
    effectiveDate: "2025-12-31", renewalDate: "2026-12-31",
    premium: { amount: 3180, frequency: "annual", nextDueDate: "2026-12-31" },
    deductible: { amount: 2500, metToDate: 2500 }, coverage: healthCoverage("Silver"), exclusions: healthExclusions,
  },
  {
    policyNumber: "HL-H-100378", holderId: "PH-0003", product: "health", planName: "Harborline Bronze HMO", status: "active",
    effectiveDate: "2026-03-01", renewalDate: "2027-03-01",
    premium: { amount: 289, frequency: "monthly", nextDueDate: "2026-12-10" },
    deductible: { amount: 4500, metToDate: 310 }, coverage: healthCoverage("Bronze"), exclusions: [...healthExclusions, "Care without a referral from your primary care physician"],
  },
  {
    policyNumber: "HL-V-200502", holderId: "PH-0004", product: "vehicle", planName: "Harborline Full Coverage Auto", status: "active",
    effectiveDate: "2026-06-15", renewalDate: "2027-06-15",
    premium: { amount: 148, frequency: "monthly", nextDueDate: "2026-12-15" },
    deductible: { amount: 1000 }, coverage: vehicleCoverage(true), exclusions: vehicleExclusions,
    vehicle: { year: 2019, make: "Honda", model: "Accord", vinLast4: "7305" },
  },
  {
    policyNumber: "HL-V-200703", holderId: "PH-0004", product: "vehicle", planName: "Harborline Basic Liability Auto", status: "pending_renewal",
    effectiveDate: "2025-12-20", renewalDate: "2026-12-20",
    premium: { amount: 540, frequency: "annual", nextDueDate: "2026-12-20" },
    deductible: { amount: 0 }, coverage: vehicleCoverage(false), exclusions: vehicleExclusions,
    vehicle: { year: 2008, make: "Ford", model: "Ranger", vinLast4: "1190" },
  },
  {
    policyNumber: "HL-V-200587", holderId: "PH-0005", product: "vehicle", planName: "Harborline Full Coverage Auto", status: "active",
    effectiveDate: "2026-08-01", renewalDate: "2027-02-01",
    premium: { amount: 702, frequency: "quarterly", nextDueDate: "2026-12-12" },
    deductible: { amount: 500 }, coverage: vehicleCoverage(true), exclusions: vehicleExclusions,
    vehicle: { year: 2023, make: "Tesla", model: "Model 3", vinLast4: "9962" },
  },
  {
    policyNumber: "HL-H-100420", holderId: "PH-0006", product: "health", planName: "Harborline Silver HMO", status: "active",
    effectiveDate: "2026-02-01", renewalDate: "2027-02-01",
    premium: { amount: 1650, frequency: "quarterly", nextDueDate: "2027-01-05" },
    deductible: { amount: 2000, metToDate: 1180 }, coverage: healthCoverage("Silver"), exclusions: [...healthExclusions, "Care without a referral from your primary care physician"],
  },
  {
    policyNumber: "HL-V-200613", holderId: "PH-0006", product: "vehicle", planName: "Harborline Full Coverage Auto", status: "lapsed",
    effectiveDate: "2025-09-01", renewalDate: "2026-09-01",
    premium: { amount: 131, frequency: "monthly", nextDueDate: "2026-09-01" },
    deductible: { amount: 500 }, coverage: vehicleCoverage(true), exclusions: vehicleExclusions,
    vehicle: { year: 2016, make: "Chevrolet", model: "Silverado", vinLast4: "3347" },
  },
  {
    policyNumber: "HL-H-100455", holderId: "PH-0007", product: "health", planName: "Harborline Gold PPO", status: "active",
    effectiveDate: "2026-01-01", renewalDate: "2027-01-01",
    premium: { amount: 4980, frequency: "annual", nextDueDate: "2027-01-01" },
    deductible: { amount: 1000, metToDate: 975 }, coverage: healthCoverage("Gold"), exclusions: healthExclusions,
  },
  {
    policyNumber: "HL-V-200644", holderId: "PH-0007", product: "vehicle", planName: "Harborline Full Coverage Auto", status: "active",
    effectiveDate: "2026-05-10", renewalDate: "2027-05-10",
    premium: { amount: 165, frequency: "monthly", nextDueDate: "2026-12-10" },
    deductible: { amount: 750 }, coverage: vehicleCoverage(true), exclusions: vehicleExclusions,
    vehicle: { year: 2022, make: "Toyota", model: "RAV4", vinLast4: "6618" },
  },
  {
    policyNumber: "HL-H-100456", holderId: "PH-0008", product: "health", planName: "Harborline Bronze PPO", status: "active",
    effectiveDate: "2026-01-01", renewalDate: "2027-01-01",
    premium: { amount: 301, frequency: "monthly", nextDueDate: "2026-12-18" },
    deductible: { amount: 5000, metToDate: 1220 }, coverage: healthCoverage("Bronze"), exclusions: healthExclusions,
  },
];

export const seedClaims: Claim[] = [
  {
    claimNumber: "CLM-300101", policyNumber: "HL-H-100234", holderId: "PH-0001", product: "health",
    incidentDate: "2026-11-20", filedDate: "2026-11-24", type: "Outpatient imaging", description: "MRI of left knee",
    status: "under_review", amountClaimed: 1850, lastUpdated: "2026-12-01",
    nextStep: "A claims reviewer is looking at it now, and you should hear back within about 5 business days.",
  },
  {
    claimNumber: "CLM-300102", policyNumber: "HL-V-200451", holderId: "PH-0001", product: "vehicle",
    incidentDate: "2026-10-03", filedDate: "2026-10-04", type: "Collision", description: "Rear-ended at a stoplight; bumper and trunk damage.",
    status: "paid", amountClaimed: 3420, amountApproved: 2920, lastUpdated: "2026-10-28",
    nextStep: "Payment has been issued, so nothing more is needed from you.",
  },
  {
    claimNumber: "CLM-300103", policyNumber: "HL-H-100311", holderId: "PH-0002", product: "health",
    incidentDate: "2026-11-10", filedDate: "2026-11-12", type: "Outpatient procedure", description: "Colonoscopy with polyp removal",
    status: "awaiting_documents", amountClaimed: 4200, lastUpdated: "2026-11-30",
    nextStep: "We need a couple of documents from you before we can continue, and you can upload them in the portal or app.",
    documentsNeeded: ["Itemized bill from the facility", "Pathology report"],
  },
  {
    claimNumber: "CLM-300104", policyNumber: "HL-H-100378", holderId: "PH-0003", product: "health",
    incidentDate: "2026-12-02", filedDate: "2026-12-04", type: "Urgent care", description: "Urgent care visit for a sprained ankle with X-ray",
    status: "received", amountClaimed: 385, lastUpdated: "2026-12-04",
    nextStep: "We have received your claim, and it will be assigned to a reviewer within 2 business days.",
  },
  {
    claimNumber: "CLM-300105", policyNumber: "HL-H-100420", holderId: "PH-0006", product: "health",
    incidentDate: "2026-09-18", filedDate: "2026-09-22", type: "Outpatient visit", description: "Cardiology consultation and echocardiogram",
    status: "approved", amountClaimed: 2100, amountApproved: 1640, lastUpdated: "2026-12-03",
    nextStep: "Your claim is approved, and payment should go out within the next 3 to 5 business days.",
  },
  {
    claimNumber: "CLM-300106", policyNumber: "HL-V-200502", holderId: "PH-0004", product: "vehicle",
    incidentDate: "2026-11-15", filedDate: "2026-11-16", type: "Comprehensive", description: "Hail damage to roof and hood.",
    status: "under_review", amountClaimed: 5100, lastUpdated: "2026-11-29",
    nextStep: "An adjuster will contact you to schedule an inspection of the vehicle.",
  },
  {
    claimNumber: "CLM-300107", policyNumber: "HL-V-200587", holderId: "PH-0005", product: "vehicle",
    incidentDate: "2026-10-12", filedDate: "2026-10-14", type: "Glass", description: "Cracked windshield from road debris.",
    status: "denied", amountClaimed: 640, amountApproved: 0, lastUpdated: "2026-11-05",
    nextStep: "The claim was denied because the repair cost is below your deductible, and a licensed agent can walk you through the appeal options.",
  },
  {
    claimNumber: "CLM-300108", policyNumber: "HL-H-100455", holderId: "PH-0007", product: "health",
    incidentDate: "2026-06-05", filedDate: "2026-06-08", type: "Outpatient visit", description: "Physical therapy sessions for lower back pain",
    status: "closed", amountClaimed: 960, amountApproved: 960, lastUpdated: "2026-08-15",
    nextStep: "This claim is closed and fully paid, so nothing more is needed.",
  },
  {
    claimNumber: "CLM-300109", policyNumber: "HL-H-100456", holderId: "PH-0008", product: "health",
    incidentDate: "2026-11-01", filedDate: "2026-11-05", type: "Prescription", description: "Prescription fill for asthma inhaler",
    status: "paid", amountClaimed: 185, amountApproved: 150, lastUpdated: "2026-11-18",
    nextStep: "Payment has been issued, so nothing more is needed from you.",
  },
  {
    claimNumber: "CLM-300110", policyNumber: "HL-V-200644", holderId: "PH-0007", product: "vehicle",
    incidentDate: "2026-11-28", filedDate: "2026-12-01", type: "Collision", description: "Side-swipe in a parking lot; driver-side door damage.",
    status: "awaiting_documents", amountClaimed: 2300, lastUpdated: "2026-12-04",
    nextStep: "We are waiting on a few items from you, and you can upload them in the portal or app.",
    documentsNeeded: ["Photos of the damage", "Police report or incident number", "Repair estimate from a body shop"],
  },
];

export const seedFaqs: Faq[] = [
  {
    id: "FAQ-001", question: "What are your office hours? What time are you open?",
    answer: "Harborline is open Monday through Friday from 8 a.m. to 8 p.m. Eastern, and Saturday from 9 a.m. to 1 p.m. Eastern. We are closed on Sundays.",
    tags: ["hours", "open", "time", "office", "schedule", "closed", "saturday"],
  },
  {
    id: "FAQ-002", question: "What is the grace period if I miss a premium payment?",
    answer: "Health policies have a 30-day grace period and vehicle policies have a 10-day grace period after the due date. Coverage may be suspended or lapse if payment is not received by the end of the grace period.",
    tags: ["grace", "period", "late", "payment", "lapse", "premium", "missed"],
  },
  {
    id: "FAQ-003", question: "How does a deductible work?",
    answer: "Your deductible is the amount you pay out of pocket before your plan starts paying for covered services that are subject to it. For health plans it resets each plan year. For vehicle policies it applies per claim.",
    tags: ["deductible", "out-of-pocket", "cost", "pay"],
  },
  {
    id: "FAQ-004", question: "What is the difference between a copay and coinsurance?",
    answer: "A copay is a flat dollar amount you pay for a service, such as $30 for a primary care visit. Coinsurance is a percentage of the cost you pay, such as 20 percent, after any deductible applies.",
    tags: ["copay", "coinsurance", "cost", "share", "percentage"], product: "health",
  },
  {
    id: "FAQ-005", question: "How do I file a claim?",
    answer: "Claims can be filed through the Harborline online portal or the Harborline mobile app. This phone assistant cannot file a claim in this version, but it can check the status of an existing claim or schedule a callback from a licensed agent.",
    tags: ["file", "claim", "submit", "portal", "app", "new"],
  },
  {
    id: "FAQ-006", question: "How long does claim processing take?",
    answer: "Most health claims are processed within 10 to 15 business days after we receive all documents. Vehicle claims are usually assessed within 5 to 7 business days, though repairs and inspections can add time.",
    tags: ["claim", "processing", "time", "how long", "status", "wait", "days"],
  },
  {
    id: "FAQ-007", question: "How do I add a driver to my auto policy?",
    answer: "Adding a driver changes your premium, so it must be done through the portal or with a licensed agent. Have the driver's name, date of birth and license number ready. This assistant can schedule a callback for you.",
    tags: ["driver", "add", "household", "policy", "change"], product: "vehicle",
  },
  {
    id: "FAQ-008", question: "What is the roadside assistance phone number?",
    answer: "Call Harborline Roadside Assistance at 1-800-555-0199, available 24 hours a day, 7 days a week, for towing, battery jump, flat tire and lockout help, subject to your policy's service-call limit.",
    tags: ["roadside", "tow", "towing", "breakdown", "battery", "flat", "lockout", "number"], product: "vehicle",
  },
  {
    id: "FAQ-009", question: "How do I get a copy of my insurance ID card?",
    answer: "Digital ID cards for health and vehicle policies are available in the Harborline portal and mobile app, and you can print or add them to your phone wallet. A licensed agent can also arrange a mailed card.",
    tags: ["id", "card", "proof", "insurance", "wallet", "print"],
  },
  {
    id: "FAQ-010", question: "What payment methods do you accept?",
    answer: "You can pay your premium by bank account (ACH), debit or credit card, or by mailing a check. Automatic payments can be set up in the portal.",
    tags: ["payment", "pay", "methods", "card", "ach", "check", "autopay", "premium"],
  },
  {
    id: "FAQ-011", question: "How do I cancel my policy?",
    answer: "Cancellations must be handled by a licensed agent, who will explain any refund or effect on coverage. This assistant cannot cancel a policy, but it can schedule a callback.",
    tags: ["cancel", "cancellation", "terminate", "stop", "agent", "refund"],
  },
  {
    id: "FAQ-012", question: "What if I get care from an out-of-network provider?",
    answer: "PPO plans cover out-of-network care at a lower rate, and you may owe more of the cost. HMO plans generally do not cover out-of-network care except in an emergency. Check a provider's network status before your visit.",
    tags: ["out-of-network", "network", "provider", "doctor", "ppo", "hmo"], product: "health",
  },
  {
    id: "FAQ-013", question: "What is prior authorization?",
    answer: "Prior authorization is approval from Harborline before certain services, such as some imaging, surgeries and specialty drugs, are covered. Your provider usually submits the request. Approval is not a guarantee of payment.",
    tags: ["prior", "authorization", "preauthorization", "approval", "referral", "procedure"], product: "health",
  },
  {
    id: "FAQ-014", question: "What should I do after a car accident?",
    answer: "First make sure everyone is safe and call 911 if anyone is hurt. Exchange information with the other driver, take photos, and get a police report number if possible. Then file a claim through the portal or app as soon as you can.",
    tags: ["accident", "crash", "collision", "wreck", "claim", "police"], product: "vehicle",
  },
  {
    id: "FAQ-015", question: "How do I update my address?",
    answer: "Address changes can affect your premium and coverage, so in this version they must be made by a licensed agent. This assistant can schedule a callback for you.",
    tags: ["address", "update", "change", "move", "moved", "contact", "zip"],
  },
];

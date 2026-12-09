# AI Insurance Receptionist — Project Plan

A portfolio prototype inspired by Phonely (YC): an AI voice agent that answers
phone calls for a fictional insurance company.

## Goal

A policyholder calls a real phone number and talks to an AI receptionist that
can verify who they are, answer questions about their policy, tell them where
their claim stands, and hand them to a human when needed. Staff can watch calls
and review what happened on a web dashboard.

## The fictional company

- **Name:** Harborline Insurance (fictional; no real brand used)
- **Products:** Health insurance and Vehicle insurance
- **Data:** All policyholders, policies and claims are fake, generated for the demo.

## Scope — Version 1

### What callers can do
1. **Policy questions** — coverage, deductible, premium due, renewal date,
   general FAQs (office hours, grace period, how deductibles work).
2. **Claim status lookup** — where an existing claim stands and what happens next.
3. **Agent callback & transfer** — book a callback with a licensed agent, or be
   handed to a human right away.

### What staff can do (dashboard)
- See a list of calls with outcome and a short AI summary
- Read the full transcript of any call
- Watch a call live
- See scheduled callbacks
- See basic metrics: calls handled, transfer rate, response speed

### Out of scope for V1 (possible later)
- Filing a new claim by voice (first notice of loss)
- Taking payments
- Changing contact details
- Languages other than English
- Real customer data or integration with a real insurer's systems

## Rules the agent must follow

- Verify the caller's identity before sharing any policy or claim details.
- Never promise or decide coverage — only read back what the policy says.
- Never give medical advice (important for health insurance calls).
- Transfer to a human for: repeated failed verification, upset callers,
  disputes, cancellations, or anything medical/legal.
- Tell the caller the call may be recorded.
- Hide sensitive details (dates of birth, policy numbers, health information)
  in stored transcripts and logs.

## Decisions made

| Topic | Decision |
|---|---|
| Backend language | Node.js / TypeScript |
| LLM provider | Swappable — not tied to one vendor |
| Insurance products | Health + Vehicle |
| V1 caller features | Policy questions, claim status, callback/transfer |
| First LLM (Phase 1) | Claude Opus 5.5 (`claude-opus-5-5`, effort `low`) behind `src/llm/` adapter; model/effort set by env, so a faster model can be swapped in for voice latency |
| Agent loop | Hosted by us (own tool loop over the neutral `LLMProvider` interface), not a managed agent service — keeps the provider swappable and latency under our control |
| Caller verification | Full name + date of birth + (policy number, or phone on file + ZIP on file). Caller ID can supply the phone but never replaces the ZIP. 3 failed attempts → automatic transfer |
| Rule enforcement | Safety rules enforced in code, not only in the prompt: tools refuse policy/claim data until `verify_identity` succeeds, only return the verified caller's records, and force a transfer after 3 failed attempts; transcripts are redacted on write |

## Phases

### Phase 1 — Agent brain (text only) — built 2026-12-06; live-model test pending credentials
Build the conversation logic and test it by typing, with no voice yet.
- Fake company data in place
- Identity check, policy questions, claim status, callback/transfer working
- Agent rules (above) enforced
- **Done when:** a full conversation for each caller task works in a text chat.

### Phase 2 — Voice in the browser
Talk to the agent through the computer's microphone and speakers.
- Natural back-and-forth conversation
- Caller can interrupt the agent
- **Done when:** a spoken conversation feels responsive (target under ~1 second
  before the agent starts replying).

### Phase 3 — Real phone calls
Connect the agent to a real phone number.
- Calls answered by the agent
- Transfer to a human works
- Text message confirmation for booked callbacks
- **Done when:** someone can call the number from their phone and complete each
  caller task.

### Phase 4 — Staff dashboard
- Call list, transcripts, live call view, callbacks, metrics
- **Done when:** every call made in Phase 3 shows up with transcript and summary.

### Phase 5 — Testing & portfolio polish
- Simulated callers that test the agent (confused caller, upset caller, someone
  trying to access another person's policy) and score whether rules were followed
- Response-speed measurements shown on the dashboard
- Deployed live
- README with architecture diagram
- 60-second demo video
- **Done when:** the project can be shared on a resume with a live link and demo.

## Open questions (to decide when we reach them)

- Which speech-to-text and text-to-speech services to use (Phase 2)
- Which LLM to start with behind the swappable layer (Phase 1)
- Where to host the backend and dashboard (Phase 5)
- Whether to add new-claim filing after V1 is done
- Lockout is per call; Phase 3 needs a per-caller-ID / per-policyholder lockout counter across calls.

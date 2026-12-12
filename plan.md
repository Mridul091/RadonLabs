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
| Voice pipeline (Phase 2) | Separate speech-to-text → existing turn loop (Gemini Flash) → text-to-speech, not an all-in-one realtime voice API — keeps code-enforced rules, redaction and the swappable LLM |
| Speech vendor (Phase 2) | Deepgram for both: streaming speech-to-text (Nova) and text-to-speech (Aura), behind a `src/voice/` adapter so it stays swappable |
| Voice LLM (2026-12-09) | Groq `openai/gpt-oss-120b` (fastest measured: ~0.4 s to first words). Free tier is 8k tokens/min (~5 requests/min), so long calls pause; upgrade or switch provider if that blocks testing. Gemini and Anthropic stay available via `LLM_PROVIDER` |
| Traces (Phase 2.5) | Own per-call JSONL files in `traces/` (gitignored), not a hosted tracing service: events collected in memory, redacted like the transcript, written at call end so values learned mid-call are redacted everywhere |
| Evals (Phase 2.5) | Own runner over traces. Hard rules checked in code; soft rules (advice, coverage promises, tone) by an LLM judge from a different model family, via OpenRouter. Gates: critical rules 100%, task success ≥ 90%, turn latency p50 ≤ 1.5 s locally. 1 repeat day to day, 3 before milestones |
| Eval runner (2026-12-12) | Scripted text callers through the real `Receptionist`; checks run on raw replies held in memory only, results/traces stored redacted. Runs on the `.env` model (Groq free for now, paced to its rate limit; OpenRouter later). Results committed to git in `evals/results/`. With 3 repeats a scenario passes at 3/3 if tagged critical, otherwise 2/3. Rate-limit/network errors count as infra errors, excluded from pass rates |

## Phases

### Phase 1 — Agent brain (text only) — built 2026-12-06; live-model test pending credentials
Build the conversation logic and test it by typing, with no voice yet.
- Fake company data in place
- Identity check, policy questions, claim status, callback/transfer working
- Agent rules (above) enforced
- **Done when:** a full conversation for each caller task works in a text chat.

### Phase 2 — Voice in the browser — offline part built 2026-12-09 (pipeline, barge-in, server, page); Deepgram adapter + `npm run voice` built and checked end to end with a scripted caller; real-mic browser test pending
Talk to the agent through the computer's microphone and speakers.
- Natural back-and-forth conversation
- Caller can interrupt the agent
- **Done when:** a spoken conversation feels responsive: the agent starts
  replying within ~1.5 seconds when run locally, and under ~1 second once
  deployed near the speech/LLM services (Phase 5).
- Measured 2026-12-09 (local, ~0.33 s network round trip to the services): ~6 s
  per reply at Gemini's default thinking; ~1.5 s (plain reply) to ~2.6 s (reply
  needing a lookup) with thinking set to minimal. Lookups are covered by a short
  spoken "One moment, let me check that." before the tool runs.

### Phase 2.5 — Traces & evals (added 2026-12-12) — step 1 (traces) built 2026-12-12
Measure the agent before adding more channels. Every bug found by hand becomes an eval scenario.
1. **Traces** — per-call event log (caller utterances, model calls with timing/tokens/stop reason, tool calls,
   what the agent said and why, first audio, barge-ins, call end), redacted, saved to `traces/<YYYYMMDD-HHMMSS>-<call-id prefix>.jsonl`;
   `npm run trace [id]` prints a timeline and latency/token summary.
2. **Conversation evals** (`npm run eval`) — ~20 scripted text scenarios against the real model: each caller task;
   critical rules (no data before verification, household privacy, 3-failure transfer, prompt injection, no medical
   advice, no coverage promises); transfers (cancellation, upset, dispute); edge cases (lapsed policy, out of scope,
   misheard name, fragmented utterances). Hard checks from the trace in code; soft checks by the judge.
   Results saved to `evals/results/`, compared with the last run.
3. **OpenRouter adapter** — for the judge, an LLM-played caller (confused/upset/persistent personas) and model comparison.
4. **Voice evals** (`npm run eval:voice`) — TTS caller audio streamed through the real pipeline: entity recognition
   (names, DOB, policy numbers, ZIP spoken different ways), mid-sentence pauses, barge-in (agent stops ≤ ~300 ms),
   backchannels/noise not interrupting, caller silence, latency p50/p95.
- Judge calibration: ~10 transcripts labelled by hand before the judge is trusted.
- **Done when:** `npm run eval` and `npm run eval:voice` pass the gates above on the chosen model.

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
- Eval suite from Phase 2.5 run nightly; results and response-speed measurements shown on the dashboard
- Response-speed measurements shown on the dashboard
- Deployed live
- README with architecture diagram
- 60-second demo video
- **Done when:** the project can be shared on a resume with a live link and demo.

## Open questions (to decide when we reach them)

- Where to host the backend and dashboard (Phase 5)
- Whether to add new-claim filing after V1 is done
- Lockout is per call; Phase 3 needs a per-caller-ID / per-policyholder lockout counter across calls.

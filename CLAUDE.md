# AI Insurance Receptionist

Project plan, scope, agent rules and phases: see `plan.md`. Keep it updated
when decisions are made.

## Coding style: ponytail (always on, level: full)

Follow `.claude/skills/ponytail/SKILL.md` on every coding task, for the lead and every subagent:
the smallest complete change, reuse before adding, no unrequested abstractions or config,
a test for any new non-trivial logic, and `shortcut: <limit>, <when to upgrade>` comments for
known limits. Never cut: input validation, PII redaction, identity checks, error handling.
Reviews use `/ponytail-review` (a change) or `/ponytail-audit` (whole repo); `/ponytail-debt` lists shortcuts.
Switch level with `/ponytail lite|ultra`; "stop ponytail" turns it off.

## Commands

- `npm test` — all tests (offline; uses the scripted provider)
- `npm run typecheck`
- `npm run trace [id]` — show the newest saved call trace (traces/), or the one whose file name contains `id`
- `npm run chat` — text chat with the receptionist (needs `ant auth login` or `ANTHROPIC_API_KEY`); `LLM_PROVIDER=scripted npm run chat` runs offline
- `LLM_PROVIDER=gemini npm run chat` — same, on Gemini (needs `GEMINI_API_KEY` in `.env`)
- `LLM_PROVIDER=groq npm run chat` — same, on Groq gpt-oss-120b (needs `GROQ_API_KEY`)
- `CALLER_PHONE=+15555550101 npm run chat` simulates caller ID
- `npm run voice` — browser voice call at http://localhost:3000 (needs `DEEPGRAM_API_KEY` + LLM credentials in `.env`; use headphones)

- After adding a package, if vitest fails with "Cannot find native binding" (npm drops rolldown's platform package from the lockfile): `rm -rf node_modules package-lock.json && npm install`

## Code map

- `src/domain/types.ts`, `src/llm/types.ts`, `src/agent/session.ts` — shared contracts (lead-owned)
- `src/llm/` — provider adapters; the only place a vendor SDK may be imported
- `src/agent/` — prompt, tools, verification, turn loop, transcript
- `src/privacy/redact.ts` — redaction applied to everything stored or logged
- `src/data/` — fake Harborline data + in-memory repository

## How work is organised

The main session (Opus) is the **lead**: it plans, makes design decisions,
breaks work into tasks, delegates, and integrates/accepts the results. The user
has authorised the lead to spawn subagents freely, several in parallel when the
tasks are independent.

| Agent | Model | Use for |
|---|---|---|
| `implementer` | Sonnet | Writing code for one well-scoped task |
| `reviewer` | Sonnet | Read-only review of a finished change |
| `scout` | Haiku | Quick lookups, file/codebase/doc summaries |
| `runner` | Haiku | Running tests, typecheck, lint, builds; reporting results |

Guidelines for the lead:
- Do the architecture, interface and data-model design yourself; delegate the
  implementation. Small edits (a few lines) are faster done directly.
- Give each subagent a self-contained brief: goal, files it owns, interfaces to
  follow, acceptance criteria. Subagents don't see this conversation.
- Run independent tasks in parallel; never give two parallel implementers the
  same file. Use `isolation: "worktree"` when parallel work could collide.
- Pick the cheapest model that can do the job: Haiku for lookup and running
  commands, Sonnet for code and review, Opus only for hard design or debugging.
- Verify before accepting: run `reviewer` on non-trivial changes and `runner`
  for tests/typecheck. Report outcomes to the user truthfully.

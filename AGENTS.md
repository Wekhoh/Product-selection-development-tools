# Project working agreement

## 1. Startup, continuity & owner communication

- Read [docs/STATE.md](docs/STATE.md), [docs/SPEC.md](docs/SPEC.md), and [docs/SELECTION-AGENT-UPGRADE.md](docs/SELECTION-AGENT-UPGRADE.md) before any selection run, review, or code task (plus git-ignored `.local/state/CANDIDATE-PROGRESS.md` and `.local/state/OWNER-OPERATING-NOTES.md` whenever `.local/` exists). Reread them after `/compact` or context compaction. Use [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for module boundaries, [docs/RUNBOOK.md](docs/RUNBOOK.md) for CLI/browser operations, and [docs/CONTEXT-ROUTER.md](docs/CONTEXT-ROUTER.md) for historical background.
- Keep [docs/STATE.md](docs/STATE.md) as the single maintained task and recovery record, updated at milestones.
- Report to `主人` in clear, self-contained plain Simplified Chinese (`说人话`, conclusion and real seller/margin impact first, free of internal reasoning or subagent shorthand). Serve HTML reports via rendered `http://127.0.0.1:<port>/...` URLs (`serve-report`), never bare local `.html` paths.

## 2. Authority hierarchy, coding standards & persistence

- **Priority order when instructions interact:**
  1. **Immutable safety & business-math red lines:** [docs/SPEC.md](docs/SPEC.md) 4 hard kill lines, 2027 FBA/Kaiqi schedules (`src/rates/`), 21-item `r59` `BigInt` scoring ([docs/design/reference-profile.r59.draft.json](docs/design/reference-profile.r59.draft.json)), owner-confirmed cutoffs in `src/business-thresholds.mjs` (`test/business-thresholds.test.mjs` — zero AI-invented numbers), `$200/month` natural-month realized-spend ceiling (`Auto-recharge OFF`, `max_retries = 0` on billable `POST`, paid `Astra` blocked, PII/secret redaction), and zero unapproved store/ad writes or 1688 messages.
  2. **`主人`'s current explicit instruction:** When `主人` authorizes refactoring, architectural consolidation, or slimming, superseded internal wrappers and obsolete over-defensive mock tests may be retired in lockstep.
  3. **Prior engineering conventions & legacy internal scaffolding.**
- **Execution & code quality ([docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)):** Reuse canonical `src/` entrypoints (never create ad-hoc shadow scripts in `.local/trials/` or `scratch/`), avoid unnecessary shallow wrapper indirection, and **never code-golf** (do not compress readable logic into dense one-liners or cryptic short names merely to cut line count). Within authorized scope, state reasonable reversible assumptions, persist through caller migration and `node --test` verification, and clean up temporary files and background processes before finishing.

## 3. Gemini Principal Lead + `GPT-6.2 Astra` (`Codex CLI`) collaboration

- Local subscription `Codex CLI` (`-m gpt-6.2-astra -c model_reasoning_effort="max" -c service_tier="default" -c web_search="live"`, stripping `OPENAI_*` / `CODEX_API_KEY` for `$0` API spend, subagents permitted on independent slices) follows the 3-mode prompting standard (**Execution / Review / Brainstorming**) in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).
- **1-Round GPT Review Cap & Zero-Edit Owner Two-Bucket Approval Gate:** Non-exempt changes (touching spending/budget, PII/redaction, request recovery, or core economics/scoring/gates) run **strictly 1 round max** of fresh-context `GPT-6.2 Astra` review (pure docs/hygiene-only and owner-approved slimming PRs are exempt). Make **strictly ZERO code edits** after any GPT review until presenting a plain-Chinese **`桶 A: 真问题·建议修` / `桶 B: 过度防御·建议驳回`** summary to `主人` and receiving explicit approval.

## 4. Browser, SP-API, privacy & local disk safety

- **Emergency stops & strict store-write ban:** Reuse local signed-in Chrome under the 5 anti-slider rules (`src/sourcing-browser.mjs`, [docs/RUNBOOK.md](docs/RUNBOOK.md)). Pause immediately on `CAPTCHA_PAUSED`, unavailable finalist read-only SP-API (`sp_api_read_only`), or real market/supplier collisions with active rules. **Never open Amazon Seller Central or advertising consoles/login pages in any browser**, and never execute store/ad writes or 1688 supplier messages without per-item `主人` approval.
- **Zero-dependency local isolation & safe cleanup:** Keep Node.js 24 ESM runtime dependency-free (`enabled: false` by default for paid OpenAI HTTP in offline/CI runs; PowerShell 7 + UTF-8 Python for auxiliary scripts). Keep secrets, raw payloads, candidate data, and live SQLite ledgers strictly inside git-ignored `.local/`. Auto-delete only transient current-step scraps; **never self-delete historical, superseded, or uncertain files** — run `node src/phase2-cli.mjs prune-local --dry-run` and ask `主人` with the two-column manifest before deleting anything.

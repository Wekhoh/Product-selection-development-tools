# Product selection development tools

An independent, open-source product-selection tool for personal use and optional self-hosting.

**Current stage: Revision 59 (`r59`) sole active runtime, 3-layer 2027 FBA/economics engine (`src/rates/`, `src/fba-calculator.mjs`, `src/economics.mjs`), Curatorial Studio (`01 视觉策展室`) HTML report (`src/report.mjs`, `src/report-studio-css.mjs`), provider & Keepa adapters (`src/adapters/`), daily single-item/small-batch CLI entrypoints (`src/phase2-cli.mjs`), audited business-threshold registry (`src/business-thresholds.mjs`), and Scheme A `src/openai/` + subscription `Codex CLI` integration complete.** The offline runner applies 21 mappings (8 groups, 100 points) to explicit local evidence, ranks all qualifying cards (`complete`, `seasonal_eligible`, and `sample_pending_qualifying`) by supported points out of 100, and produces self-contained script-free Chinese decision cards. Historical `r50–r58` frozen replay is archived intact on Git tag `archive/r50-r58-frozen-replay-20261125` (and `docs/archive/design/reference-profile.r58.archived.json`). Importing modules or the profile never starts external requests.

## Pick up work from any coding agent

1. Read the [working agreement](AGENTS.md) and [current assignment](docs/STATE.md#current-assignment-and-status). Codex leads integration. An authorized collaborator can use the same Node 24 CLI without access to earlier chats.
2. Confirm the database path and batch ID. Inspect with `node src/phase2-cli.mjs status --db <sqlite-path> --batch-id <id>`. Plain `resume` with those same arguments is also read-only. Omitting the ID selects the most recently updated batch.
3. Check the [progress fields](docs/RUNBOOK.md#reading-batch-progress), missing receipts and [run permissions](docs/SELECTION-AGENT-UPGRADE.md#running-and-resuming-a-selection-batch). Leave stopped batches stopped. A missing tool or response is an open question. Keep the same ledger, approved scope and original attempt ID.
4. Only an authorized operator may [record evidence or take over the batch](docs/RUNBOOK.md#resuming-a-targeted-investigation). Keep one active operator. For agent-led investigations use the [host decision handoff](docs/RUNBOOK.md#optional-host-decisions) on start and resume. Follow the [active business rules](docs/SPEC.md). OpenAI workflow receipts and the subscription Gate-4 review remain required.

## Run the offline examples

Use Node.js 24 or newer; this repository has zero third-party npm dependencies and no embedded credentials.

For live contact-sheet rendering (`scripts/render_contact_sheet.py`), install `Python 3.11+` with `Pillow` (`python -m pip install Pillow`). Clean clones initialize local state via `node src/phase2-cli.mjs init --db .local/state/selection.sqlite` (store OpenAI credentials at `.local/secrets/openai-credentials.json`; pass `--offline` / `--dry-run` on `redteam-review` when running without a local `Codex` subscription).

```sh
node --test
node src/phase2-cli.mjs export-report --db :memory: --batch fixtures/synthetic-batch.json --profile docs/design/reference-profile.r59.draft.json --output outputs/example
```

Serve and preview rendered HTML reports locally via `serve-report` (`http://127.0.0.1:<port>/...`) rather than opening raw `.html` source in an editor:

```sh
node src/phase2-cli.mjs serve-report --dir outputs/example --port 4179
```

These cards are explicitly synthetic. For live product selection, follow the [active specification](docs/SPEC.md), keep batches, databases, ledgers, and outputs in ignored local directories (`.local/`, `data/`, `outputs/`), and retain original evidence. Consult the [archived input contract](docs/archive/design/TRIAL-INPUT.md) or [archived decisions](docs/archive/DECISIONS.md) only when reviewing an earlier batch or tracing a past decision. A missing total stays unknown; supported points are not scaled to 100.

To include the reviewed source-word-to-form trail, add the optional discovery bundle:

```sh
node src/phase2-cli.mjs export-report --db :memory: --batch fixtures/synthetic-batch.json --profile docs/design/reference-profile.r59.draft.json --discovery fixtures/synthetic-discovery.json --output outputs/example-linked
```

To inspect the SQLite store, daily single-product / batch workflows, OpenAI budget status, offline Terra `xhigh` Batch `.jsonl` builder, and dry-run Gate-4 red-team packet validator on synthetic fixtures (without touching live provider accounts or spending credits):

```sh
node src/phase2-cli.mjs init --db outputs/example-phase2.sqlite
node src/phase2-cli.mjs export-report --output outputs/example-report --db outputs/example-phase2.sqlite --batch fixtures/synthetic-batch.json --profile docs/design/reference-profile.r59.draft.json --discovery fixtures/synthetic-discovery.json
node src/phase2-cli.mjs status --db outputs/example-phase2.sqlite
node src/phase2-cli.mjs openai-status --db outputs/example-phase2.sqlite
```

This offline example registers a synthetic lead, then reads the next forms from the same local store.

```sh
node --input-type=module -e "import { writeFileSync } from 'node:fs'; writeFileSync('outputs/example-daily-batch.json', JSON.stringify({ items: [{ keyword: 'desk tray', form: { form_id: 'example-desk-tray', label: 'Synthetic Desk Tray', buyer_task: 'Sort desk tools' } }] }))"
node src/phase2-cli.mjs daily-batch --db outputs/example-phase2.sqlite --input outputs/example-daily-batch.json --limit 10
node src/phase2-cli.mjs daily-batch --db outputs/example-phase2.sqlite --from-store --limit 10 --dry-run
```

The following commands reconcile the OpenAI budget, build offline Batch `.jsonl` bundles, and run Gate-4 reviews. Paid OpenAI HTTP requests are disabled by default. `redteam-review` stays offline with `--dry-run` or `--offline`. Live reviews use subscription-backed `codex exec`. The `--model` flag overrides [`DEFAULT_CODEX_MODEL`](src/openai/codex-runner.mjs). The [threshold registry](src/business-thresholds.mjs) supplies the default service tier and reasoning effort.

```sh
node src/phase2-cli.mjs openai-reconcile --db outputs/example-phase2.sqlite --monthly-limit-cents 20000
node src/phase2-cli.mjs openai-batch-build --task rights-prescreen --input outputs/rights-items.json --output outputs/rights-batch.jsonl
node src/phase2-cli.mjs redteam-review --packet outputs/packet.json --output outputs/review.json --effort max --dry-run
```

## Daily operator entrypoints & 0→1 blueprint commands

For a fresh selection run from 0→1 to 10 decision cards, `node src/phase2-cli.mjs --help` lists all canonical operator commands (all live assembly, preflight, scoring, and redaction run inside tested `src/` entrypoints—never untracked ad-hoc scripts):

1. **Discovery (keyword & third-party selection tools as primary, social media as auxiliary):**
   - The discovery planner extracts grounded search queries from non-keyword sources for SellerSprite/SIF verification. Historical social-extraction receipts remain available for replay.
2. **Visual peer checks, regular prices, SP-API calibration and 1688 sourcing**
   - `price-band` computes category boundaries and the three listing-age price bands. `openai-task --task spec-matcher` accepts ordered peer inputs, including a final partial pack.
   - `sp-api-calibrate` extracts read-only SP-API `catalogItems` (target and matched true-comparable FBA peers), `productFees` (category referral fraction only), and `listingsRestrictions` calibration before finalist profit evaluation (distinguishing peer brand-gating from white-label category sale bans).
   - Use the `luna-1688-rank` shortlist first. If a listing fails, the [host can select a remaining offer](docs/RUNBOOK.md#optional-host-decisions), including a different link from the same supplier. Count verified suppliers separately from links. Use `1688-vision` to check the exact kit against the listing. Use reliable Amazon retail packaging for costs.
   - Follow the [screening rules](docs/SPEC.md). Use eligible regular prices and a verified complete kit from one supplier per scenario. Use `solve-min-price`, `profit-check` and `openai-preflight` with the current fee schedules. If other conditions hold and the supported upper margin reaches 30%, continue the investigation even if the low end falls short. Keep missing evidence distinct from a failed margin.
3. **Gate 2/3 deep mining, US design patent visual comparison & 1688 inquiry checklist:**
   - `openai-task` runs `--task review-judge`, `--task return-cause-diagnosis` (verbatim 1–3★ return/complaint quotes), `--task rights-prescreen` (resumable background web search), `--task patent-visual-compare` (side-by-side Simplified Chinese comparison of active `USD...` drawings fetched via `fetch-patent-drawings` against 1688 factory photos), and `--task factory-inquiry-1688` (copy-paste 5-bullet Chinese 1688 inquiry checklist, `auto_send_prohibited: true`).
4. **Canonical batch assembly, Gate-4 independent review, 10-card queue & local preview:**
   - `assemble-live-batch --db <sqlite> --spec <live-spec.json> --report-dir <dir>` replays local evidence into an empty or existing database. It records verified complete sets and exact CPC bounds, applies peer rulings, scores once, and binds each evaluation and its evidence to the same form. The CLI writes `result.json`, `index.html`, and their hashes in `receipt.json`. Use `--batch-out <batch.json>` to also export the bound input.
   - `redteam-review` runs Gate-4 independent review on qualifying cards using the settings above. Use `assemble-live-batch` to apply confirmed peer comparability rulings and recompute the results.
   - Preview queued cards with `daily-batch --db <sqlite> --from-store --limit 10 --dry-run`. Omitting `--dry-run` can mark selected forms as presented. Use `status` for quotas and spend and `serve-report --dir <dir> --port 4178` for a local preview at http://127.0.0.1:4178/index.html.

## Documentation map

| Start here | Purpose |
| --- | --- |
| [Active specification](docs/SPEC.md) | Single active business & workflow specification, model boundaries, and permanent Non-Goals |
| [Selection agent upgrade](docs/SELECTION-AGENT-UPGRADE.md) | 5-direction waiting reservoir (`待查蓄水池`), 5-step anti-skip gates, OpenAI task contracts, anti-omission report rules, and local disk hygiene |
| [Architecture decisions](docs/adr/0001-decouple-steady-state-freight-from-100-set-sourcing.md) | Concise records of hard-to-reverse architectural and business-boundary tradeoffs (`ADR-0001..0005`) |
| [Current state](docs/STATE.md) | Single current outcome, evidence, blockers, and next step |
| [Context router](docs/CONTEXT-ROUTER.md) | Causal history, code/test map, and private source routing |
| [Archived requirements & decisions](docs/archive/PRODUCT.md) | Frozen historical [PRODUCT.md](docs/archive/PRODUCT.md) and [DECISIONS.md](docs/archive/DECISIONS.md) ledgers (superseded by `docs/SPEC.md`) |
| [Active scoring profile (`r59`)](docs/design/reference-profile.r59.draft.json) | 21 item mappings, 100-point budget, ranking by supported total, and 3-tier USD CPC curves |
| [Business thresholds registry](src/business-thresholds.mjs) | Single audited frozen source of truth for all owner-confirmed business cutoffs |
| [Provider & OpenAI routing](docs/API-MIGRATION.md) | Scheme A `src/openai/` + subscription `Codex CLI` routing and `$200/month` guardrails |
| [Development workflow](docs/DEVELOPMENT.md) | Engineering conventions, anti-bloat ratchet, and review rules |
| [Domain glossary](GLOSSARY.md) | Shared meanings for discovery, candidates, evidence, and scores |
| [Historical archive](docs/archive/) | Archived `r50–r58` profile (`reference-profile.r58.archived.json`), early drafts, research, and migration notes |

Use this checkout as the single primary repository (`Scheme A`). Start new chats here and follow the [startup instructions in AGENTS.md](AGENTS.md). Public clones contain source, specifications, and synthetic examples; genuine cards, supplier quotations, credentials, and live SQLite ledgers stay strictly in git-ignored `.local/` storage.

Licensed under [Apache 2.0](LICENSE).

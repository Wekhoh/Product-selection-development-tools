# Lean backend

[Policy](SPEC.md) defines the commercial outcome. [Operations](RUNBOOK.md) describes one step at a time. The assistant interprets products, text, use, risks and visible pages. The program checks identity, unit, time, money, evidence and permissions. A fresh context verifies the decisive evidence before seeing the author's conclusion.

| Responsibility | Maintained code and boundary |
| --- | --- |
| Entry and authority | [CLI](../lean/cli.mjs) provides offline checks, isolated replay and read-only views. The same backend takes a trusted grant through [selectionStep](../lean/host.mjs) for authorized work. Action JSON cannot create that grant. No resident worker or scheduled loop. |
| Requests | [Reads](../lean/reads.mjs) validates each stage, groups independent providers and lazily opens one [connection](../lean/local-mcp.mjs) per provider per group. Each dispatch rechecks authority, stop conditions, the case and the [shared holds](../lean/locks.mjs). [Reservation](../src/store.mjs) and the [monthly budget](../src/openai/budget-ledger.mjs) use the original main-checkout ledger. [Receipts](../lean/receipts.mjs) binds exact results by identity, date and hash. |
| Discovery | [US sources](../lean/domestic-us.mjs) and [external sources](../lean/external.mjs) supply observations. [Pool](../lean/pool.mjs) uses one set of actionable opportunities for the opening decision, comparison and bounded refill. [Luna](../lean/luna.mjs) provides advisory labels for unresolved seller eligibility and viewing order for supplier offers. Selection, verification and supplier independence remain separate. |
| State | [Progress](../lean/progress.mjs) holds cases and answers in local SQLite. [Batch](../lean/batch.mjs) guards the batch and each case question. Only independent reads and unchanged case answers can outlive an unrelated revision. One browser operator holds a scoped page. Independent verification occupies one of the three investigation slots. |
| Comparables | [Comparison](../lean/comparison.mjs) binds the full ordinary-page roster, masks prices and resolves grouped judgments to exact child IDs. [Prices](../lean/prices.mjs) selects a stable sample before reading its histories. Observed ranges, historical context and qualifying sale prices remain separate. |
| Economics | [Browser checks](../lean/browser.mjs), [settlement](../lean/sourcing.mjs), [fee evidence](../lean/fees/evidence.mjs) and [costs](../lean/cost.mjs) feed [assessment](../lean/assessment.mjs). Only applicable same-set scenarios can qualify, score or fill a slot. |
| Scoring | [Research evidence](../lean/research-evidence.mjs) resolves current-batch references and selected purchase terms. The draft, dispatch guard and final assessment share the [21-item calculations](../lean/score.mjs) for launch selection. Only the operator judges the meaning of a claim, a supplier difference or a surviving rights issue. |
| Delivery | [Review](../lean/review.mjs) indexes original images and separates fact recording from comparison. [Delivery](../lean/delivery.mjs) projects approved versions, ranks and registers one report. [Workbench](../lean/workbench/server.mjs) refreshes the same batch at one loopback URL. [Timing](../lean/timing.mjs) separates measured operations, intervals of ownership, independent review, visibility and registration. |

## Persisted evidence and recovery

The [host](../lean/host.mjs) keeps both databases open until every grouped connection has drained. Failed required reads remain attached to their original ledger rows. Status, dispatch, report and explicit zero-delivery termination use the same [read classification](../lean/receipts.mjs). A terminal stop remains separate from registration and from a future grant. The [isolated host fixture](../lean/host.fixture.mjs) exercises the real entry with temporary SQLite files and a substitute connection. See [failed reads](RUNBOOK.md#failed-reads-and-a-stopped-batch).

The ledger holds requests, charges and original provider results. Private files are content-checked under the local evidence root. Replay and selection progress are separate. A new batch has its own authorization, clock, membership, scope and event history. Ordinary batches share one active candidate pool. Following an exceptional isolated run, one continuing pool is derived on the next ordinary opening. The original paused pool and exceptional batch remain intact. Later closures keep the required history without embedding another full pool. Deduplication reads the frozen registration list even when the original case still says preview.

Record the original position of every supplier result separately from its normalized model key. Retain model status, actual receipt, inspection and unexamined alternatives separately. A missing response requires reconciliation. Reordering the same inputs can reuse the answer and map it to the current positions.

A correction reuses compatible observations, invalidates dependent computations and revokes the old signature. Expiry or new material evidence can remove a preview. Brief status uses a signature and evidence stamp. A changed stamp triggers verification. The listener reuses unchanged images. Explicit report, preview acknowledgement, restoration and registration recheck originals. The frozen version remains readable without the shared ledger. Reading a report cannot acknowledge visibility or register it.

## Evidence for the historical failure groups

These IDs map to the original incident list retained in the private handoff. The offline fixtures pin behavior. Live results and pending authorizations stay with the operator.

| Original IDs | Retained protection, retired branch and remaining uncertainty |
| --- | --- |
| 01, 02, 05–10 | [Identity tests](../lean/domestic-us.test.mjs) and [fees](../lean/fees/evidence.test.mjs) cover plural words, top-three-only children, shuffled and missing results, units and separate fee sources. A person reads the actual page. Dynamic 1688 controls and valid live terms still need observation. |
| 11–17 | [US](../lean/domestic-us.test.mjs) and [external](../lean/external.test.mjs) tests distinguish absent anchors, shop IDs, real months, aliases, physical items and low-priced leads. No automatic rotation of source tags. Online access, dates and useful coverage remain unproven. |
| 18–23 | [Pool](../lean/pool.test.mjs) and [batch](../lean/batch.test.mjs) cover variants, waiting, investigation slots and bounded refill. No global commercial ranking. Future omissions remain unmeasured. |
| 03, 04, 24–27 | [Pricing](../lean/prices.test.mjs), [settlement](../lean/sourcing.test.mjs), [economics](../lean/cost.test.mjs) and [reads](../lean/reads.test.mjs) protect same-set pricing, packaging, delayed reads and corrections. The forced deep comparison and repeated model-review paths are retired. |
| 28–31 | [Score](../lean/score.test.mjs) and [research](../lean/research.test.mjs) keep partial points, verified purchase, child attribution, risk and mandatory checks separate. No old card is rescored. Product-specific public checks remain a live obligation. |
| 32–35 | [Interruption](../lean/reads.test.mjs), [registration](../lean/sourcing.test.mjs) and [workbench](../lean/workbench/server.test.mjs) exercise request identity, version changes and a single report. Real independent verification, cost, elapsed time and yield remain unverified. |

[Historical lookup](../lean/history.mjs) uses the original database and saved artifact digests. It never recalculates scores, issues new signatures or seeds the pool. Current calculations use the [applicable fee tables](../src/rates/index.mjs).

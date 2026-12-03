# Development workflow

Status: development process, updated 2026-11-28. The bounded native-research, offline-card, SQLite multi-channel operations, Curatorial Studio (`01 视觉策展室`) report (`src/report.mjs`, `src/report-studio-css.mjs`), Scheme A `src/openai/` + subscription `Codex CLI` layer, 3-layer 2027 FBA/economics consolidation (`src/rates/`, `src/fba-calculator.mjs`, `src/economics.mjs`), provider/Keepa adapters (`src/adapters/`), daily single-item/small-batch CLI entrypoints, and audited `src/business-thresholds.mjs` registry are implemented; STATE records current cards, verification evidence, and remaining live-activation gates. Full deployment and unattended operation remain separate. For another agent's review or a refactor, follow [CONTEXT-ROUTER](CONTEXT-ROUTER.md) without restarting settled design questions. Never invent or hardcode unconfirmed business threshold numbers without explicit owner confirmation (`src/business-thresholds.mjs` + `test/business-thresholds.test.mjs`).

## Canonical records

| Record | Purpose |
| --- | --- |
| [AGENTS.md](../AGENTS.md) | Ownership, independence, privacy and engineering constraints |
| [SPEC.md](SPEC.md) | Single active business specification, five-step workflow, model boundaries, and permanent Non-Goals |
| [SELECTION-AGENT-UPGRADE.md](SELECTION-AGENT-UPGRADE.md) | Waiting reservoir, five evidence gates, model tasks, card delivery and disk hygiene |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Five-layer unidirectional module map, single-SQLite real-time state machine, and Gate-4 5-defect audit boundary |
| [RUNBOOK.md](RUNBOOK.md) | Minute-0 `$0` preflight, CLI commands (`status`, `resume`, `record-card-step`, `prune-local`), and 5 browser anti-slider rules |
| [Architecture decision records](adr/0001-decouple-steady-state-freight-from-100-set-sourcing.md) (`ADR-0001..0005`) | Hard-to-reverse choices and their consequences, including [ADR-0005](adr/0005-waiting-reservoir-and-five-step-anti-skip-gates.md) on reservoir and presentation boundaries |
| [Archived PRODUCT.md](archive/PRODUCT.md) | Frozen historical product requirements baseline (superseded by `SPEC.md`) |
| [Archived DECISIONS.md](archive/DECISIONS.md) | Frozen dated decision chronology, Q1–Q32 history, and superseded proposals (superseded by `SPEC.md` + `adr/`) |
| [Domain glossary](../GLOSSARY.md) | Pure domain meanings (no implementation details or second task list) |
| [Active reference profile (`r59`)](design/reference-profile.r59.draft.json) | Sole active runtime profile: 21 item mappings, 100-point budget, unified 85-pt core ranking, 3-Tier Progressive Bids, crossing-`30%` slope extension, and 36-category/Bulky/Oversize 2027 FBA schedules (`r50–r58` frozen replay archived on Git tag `archive/r50-r58-frozen-replay-20261125` and [reference-profile.r58.archived.json](archive/design/reference-profile.r58.archived.json)) |
| [Business thresholds registry](../src/business-thresholds.mjs) | Single audited frozen registry of all owner-confirmed business cutoffs with `confirmed_at` dates and provenance |
| [API migration](API-MIGRATION.md) | Scheme A single-checkout `src/openai/` routing, `$200/mo` natural-month realized-spend guardrails, and `GPT-6.2 Astra` (default speed + `max`) rules |
| [Historical archive](archive/) | Archived early drafts ([FIRST-RELEASE](archive/design/FIRST-RELEASE.draft.md), [TRIAL-INPUT](archive/design/TRIAL-INPUT.md)), dated research (`archive/research/`), and reviews (`archive/reviews/`) |
| [STATE.md](STATE.md) | The single current task, evidence, blocker and recovery record (paired with GitHub Issues for active vertical slices) |
| [CONTEXT-ROUTER.md](CONTEXT-ROUTER.md) | Causal background and topic-triggered routes to planning, rules, code, tests and original evidence; not a second task board |

Create an interface contract, design brief, architecture decision or acceptance specification when its concrete subject exists. Link it from the owning record. Keep proposals visibly separate from adopted decisions. Do not create duplicate task boards or fill architectural documents with assumed answers.

## Collaboration and document progression

The owner supplies needs, experience, preferences and final usefulness judgments. The selection seat actively investigates facts, surfaces overlooked cases, proposes alternatives, explains tradeoffs in plain language, and owns implementation, coordination and complete verification. Use Matt Pocock's `grill-with-docs` combination of grilling and domain modeling when a consequential design clarification is needed. Ask one material unresolved question at a time, with a concrete example and a recommendation; routine technical choices and facts are not homework for the owner. New evidence may refine a decision, with its reason and prior status preserved.

Record conclusions, rationale, limitations, corrections and open decisions in their owning files. Keep original conversation evidence private. The document chain is: requirements and decisions -> one first-release specification -> executable work -> acceptance evidence. Each later stage must point back to the decision or requirement it implements. Preserve existing identifiers such as Q31 and V1-01; add an identifier only when it enables a concrete reference or verification need.

Switching from Grill Me to Grill with Docs continues the same decision history. Inherit the reviewed Q1-Q32 decisions, later corrections, withdrawn proposals and open questions; use the current public records for development and consult preserved private source evidence only for a concrete ambiguity. The skill change does not restart the interview or require the owner to approve settled answers again.

[SPEC.md](SPEC.md) is the single active business and workflow specification (superseding the archived early draft [FIRST-RELEASE.draft.md](archive/design/FIRST-RELEASE.draft.md)); keep `docs/SPEC.md`, [GLOSSARY.md](../GLOSSARY.md), and [docs/adr/](adr/0001-decouple-steady-state-freight-from-100-set-sourcing.md) current as decisions evolve instead of creating competing specs. Once consequential blockers for a concrete development slice are resolved, record user-visible behavior, code/AI responsibilities, inputs/outputs, error and missing-data behavior, scope, and observable acceptance before coding. A bounded source-feasibility experiment and an implementation-ready specification are different milestones; neither establishes readiness of the whole application.

STATE owns the current plan, task status, dependencies, blockers, validation evidence and exact next step. When implementation can be broken into complete end-to-end tasks, add the necessary detail and links there; introduce issue records only for concrete tasks, without a second independently maintained TODO/PLAN/status board. Domain modeling uses GLOSSARY and the existing decision record. A separate ADR is appropriate for a real consequential architectural tradeoff, not every term or routine choice.

Before resuming after context loss or a handoff, read STATE, inspect the current checkout, then read the requirement/decision/spec sections governing the next task. Preserve settled and withdrawn decisions; ask again only for a new conflict or a genuine remaining choice. At a milestone, update the records and actual acceptance evidence. This is a recovery procedure, not a claim that file presence guarantees automatic context loading.

During execution, use those same governing sections before each consequential stage, not only at handoff. At a milestone, record the adopted decision, what the run actually did, any deviation and its reason, and the evidence needed to close the gap in STATE or its linked private run record. Surface consequential counterevidence and overlooked alternatives proactively; distinguish a proposed improvement from an adopted rule. Do not silently replace a settled business rule or create a second checklist that drifts from the owning records. Routine conforming tool calls need no repetitive documentation entry.

Publish sanitized methods, design and development records to this repository through reviewable changes under the owner's publication instruction. Preserve a visible distinction between local edits, committed changes, remote publication and accepted implementation. Keep business evidence, raw conversations and secrets local under the existing boundary. A document can be published as a draft while its unresolved decisions remain explicit; publication is not production readiness.

## Reuse before architecture

Before adopting a workbench, research runtime or substantial framework, compare relevant maintained implementations against an actual user workflow. Inspect current source, version, license conditions, recent development and releases, extension interfaces, data dependencies and operational requirements. Record what was inspected and what remains untested. Stars and recent pushes are discovery signals; inspect actual commits and distinguish prereleases from stable releases.

Follow the owner-confirmed order: find an existing solution, verify its fit, adapt/reuse it, then fill necessary gaps. Look for actual usage evidence as well as maintenance; do not equate popularity with market validation or suitability here. Before proposing custom work, identify the specific gap in maintained alternatives and why owning that code is justified. Explain important choices in plain language: what they solve, what can be used directly, what changes, who maintains it and how acceptance will be demonstrated.

Compare direct use, supported extension, focused module reuse, and independent implementation informed by mature product designs. Product-reference value and source-reuse permission are separate findings: a project may be worth studying even when its source cannot be incorporated. Inspect publicly available workflows, interactions and architecture; preserve applicable restrictions on copying code and assets. Prefer a treatment that preserves useful upstream updates and minimizes the amount this project must maintain. A large fork is justified only when its concrete benefit exceeds its recurring adaptation burden.

Evaluate maintenance by actual relevant code and dependency changes, releases and current platform compatibility, not just stars, README edits or the most recent repository push. A recent AI wrapper may become unnecessary when the underlying runtime gains the same capability; check current native platform support before adopting another layer. Visual similarity does not prove equivalent data correctness, state recovery or cost accounting.

Research transferable engineering and product patterns across domains, including automation, API integration, recovery, interfaces and delivery. Prefer available source and official documentation. Use REA or another implementation-analysis tool only for a concrete unanswered question and an appropriate target; record observations separately from inferred or inaccessible backend behavior.

Inspect a candidate without installing or running it first. Prototype and runtime validation require an appropriate isolated environment and the task's existing authorization. Reuse neither transfers credentials nor grants another provider allowance.

## Delivery stages and evidence

1. **Define the useful first release.** Begin with the inherited decisions and current corrections, then describe the complete daily discovery/research/scoring/card-delivery cycle and the owner's review. Do not make a new owner prompt or manually selected category/candidate a prerequisite. Resolve only genuine remaining ambiguities with examples. Record acceptance conditions and unknowns before architecture selection.
2. **Compare reuse and interaction options.** Use source-backed options and a bounded synthetic walkthrough where it can resolve a real uncertainty. Mark prototypes and synthetic business values clearly. A prototype answers a question; it does not establish provider integration or business effectiveness.
3. **Select the minimum implementation.** Explain the selected reuse boundary, supported extension points, persistence, research execution, errors, missing data and recovery. Separate user interface, research runtime and deployment decisions. Record a durable architecture decision only for a consequential tradeoff that a future maintainer needs to understand.
4. **Build a complete vertical workflow.** Implement the smallest agreed path through the real caller, domain behavior, evidence storage and user-visible result. Add focused tests at meaningful interfaces for plausible failures. Preserve one writer per disjoint file set and land reviewed changes cleanly inside this single primary repository under Scheme A.
5. **Verify and release the agreed scope.** Check actual publishable files, relevant tests, clean-checkout offline operation, current interface behavior, authorized real-card output, and the desktop/mobile flows that the product claims to support. Track source adoption, runtime acceptance and later business outcomes separately in STATE.

Review each stage when new evidence changes a consequential assumption. Requirements become clearer through prototypes and real feedback; do not pretend all future details can be finalized in advance. Keep decisions current during development, with the reason for changes and the affected acceptance evidence.

Write acceptance before implementation, exercise meaningful behavior and error cases during implementation, and finish with integrated workflow acceptance. Do not defer all testing until the application is built. The authorized bounded source-to-score feasibility trial informs the design before major implementation; it is not a production release or an excuse to leave required dimensions unavailable. Use the existing [archived first-release acceptance](archive/design/FIRST-RELEASE.draft.md) and [archived pretrial review](archive/reviews/20261113-scoring-pretrial.md) to distinguish unresolved business decisions, source limitations, routine engineering work and later product choices. Reuse unchanged reviewed definitions and recheck changed dependencies rather than restart the entire interview or audit.

## Assign work to code and AI deliberately

Follow Product-P3: use ordinary code for settled deterministic transformations, arithmetic, validation and state handling; use AI for evidence interpretation, synthesis and adaptive research where it adds value. AI may call existing tools rather than reproduce their logic. Reuse a maintained implementation before writing a new script when it fits the agreed need.

For each implemented workflow step, make its inputs, outputs, source/unknown semantics and verification clear. Validate AI-produced requests and results at the application boundary; a valid schema does not prove factual correctness. Preserve existing authorization, request identity, recovery and spending requirements across both paths. Tests should verify agreed deterministic behavior and relevant failure cases; AI evaluation should examine evidence grounding and task quality. Do not convert unresolved scoring choices into defaults or create a large rule engine merely to avoid AI.

## Feasibility and calibration before expansion

Owner correction, 2026-11-12: clarify remaining business meanings and group-level scoring tradeoffs now, but stop decomposing every numerical edge case into another interview question or mandatory research step. The owner deferred new MCP testing until the later SellerSprite recharge. The accepted scoring draft is a trial baseline, not a reason to finish every algorithm branch before validating a bounded complete path. After that trial, use actual returned fields, coverage, effort, latency and card usefulness to simplify acquisition and scoring where justified. Routine technical adaptation belongs to selection; material changes to what a score rewards must be explained as a coherent before/after proposal. Preserve confirmed boundaries, source uncertainty and the distinction between missing evidence and poor performance. This correction enables neither new calls today nor arbitrary score changes.

For each proposed stage, identify the existing retrieval capability, required fields and their actual grain/window, code versus AI responsibilities, user-visible result, and what remains unknown when a source is unavailable. Tool metadata is a candidate capability, not proof of account access, response quality, speed or sustainable throughput. Prefer structured supported interfaces; use public search or a permitted browser for a concrete gap, not as an unbounded alternative collection system. Confirm the chosen execution entry actually exposes the required tools; a tool available in this design chat is not automatically available to another runner.

After the relevant definitions are settled, verify a bounded complete discovery-to-scored-card path with synthetic or reusable local evidence first. A later explicitly authorized real-data trial must measure stage time, actual request/usage totals, data coverage, saved cards and decision-relevant errors before promising daily output or selecting concurrency. Offline checks cannot validate current provider access or predict live throughput. Reuse shared observations within their applicable freshness windows; do not query the same market separately for every related form. Define research stop conditions and how incomplete work carries forward without forcing arbitrary scores. Widen the existing workflow only after its bottlenecks and value are understood; do not create a general service platform or a fleet of specialized agents for hypothetical future needs.

Keep fixed calculations and score mappings separate from provider field conversion and AI-supported judgments. Use the simplest representation that supports current accepted rules; extensions may add, revise or remove a metric without scattering its logic across tools and screens. This does not require a generic scoring language or plugin framework. On owner feedback, first identify whether the problem is evidence, grouping, inference, mapping or a changed preference. Propose the smallest justified correction, retain before/after versions and reasons, and replay varied prior cases plus later unseen cases. Do not tune every rejection into a new rule, silently self-adjust business weights, or count owner agreement as verified commercial success.

The owner's 2026-11-13 clarification reinforces that experience is useful but fallible. Keep an observed fact, the owner's explanation or preference, the implementer's inference, and a later measured outcome distinguishable. Discuss disagreement with concrete evidence and alternatives. Record a changed decision and its scope when adopted; neither a brainstorming suggestion nor general agreement with a data interpretation approves every pending rule in a neighboring proposal.

## Task-specific use of Matt skills

Use a skill when its question is present; do not run the entire catalog as a mandatory ceremony.

Treat the owner as a design partner. Their early descriptions may be sketches: proactively identify missing cases, counterexamples and better alternatives, and explain disagreements through concrete consequences in plain language. Do the factual and engineering investigation rather than asking the owner to choose unfamiliar algorithms. Ask one consequential unresolved question at a time after checking prior answers; preserve confirmed decisions, exceptions and withdrawals. The purpose of preparation is an understandable, testable workflow, not a larger document inventory or a promise that every future detail can be predicted.

The installed v1.3.2 package was checked directly. Its user-invoked main flow includes skills that are not all listed in the host's exposed catalog: `grill-with-docs`, an optional `prototype` detour, `to-spec`, `to-tickets`, `implement` or `implement-spec` with TDD, `code-review`/PR, and `retro`. `ask-matt` routes between these; `wayfinder` organizes unresolved decisions when an effort is too large and uncertain for a single planning session. Reading these workflows does not itself invoke publication, a new tracker, parallel execution or implementation.

| Stage | Required useful output in this project | Completion boundary |
| --- | --- | --- |
| `grill-with-docs` (`grilling` + `domain-modeling`) | Agreed needs, constraints, and decisions in `docs/SPEC.md` and focused ADRs under `docs/adr/`, with domain terms in `GLOSSARY.md` | The owner understands consequential choices; unresolved choices remain explicit |
| `research` / necessary `prototype` | Cited investigations and an inspectable demonstration addressing a specific question, with its verdict | Evidence or demonstrated behavior informs a decision; a demonstration is not a production release |
| `to-spec` | One coherent first-release specification: problem, solution, user stories, settled business and implementation decisions, code/AI responsibilities, inputs/outputs/errors, testing and acceptance, out-of-scope work and open blockers | It describes a complete useful workflow and how to verify it; unresolved business choices cannot be silently filled in |
| `to-tickets` | Reviewable end-to-end work items with acceptance criteria, ownership and real dependencies, linked from STATE | Each item delivers a verifiable path through the required layers; no competing task/recovery board |
| `implement` / `implement-spec` and `tdd` | Agreed behavior, focused red-green evidence at meaningful seams, integration and failure handling | Work follows settled requirements and disjoint per-worker file ownership under Scheme A; generic orchestration does not create extra permanent seats |
| `code-review` / `pr` | Fixed-scope standards/spec review, resolved findings and relevant acceptance evidence | Code adoption, offline operation, native integration, real-card usefulness and visual acceptance stay distinct |
| `retro` | Evidence-based improvements to checks, navigation or engineering conventions | Improvements address observed problems; they do not automatically install tooling or create more process |

Keep STATE as the single maintained task/recovery record. Use existing repository documents and issue conventions; do not mechanically reproduce a skill's sample tracker structure. Write a real spec once its scope is understandable, rather than creating a complete-looking document from unsettled assumptions. The initial bounded discovery-to-card slice (originating in archived [FIRST-RELEASE](archive/design/FIRST-RELEASE.draft.md) and now governed by [SPEC.md](SPEC.md)) is implemented and undergoing real-data trials; broader application interaction and deployment remain open. Historical clarification-only checkpoints do not block this adopted slice.

| Skill | Applicable work |
| --- | --- |
| Grilling | Explain and resolve consequential product choices, one manageable round at a time; reuse existing answers |
| Research | Investigate facts, implementations and tradeoffs against primary sources, then record cited findings |
| Prototype | Test a specific interaction or state-model question with a clearly marked throwaway artifact |
| Domain modeling | Clarify product terminology and relationships; maintain a glossary only when resolved terms warrant one |
| Codebase design | Choose understandable module interfaces and testable seams after checking useful existing implementations |
| Writing for agents | Keep maintained instructions and recovery pointers precise, scoped and free of duplicated authority |
| TDD | Protect important agreed behavior with meaningful regression or integration tests; do not add mirrored tests for harmless prose |
| Diagnosing bugs | Reproduce a concrete failure, test explanations and make the smallest adequate correction |
| Code review / PR | Review a frozen change against project standards and its actual specification, then explain the change and validation |
| Wizard | Guide genuinely human-only setup steps when the agent cannot perform them; not ordinary automated development |

Use the relevant frontend/design workflow for usability and visual acceptance, and current official documentation for changing platform capabilities. Skills guide the work; their templates do not turn proposals, prototypes or passing tests into owner decisions or business results.

## Adversarial review steering, 1-Round GPT Review, Zero-Edit Owner Approval Gate & UI preview conventions

- **1-Round GPT Review System (`GPT-6.2 Astra` via local subscription `Codex CLI`, `$0` API spend):**
  - **Runtime defaults:** Every fresh-context `codex exec` review runs `-m gpt-6.2-astra -c model_reasoning_effort="max" -c service_tier="default"` at **normal/default speed** (explicitly overriding any host `~/.codex/config.toml` `ultrafast` setting per `2026-11-26 21:12 +08:00` owner override unless re-enabled later, `$0` API spend), retaining **full project context**, `web_search="live"`, and **read-only full-repo inspection permission** (passing direct raw file/log/transcript paths without second-hand compression).
  - **Strict 1-Round Hard Cap (ALL GPT reviews):** Every GPT review — whether focused single-PR Standards + Spec dual-axis review (**mandatory** for non-exempt PRs touching **private-data handling or redaction**, **OpenAI spending / budget ledgers**, **request recovery**, or **core economics / scoring / gate logic**) or full-scope holistic audit (e.g., M6 closeout review after Step 1 & Step 2 complete) — is **strictly capped at 1 round max** (no follow-up GPT re-reviews or multi-round retries).
  - **Primary-source pack, empirical reproduction bar & zero-findings permission:** Checkpoint/closeout audits MUST pass the **full primary-source pack** (raw conversation transcripts when auditing cross-turn closures, `.local/state/OWNER-OPERATING-NOTES.md`, `.local/state/CANDIDATE-PROGRESS.md`, raw `openai-outputs/`, execution scripts, raw test logs, and rendered HTML/JSON artifacts — never second-hand summaries). Apply Poteto's `/interrogate` empirical reproduction bar: every reported finding must be verified directly against code or artifacts with a concrete reproduction input/command; drop unverified style opinions and hypothetical risks. **`0` genuine issues is explicitly a valid passing result**, and checkpoint audits focus on **new cards and recently changed code** rather than re-litigating settled archival design. Maintain **bidirectional independent thinking**: challenge both GPT findings and owner assumptions with primary evidence whenever real-world ROI or business facts disagree, filtering every finding through real-world seller materiality.
  - **Exemptions:** Pure docs/hygiene-only PRs and owner-approved slimming PRs are **exempt** from external GPT review (covered by offline `node --test` + verification wave), with the final 1-round full-scope GPT review running in M6 after Step 1 & Step 2 complete.
- **GPT-6.2 Astra Review Prompt Template (SSOT, copy-pasteable):**
  Use the standard **"目标 + 验收标准 + 两条边界"** structure for ALL GPT reviews (never include nitpick-inducing checklists or GPT pre-labeling):

  ```text
  【目标】
  请以“单人本地亚马逊美站 FBA 选品工具”的第一性原理，对本 PR（Issue #<id> / 分支 <branch> / commit <sha>）或当前里程碑成果做 Standards + Spec 独立审查（仅此 1 轮；里程碑复核聚焦本次新卡与近期改动代码，不重复翻案已归档定论）。
  请直接读取以下一手原始材料与 diff（保留完整项目背景与全仓只读核查权限，禁止依赖二手摘要）：
  - 当前阶段、原始需求与原始对话记录：<current stage / milestone, ORIGINAL_REQUEST.md or raw transcript path(s)>
  - 规格、阈值与本地运行习惯：docs/SPEC.md、AGENTS.md、src/business-thresholds.mjs、.local/state/OWNER-OPERATING-NOTES.md、.local/state/CANDIDATE-PROGRESS.md
  - 本次改动文件与执行脚本：<exact changed file paths, execution scripts, or full repo scope>
  - 真实产物、原始调用输出与验证日志：<raw openai-outputs/ dir, rendered result.json/index.html, raw `node --test` output or reproducible command>

  【验收标准】
  1. 真实缺陷拦截与实跑复现门槛（BLOCKER / `/interrogate`）：仅报告经代码/产物直接核实并可复现的真实业务缺陷（资金/毛利算错、误杀蓝海、漏拦 IP/侵权冲突、真实外部 API 载荷崩溃、未确认业务阈值硬编码、或 PII/密钥/原评论泄露）。未复现的风格偏好、假想担忧一律丢弃；若核查后确无真实缺陷，**“0 条真问题直接通过”是完全合格的结论**，严禁为凑意见强行挑刺。
  2. 单人本地工具与现实重要性过滤（必须跳过非本地单人工具假想威胁）：明确跳过进程内 JS 原型篡改（in-process prototype/Proxy tampering）、本地磁盘 symlink/hardlink 攻击、多租户 RBAC 鉴权、分布式锁、SSRF 过度防护、或重复平台 $200 硬上限的核弹级额度锁；双向独立思考，若发现既有假设与真实 ROI/市场事实冲突也直接摆证据指出，禁止建议堆砌防御性代码。
  3. 极简输出格式（严禁 GPT 预先替主人贴裁决标签）：每条发现仅输出 **`位置（文件:行号） + 最小复现输入/命令 + 1 句真实业务影响`**（location + repro input + 1-sentence real-world business impact），严禁预先输出任何裁决标签或长篇改造方案。

  【两条边界】
  1. 严禁修改主工作区任何文件或 SQLite 账本（`.local/state/selection.sqlite` 等仅只读）。
  2. 严禁执行任何亚马逊店铺/广告真实写操作；全程走本地订阅 `Codex CLI`（`service_tier="default"`、`max` 推理、`web_search="live"`），保持 `$0` 付费 API 消耗。
  ```

- **Highest engineering discipline — Zero-Edit Owner Two-Bucket Approval Gate (no maintainer/agent bypass):** After ANY `GPT-6.2` review returns, the primary agent MUST perform **strictly ZERO code edits (even for routine engineering findings — no maintainer or agent bypass)** until it presents a plain, concise Simplified Chinese two-bucket summary (`大白话`, avoiding programmer jargon) to `主人` and receives `主人`'s explicit approval on which items to edit:
  1. **`桶 A: 真问题·建议修`** — genuinely miscalculates money/margin, falsely kills blue oceans, misses IP/counterfeit conflicts, crashes on real provider payload shapes, or leaks PII/secrets -> explain in 1 plain Chinese sentence what breaks for the seller; edit ONLY after `主人` approves.
  2. **`桶 B: 过度防御·建议驳回`** — extreme hypothetical absent from a single-person local tool (in-process prototype tampering, symlink/hardlink attacks, multi-tenant RBAC, imaginary local attackers, nuclear local settlement locks duplicating platform `Auto-recharge OFF` + `$200` hard cap, heavy front-end attribution engines, or redundant tests) -> explain in plain Chinese why it does not apply to a single-person local workflow; add **zero** defensive lines unless `主人` explicitly directs otherwise.
  - Enforce a strict **1-round hard ceiling** on all GPT reviews across the project.
- **Global check first & sustained disciplined slimming:** Never halt delivery for a full-repo rewrite, and never impose arbitrary "delete X% lines" quotas. Instead, track verified over-defensive bloat (such as abolished lock/tamper/hardlink layers in `src/openai/` and monolithic command routing in `src/phase2-cli.mjs`) on the cleanup roadmap, verify all real callers and test dependencies before removing dead code, and keep core business behavior and `node --test` 100% green.
- **Curatorial Studio (`01 视觉策展室`) UI invariants & local preview:** Future HTML report or workbench updates must preserve the anti-AI-slop editorial aesthetic (`0` Impeccable warnings), unboxed typographic navigation (zero pill-box tag clutter), and high-contrast CJK ink legibility (`--ink-2: #1c1d22`, `--muted: #383a42`, `>= 11:1` contrast, body weight `>= 460`). Never hand the owner a bare local `.html` file path to click in chat (which opens raw HTML source in the editor); always serve and link a rendered `http://127.0.0.1:<port>/...` local preview URL with refresh instructions.

## Long-term maintainability, test pragmatism & periodic signal-vs-noise hygiene

Adopted 2026-11-26 as permanent stage & `retro` engineering discipline (executed continuously alongside each delivery stage rather than halting delivery for one-off rewrites):

1. **Design code and tests for long-term evolution (low coupling, zero bloat):**
   - Keep every new module and refactor cleanly decoupled with narrow interfaces so adding new discovery channels, updating 2028+ annual fee schedules, or swapping AI models stays low-friction.
   - Apply the **single-person local tool reality check (and Zero-Edit Owner Two-Bucket Approval Gate for GPT findings)** to **both source code and tests** — reject redundant, brittle, or hostile-in-process over-testing detached from single-person local tool reality. Test real ledgers, real interface contracts, and realistic boundaries so future refactors stay unblocked.
2. **Maintain repository docs, files, branches, and local hygiene by signal-vs-noise (no arbitrary size caps):**
   - Write useful Matt/Poteto living docs (`docs/SPEC.md`, `docs/adr/`, `GLOSSARY.md`, `docs/STATE.md`, issue plans, and TDD/acceptance evidence) as thoroughly as needed — never impose artificial KB or line limits on high-signal records.
   - Periodically prune duplicated copy-pasting, stale contradictions, and obsolete noise with one clear benchmark: **a brand-new AI with zero prior chat history reading only the repository's living docs and `.local/state/` can resume work seamlessly with zero ambiguity or misreading.**
3. **Mandatory per-stage `retro` hygiene checklist:**
   - **Single source of truth:** Write each active rule completely in one owning record (`docs/SPEC.md` for active business rules, `docs/DEVELOPMENT.md` for workflow discipline); link from other docs instead of duplicating prose (continuously reducing duplicated rules between `AGENTS.md` and `docs/SPEC.md`).
   - **Condensed rejection memory:** Never retain massive logs of overturned proposals; condense *"why it was rejected so future AIs do not repeat it"* into `docs/SPEC.md` §2 (`Non-Goals`) or `docs/adr/`.
   - **Archived legacy mega-docs & periodic STATE compaction:** Overlapping `docs/PRODUCT.md` and `docs/design/DECISIONS.md` are retired/archived into `docs/archive/` as read-only historical archaeology (zero new PR appends; `docs/SPEC.md` is the sole active business spec), while settled historical blocks in `docs/STATE.md` are periodically condensed into compact milestone anchors.
   - **Code / script / branch / local hygiene:** On every stage `retro`, audit and safely remove confirmed unused temporary scripts, obsolete early drafts, and already-merged GitHub/local branches. **Mandatory safety gate:** verify zero repo-wide references before deleting any tracked file or script, and **STRICTLY NEVER delete or modify `.local/secrets/`, SQLite ledgers, or core `.local/state/` files.**

## Universal Matt Pocock × Poteto (2026-11) Engineering Discipline

Distilled from verified 2026-11 primary sources (Matt Pocock `skills` / `cookout` / `course-video-manager` and Poteto `pstack` / *All Code Is Slop*) as permanent operational standards for this zero-dependency Node.js 24 ESM repository:

### 1. 4-Level Inverted Trust Pyramid, 2-Strike Escalation & Rule-to-Enforcer Map

Prevent defect classes structurally rather than accumulating prose reminders (the codebase itself is the agent's primary prompt):

1. **Level 1 — Architecture & Single Legal Entrypoint:** Design narrow, deep module seams so invalid states cannot be expressed and every live workflow has one canonical tested entrypoint.
2. **Level 2 — Deterministic Checks, Types & Monotonic Ratchets:** Enforce invariants with deterministic `node:test` guards whose failure messages tell the author exactly how to fix the violation. **Red-first guard falsification:** every new guard or ratchet MUST be proven red first against a real or synthetic failure case before merging (confirming it actually blocks regressions).
3. **Level 3 — Real-Artifact & Behavioral Verification:** Verify real CLI runs, temporary-copy SQLite migrations, rendered HTML/JSON outputs, and redacted real-model payloads instead of relying on brittle mocks.
4. **Level 4 — Prose Rules (Last Resort):** Write prose rules only when Levels 1–3 are infeasible; keep at most one sentence pointing to a partial check, and **delete prose warnings once structurally or deterministically enforced**.

- **2-Strike Defect-Class Escalation (`/correct`):** If the same defect class occurs twice, patching only the local instance is insufficient. Escalate in the same change or stage `retro` to tighten the architecture, guard test, or template so the entire class cannot recur.

| Active Rule / Invariant | Automated Enforcer | Scope & Ratchet Ceiling |
| --- | --- | --- |
| Owner-confirmed business cutoffs (`confirmed_at`, `provenance`, `unit`, runtime parity) & ban on AI-invented cutoffs | `test/business-thresholds.test.mjs` + `src/business-thresholds.mjs` | Deep-frozen registry; live parity with `r59` profile, 2027 FBA windows, `$200/mo` limit, and normal-speed `Codex CLI`; scans `src/` against purged unapproved cutoffs |
| Zero residual `r50–r58` dead branches/fallbacks in `src/` | `test/repo-hygiene-ratchet.test.mjs` (Rule 1) | `RESIDUAL_R50_R58_MAX = 0` (monotonic ceiling) |
| Zero broken relative `.md` links across living docs | `test/repo-hygiene-ratchet.test.mjs` (Rules 2 & 2b) | All `docs/**/*.md` plus root `README.md`, `AGENTS.md`, `GLOSSARY.md` |
| Frozen historical archive immutability | `test/repo-hygiene-ratchet.test.mjs` (Rule 3) | Exact 22-file SHA-256 + byte-length manifest for `docs/archive/` |
| Domain-organized tests (no fragmented chronicle suites) | `test/repo-hygiene-ratchet.test.mjs` (Rule 4) | `CHRONICLE_TEST_ALLOWLIST` empty (`0` allowlisted files) recursively across `test/` (forbids `issue-*`, `batch-*`, `stage*`, `r59-*`) |
| Single-source core utilities & email PII redaction regexes | `test/repo-hygiene-ratchet.test.mjs` (Rule 5) | `0` duplicate utility declarations outside `src/utils/` (plus `assertNonemptyString` in `src/contracts.mjs`) and `0` duplicate email regexes outside `src/contracts.mjs` |
| 1-round GPT review cap, Zero-Edit Owner Two-Bucket Approval Gate (`桶 A` / `桶 B`), and SSOT prompt governance | `test/repo-hygiene-ratchet.test.mjs` (Rule 6) | Single-source Rule-to-Enforcer table + `"目标 + 验收标准 + 两条边界"` template in `docs/DEVELOPMENT.md`; blocks retired multi-round or freeform nitpick prompts across governance docs |
| Single-card adjudication across single-product, daily-batch, interrupted/resumed selection-agent-loop and report export | `test/card-adjudication.test.mjs` (Rule 7 replacement) | Compare receipt-backed eligibility, total and core-85 scores, margin interval and target leaf. Dedicated script placement checks still restrict tracked scripts to standard directories. |
| Zero stale `src/`, `test/`, `scripts/` file references in active docs | `test/repo-hygiene-ratchet.test.mjs` (Rule 8) | Scans root `.md` + `docs/**/*.md` (excluding `docs/archive/**`) without false-positiving on historical/planned `docs/` names |
| Complete Simplified Chinese translation coverage for screening condition states | `test/repo-hygiene-ratchet.test.mjs` (Rule 9) | Verifies `src/report.mjs` `STATES` covers every screening condition `status` emitted by `src/scoring.mjs` |

### 2. Deterministic Code vs. LLM Semantic Boundary & No-Shadow-Script Rule

- **Ban ad-hoc shadow assembly/ingest scripts under `.local/trials/`:** `.local/trials/` stores raw inputs, receipts, logs, and rendered outputs ONLY. Never write ad-hoc shadow assembly, ingest, scoring, or OpenAI runner scripts in `.local/trials/` that bypass tested `src/` pipelines (volumetric weight, SP-API restrictions, elimination cutoffs, single-pass `scoreBatch`, and privacy redaction). Route all live runs through tested canonical `src/` entrypoints.
- **Never veto LLM semantic understanding with brittle post-hoc regexes:** Deterministic code owns arithmetic, fees, margin gates, schema/ID integrity, score immutability, no-auto-send constraints, and true secret/PII redaction. Never use rigid phrasing or wording regexes to hard-fail and discard valid paid LLM semantic outputs (especially under `max_retries = 0`); prefer light sanitization or per-item graceful degradation over trashing paid responses.
- **Pin redacted real-model contract fixtures:** Maintain 2–3 redacted real-model response fixtures (e.g., `gpt-6.1-terra` / `gpt-6-luna`) per structured LLM task in offline contract tests so parsers stay verified against actual model output shapes rather than synthetic happy-path mocks.

### 3. Structured Debugging & Anti-Omission Discipline

- **Matt `diagnosing-bugs` Red Reproducer First:** Before editing code to fix any bug, write and execute a minimal deterministic failing reproducer (`node --test` or exact CLI command) that reliably turns red; fix the root cause, verify green, and retain the regression test.
- **Poteto 2-Strike Attack-the-Premise:** If 2 consecutive fix attempts under the same hypothesis fail to resolve a defect, STOP stacking patches immediately and test the underlying premise directly against raw inputs, logs, and actual caller wiring.
- **4 Anti-Omission Rules:**
  1. **Codify settled rules immediately:** Record every owner-confirmed rule into [SPEC.md](SPEC.md), `src/business-thresholds.mjs`, or explicit code switches immediately — never leave active rules only in chat history.
  2. **End-to-end "plug-into-socket" verification:** Trace and verify changes all the way from the real CLI/store entrypoint through economics/scoring to the rendered HTML/JSON artifact; never stop at isolated helper checks while leaving callers unwired.
  3. **2–3 adversarial self-tests before handoff:** Before concluding any non-trivial task, actively probe 2–3 plausible edge/failure cases (empty/missing fields, threshold boundaries, stale state, privacy boundaries) against the real execution path.
  4. **Single-source derived state:** Derive counts, badges, totals, and summaries from one canonical source of truth instead of maintaining parallel manually synchronized fields or duplicate calculators.

### 4. Anti-Bloat Maintenance, Ratchet Integrity & Operational Hygiene

- **Behavioural gates at maintained module boundaries.** Four entry points must yield the same decision from the same raw observations. The former twelve per-file line limits are retired. Keep independent debt, archive, script-placement and documentation checks.
  - Orchestration calls the canonical fee, margin, price-band, ingest and scoring modules. Remove parallel calculations, field mapping and scenario-rebuilding glue as touched. Reuse the canonical calculator and assembler.
  - **Replace, don't layer.** Apply the Deep-Module Deletion Test. Remove superseded branches, forwarding wrappers and obsolete shallow tests in the same PR. Report what was removed and what was added, with deleted, added and net line counts.
  - After Slice 3 stabilizes, measure and pin shrink-only ceilings for `src/openai/workflow-tasks.mjs`, `src/openai/codex-runner.mjs`, `src/raw-ingest.mjs`, `src/phase2-cli.mjs` and `src/live-assembly.mjs`.
- **Anti-relaxation / anti-cheating rule (`cookout` ADR 0109 / ADR 0021):** Never tamper with audit conclusions or SQLite ledgers; and never raise a ratchet ceiling, weaken a guard or assertion, skip a failing test, or introduce third-party npm dependencies (preserving zero-dependency Node.js 24 ESM) without an explicit `Merge Danger` declaration and explicit owner approval.
- **Environment-upgrading `retro`:** Every stage `retro` MUST land `>= 1` concrete structural, guard, ratchet, or template upgrade eliminating an observed defect class — or explicitly sign off `"0 recurring defect classes"` with verification evidence. Do not reduce `retro` to a routine `STATE.md` entry.
- **Dated + commit-SHA anchors in [STATE.md](STATE.md):** Record milestones using dates plus commit SHAs / Git tags rather than brittle prose architecture snapshots or volatile manual test-count totals that rot across PRs.
- **Cost-of-error Plan-vs-Prototype split:** Use Matt's living [SPEC.md](SPEC.md) + `src/business-thresholds.mjs` + vertical slices for hard-to-reverse domains (money, fees, freight, margin, scoring, compliance, spending limits); use Poteto's throwaway prototype-first loop for low-cost reversible surfaces (Chinese HTML UI redesigns, unfamiliar external APIs) before freezing specs.
- **Pragmatic TDD & comment hygiene:** Apply strict Red->Green TDD on deterministic core seams (economics, scoring, state machines, queue/recovery); rely on redacted real-model fixtures and real rendered-artifact checks for LLM parsing, browser flows, and HTML output (rejecting brittle mock-heavy tests). Purge workaround/excuse comments by fixing root causes while retaining concise policy/year provenance comments (e.g., 2027 FBA rules and confirmed threshold sources).
- **Smart-Zone stage continuity:** Prefer continuing within the active session (`Continue`) while inside the context Smart Zone (~`<125k–150k` tokens) to keep firsthand evidence intact; treat `/handoff` as cross-tool/session portability only; always spawn a fresh clean context for independent reviews, closeout audits, and focused refactors.
- **2026-11 Superseded Anti-Patterns (Skip List):**
  - Heavy upfront multi-stage Markdown planning walls (`write-a-prd`, speculative architecture specs) and `/init` directory-tree dumps pasted into `AGENTS.md`.
  - Unattended autonomous agent factories or custom shell orchestrators (`noodle`, `/ralph-loop`, `sandcastle`, `software-factory`, Slack bots) — mismatched to a single-person seller operating under a `$200/month` cap with manual sample sign-off.
  - Multi-vendor paid adversarial review panels (`/arena` or parallel paid multi-model critique loops) and unverified style-only nitpick reviews — replaced by our 1-round `$0` local `Codex CLI` (`gpt-6.2-astra`) empirical review + Zero-Edit Owner Two-Bucket Approval Gate.
  - Heavy formal verification / UI fuzzing stacks (TLA+, Lean, Bombadil) and third-party npm lint/TypeScript toolchains (`dependency-cruiser`, ESLint) — replaced by zero-dependency Node.js 24 ESM `node:test` ratchets and `BigInt` seam tests.
  - Blanket dogmatic comment wiping (`comment-sicko` erasing legal/fee provenance) and brittle mock-everything unit tests.

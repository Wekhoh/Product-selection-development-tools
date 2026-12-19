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
| [API migration](API-MIGRATION.md) | Scheme A single-checkout `src/openai/` routing, `$200/mo` natural-month realized-spend guardrails, and `GPT-6.3 Astra` (default speed + `max`) rules |
| [Historical archive](archive/) | Archived early drafts ([FIRST-RELEASE](archive/design/FIRST-RELEASE.draft.md), [TRIAL-INPUT](archive/design/TRIAL-INPUT.md)), dated research (`archive/research/`), and reviews (`archive/reviews/`) |
| [STATE.md](STATE.md) | The single current task, evidence, blocker and recovery record (paired with GitHub Issues for active vertical slices) |
| [CONTEXT-ROUTER.md](CONTEXT-ROUTER.md) | Causal background and topic-triggered routes to planning, rules, code, tests and original evidence; not a second task board |

Create an interface contract, design brief, architecture decision or acceptance specification when its concrete subject exists. Link it from the owning record. Keep proposals visibly separate from adopted decisions. Do not create duplicate task boards or fill architectural documents with assumed answers.

## Collaboration and document progression

The owner supplies needs, priorities and judgments of usefulness. Investigate facts independently. Explain consequential choices with a concrete example and a recommendation. Use [Interviews and delivery](#interviews-and-delivery) for unresolved requirements.

When documentation is authorized, record conclusions, rationale, limitations, corrections and open decisions in their owning files. Keep original conversation evidence private. The document chain is: requirements and decisions -> one first-release specification -> executable work -> acceptance evidence. Each later stage must point back to the decision or requirement it implements. Preserve existing identifiers such as Q31 and V1-01; add an identifier only when it enables a concrete reference or verification need.

Keep the reviewed Q1–Q32 decisions, later corrections, withdrawals and open questions across tools. Use current public records for development and consult private evidence only to resolve a concrete ambiguity.

[SPEC.md](SPEC.md) is the single active business and workflow specification (superseding the archived early draft [FIRST-RELEASE.draft.md](archive/design/FIRST-RELEASE.draft.md)); keep `docs/SPEC.md`, [GLOSSARY.md](../GLOSSARY.md), and [docs/adr/](adr/0001-decouple-steady-state-freight-from-100-set-sourcing.md) current as decisions evolve instead of creating competing specs. Once consequential blockers for a concrete development slice are resolved, record user-visible behavior, code/AI responsibilities, inputs/outputs, error and missing-data behavior, scope, and observable acceptance before coding. A bounded source-feasibility experiment and an implementation-ready specification are different milestones; neither establishes readiness of the whole application.

STATE owns the current plan, task status, dependencies, blockers, validation evidence and exact next step. When implementation can be broken into complete end-to-end tasks, add the necessary detail and links there; introduce issue records only for concrete tasks, without a second independently maintained TODO/PLAN/status board. Domain modeling uses GLOSSARY and the existing decision record. A separate ADR is appropriate for a real consequential architectural tradeoff, not every term or routine choice.

When resuming after context loss or a handoff, follow [AGENTS.md](../AGENTS.md) to determine what to read. Inspect the current checkout and verify the next step against the relevant sections of the requirements, decisions, and specifications. Preserve settled and withdrawn decisions; ask again only for a new conflict or a genuine remaining choice. At a milestone, update authorized records with actual acceptance evidence. This is a recovery procedure, not a claim that file presence guarantees automatic context loading.

During execution, use those same governing sections before each consequential stage, not only at handoff. At a milestone, record in chat or the authorized handoff the adopted decision, what the run actually did, any deviation and its reason, and the evidence needed to close the gap. Surface consequential counterevidence and overlooked alternatives proactively; distinguish a proposed improvement from an adopted rule. Do not silently replace a settled business rule or create a second checklist that drifts from the owning records. Routine conforming tool calls need no repetitive documentation entry.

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

### Reproduce a generated test case

The offline property tests use Node's built-in test runner. The default seed is `0x5eed1234`. A failure reports the seed, the case index, the original input and a smaller failing input. To replay the generated cases in PowerShell, set the reported seed and run the four files together.

```powershell
$env:PROPERTY_SEED = '0x5eed1234'
node --test test/calendar-properties.test.mjs test/economics-properties.test.mjs test/workflow-properties.test.mjs test/property-runner.test.mjs
```

## Assign work to code and AI deliberately

Follow Product-P3: use ordinary code for settled deterministic transformations, arithmetic, validation and state handling; use AI for evidence interpretation, synthesis and adaptive research where it adds value. AI may call existing tools rather than reproduce their logic. Reuse a maintained implementation before writing a new script when it fits the agreed need.

For each implemented workflow step, make its inputs, outputs, source/unknown semantics and verification clear. Validate AI-produced requests and results at the application boundary; a valid schema does not prove factual correctness. Preserve existing authorization, request identity, recovery and spending requirements across both paths. Tests should verify agreed deterministic behavior and relevant failure cases; AI evaluation should examine evidence grounding and task quality. Do not convert unresolved scoring choices into defaults or create a large rule engine merely to avoid AI.

## Feasibility and calibration before expansion

Owner correction, 2026-11-12: clarify remaining business meanings and group-level scoring tradeoffs now, but stop decomposing every numerical edge case into another interview question or mandatory research step. The owner deferred new MCP testing until the later SellerSprite recharge. The accepted scoring draft is a trial baseline, not a reason to finish every algorithm branch before validating a bounded complete path. After that trial, use actual returned fields, coverage, effort, latency and card usefulness to simplify acquisition and scoring where justified. Routine technical adaptation belongs to selection; material changes to what a score rewards must be explained as a coherent before/after proposal. Preserve confirmed boundaries, source uncertainty and the distinction between missing evidence and poor performance. This correction enables neither new calls today nor arbitrary score changes.

For each proposed stage, identify the existing retrieval capability, required fields and their actual grain/window, code versus AI responsibilities, user-visible result, and what remains unknown when a source is unavailable. Tool metadata is a candidate capability, not proof of account access, response quality, speed or sustainable throughput. Prefer structured supported interfaces; use public search or a permitted browser for a concrete gap, not as an unbounded alternative collection system. Confirm the chosen execution entry actually exposes the required tools; a tool available in this design chat is not automatically available to another runner.

After the relevant definitions are settled, verify a bounded complete discovery-to-scored-card path with synthetic or reusable local evidence first. A later explicitly authorized real-data trial must measure stage time, actual request/usage totals, data coverage, saved cards and decision-relevant errors before promising daily output or selecting concurrency. Offline checks cannot validate current provider access or predict live throughput. Reuse shared observations within their applicable freshness windows; do not query the same market separately for every related form. Define research stop conditions and how incomplete work carries forward without forcing arbitrary scores. Widen the existing workflow only after its bottlenecks and value are understood; do not create a general service platform or a fleet of specialized agents for hypothetical future needs.

Keep fixed calculations and score mappings separate from provider field conversion and AI-supported judgments. Use the simplest representation that supports current accepted rules; extensions may add, revise or remove a metric without scattering its logic across tools and screens. This does not require a generic scoring language or plugin framework. On owner feedback, first identify whether the problem is evidence, grouping, inference, mapping or a changed preference. Propose the smallest justified correction, retain before/after versions and reasons, and replay varied prior cases plus later unseen cases. Do not tune every rejection into a new rule, silently self-adjust business weights, or count owner agreement as verified commercial success.

The owner's 2026-11-13 clarification reinforces that experience is useful but fallible. Keep an observed fact, the owner's explanation or preference, the implementer's inference, and a later measured outcome distinguishable. Discuss disagreement with concrete evidence and alternatives. Record a changed decision and its scope when adopted; neither a brainstorming suggestion nor general agreement with a data interpretation approves every pending rule in a neighboring proposal.

## Interviews and delivery

Start with the decision or outcome the owner needs. Check existing answers and investigate factual and engineering questions directly. Surface missing cases, counterexamples and alternatives through their practical consequences. Preserve confirmed decisions, exceptions and withdrawals. Ask **one consequential product question per round**, even if a skill suggests a batch. Stop when the material choices for this task are clear. Keep remaining uncertainty explicit.

Handle ordinary clarification directly. For a requested interview or stress test, use `grilling` where available. Add `domain-modeling` for terminology. The optional `grill-me` and `grill-with-docs` shortcuts depend on the active client. Check its catalog first. Use available methods when optional skills are absent, and ask before substituting a required route. Keep chat-only work in chat. A discussion or skill never authorizes file changes, delegation, publication, issue creation or implementation.

Use the applicable rows only. Follow the project's testing, independent review and approval rules below.

| Task | Expected outcome and checks |
| --- | --- |
| Clarify scope | Agree on needs, constraints and acceptance. When authorized, use `docs/SPEC.md`, focused decisions in `docs/adr/` and settled terms in `GLOSSARY.md`. Leave unsettled business decisions open. |
| Investigate or prototype | Cite primary evidence. Demonstrate a specific uncertainty when useful, identify temporary work and record the verdict. A prototype alone cannot establish production readiness. |
| Specify the release | Once scope is clear, describe the problem, solution, user stories, business and implementation decisions, code and model responsibilities, inputs, outputs, failures, tests, acceptance, exclusions and blockers. |
| Break down delivery | Link reviewable, end-to-end work items from STATE, with acceptance criteria, owners and actual dependencies. Keep STATE as the single recovery record. Use existing issue conventions. |
| Design and implement | Check maintained implementations. Choose clear interfaces and testable boundaries. Preserve Scheme A and disjoint file ownership. Verify agreed behavior, integration, failures and required red-green cases. |
| Diagnose or review | Reproduce when feasible. Check explanations against evidence. For reviews, freeze scope and check both requirements and standards. Explain findings, their resolution and remaining validation gaps. |
| Review a serious or recurring failure | Use the [retrospective guidance](#retrospectives). Verify the affected behavior and record outstanding approval, evidence or access. Routine prose changes need no mirrored tests. |

Keep instructions scoped and avoid duplicated authority. Guide the owner only through genuinely human-only setup steps. Check current platform capabilities against official documentation. Verify usability and visual acceptance with the applicable design workflow. Keep code adoption, offline operation, native integration, real-card usefulness and observed business results distinct.

The initial discovery-to-card slice from the archived [first release](archive/design/FIRST-RELEASE.draft.md), now governed by [SPEC.md](SPEC.md), is implemented and undergoing real-data trials. Earlier clarification checkpoints do not block it. Broader interaction and deployment remain open. Follow the [current status](STATE.md) for active pauses.

## `GPT-6.3 Astra` (`Codex CLI`) collaboration, 3-mode prompting standard, coding style `(a)–(d)` & Zero-Edit Owner Approval Gate

Codex leads integration, approved browser and connector work, verification and delivery. Follow [the browser preflight](RUNBOOK.md) for 1688. Gemini can help when authorized. Use a fresh, independent, read-only Codex CLI session for formal review.

- **Runtime defaults & subagent permission:** Every `codex exec` call runs `-m gpt-6.3-astra -c model_reasoning_effort="max" -c service_tier="default" -c web_search="live"` (normal/default speed per owner override, stripping `OPENAI_*` and `CODEX_API_KEY` for `$0` API spend). `max` sets reasoning effort. Delegate independent work when useful and permitted by both the active mode and the task instructions. Limit parallelism to available CPU and memory. Before exit, stop background processes you started and follow the cleanup rules in [AGENTS.md](../AGENTS.md).
- **Authority priority hierarchy (resolving doc/test conflicts):**
  1. **Immutable safety & business-math red lines:** [SPEC.md](SPEC.md) 4 hard kill lines, 2027 FBA/Kaiqi schedules (`src/rates/`), 21-item `r59` scoring, `src/business-thresholds.mjs` cutoffs, `$200/month` realized spend ceiling + `max_retries = 0` + PII/secret redaction, and zero unapproved store/ad writes or 1688 messages.
  2. **`主人`'s current explicit instruction:** Supersedes prior internal module boundaries, compatibility wrappers, and obsolete over-defensive mock tests when `主人` authorizes refactoring or slimming.
  3. **Prior engineering conventions & legacy test scaffolding.**
- **Project coding rules `(a)–(d)` & self-contained output:**
  - `(a)` Reuse canonical repository logic and preserve caller-relied behavior outside the authorized change scope;
  - `(b)` Skip redundant tests unless locking a real missed regression or public contract seam;
  - `(c)` **Readable code over `code-golfing`:** never shorten variable names, cram nested ternaries onto one line, or trade clarity for fewer lines — code reduction comes strictly from retiring duplicate subsystems, shallow wrappers, and non-existent single-person threat theater;
  - `(d)` Avoid unnecessary shallow wrapper/helper indirection;
  - Write **self-contained final outputs** (lead with conclusions and concrete impact, keep related details together, and strip internal reasoning or subagent shorthand).
- **Formal engineering review.** A review of a specific implementation against requirements and standards counts even if called a discussion. Routine self-checks and design exploration neither consume nor replace this review. Every formal GPT review is **strictly capped at 1 round max** (mandatory on non-exempt changes touching private-data/PII redaction, OpenAI spending/budget ledgers, request recovery, or core economics/scoring/gates; pure docs/hygiene-only PRs and owner-approved slimming PRs are exempt and covered by offline `node --test` + verification). **`0` genuine issues is a valid passing result.**
- **Three standard `GPT-6.3 Astra` prompt templates (SSOT):**

  1. **Execution Mode (`执行写码 / 拔病根重构` — `-m gpt-6.3-astra -c model_reasoning_effort="max" -c service_tier="default"`):**
     ```text
     【本次任务与主人授权】
     <直接说明要达成的业务/架构目标；若主人已授权清理旧兼容壳、重复入口或过度防御旧测试，在此第一行明确声明其优先级高于旧测试>

     【验收标尺（What we will check）】
     1. 按项目 `AGENTS.md` 指定的现行版本验收。同版真卡回放中，`src/business-thresholds.mjs`、2027 FBA/凯琦费率与 21 项评分结果须零漂移。冻结 `r57` 仅按 `docs/RUNBOOK.md` 复现历史。禁改 `.local/state/selection.sqlite` 真实账本，禁触碰亚马逊店铺/广告写接口。
     2. 编码准则 `(a)–(d)`：优先复用并收拢仓内唯一入口；保持代码清晰易读，严禁靠压缩单行表达式（code-golfing）或增加浅层包装层凑简洁；仅针对真实回归边界补齐先红后绿测试。

     【推进授权】
     在任务范围内自行做合理、可逆的工程决策并写明假设（互不干扰的独立切片在当前模式与任务允许时可按需委派，注意控制本机测试并发），一路推进直到调用方迁移与 `node --test` 验证全绿闭环；收尾前关停自启后台进程、清理临时文件，并输出一份脱去内部推理黑话、完全自包含的中文简报。
     ```

  2. **Review Mode (`独立审查 · 1 轮封顶` — fresh-context read-only `codex exec`):**
     ```text
     【审查背景与一手材料】
     本仓库是单人本地运行的美亚 FBA 选品工具。请结合 `docs/SPEC.md`、`src/business-thresholds.mjs` 与以下一手材料（`<diff / 改动文件 / 真实产物路径>`），对本次改动做唯一 1 轮 Standards + Spec 独立审查（授权范围内可按需委派独立核查）。

     【验收关注点】
     顺着可疑线索深挖到底并与竞争性解释交叉印证，只报告经代码或最小输入实跑证实、会真实影响选品结果的缺陷（算错费用/毛利、误杀达标好品、漏放禁售/侵权、真实接口载荷报错、未确认业务阈值硬编码、或泄露密钥/买家隐私）。单人本机不存在的多租户 RBAC、进程内原型篡改、磁盘 symlink/hardlink 或重复平台 $200 硬上限的假想防御一律忽略；若核查确无真缺陷，直接给出“0 条真问题通过”。

     【只读边界与自包含输出】
     1. 全程只读（严禁修改主工作区文件或 `.local/state/selection.sqlite` 账本，严禁任何店铺/广告写操作，走本地订阅 `$0` API 费，结束前清理临时探针文件）。
     2. 最终报告须完全自包含（隐去内部推理简称，不预先替主人贴准驳标签）：每条真问题写清 `文件:行号`、`最小复现输入/命令`、以及 `对选品或算账的实际影响与根因位置`。
     ```

  3. **Brainstorming & Architecture Mode (`头脑风暴 / 架构重审` — `-c model_reasoning_effort="max"`):**
     ```text
     【探索课题】
     <原汁原味附上主人的开放性设想与目标>

     【思考空间与区分边界】
     请跳出仓库过往的渐进修补惯性，从第一性原理重新审视方案（授权范围内可按需委派独立实测）：
     - 不可动真约束：单机本地 SQLite + 零第三方 npm 依赖、代码算死账与大模型做语义/视觉判断分工、以及 `docs/SPEC.md` 核心商业逻辑。
     - 可推翻历史包袱：现有模块切分、历史遗留编排层、过度防御壳、以及旧测试对内部实现细节的耦合均可重构或退役。

     【交付标准】
     对关键方向对比至少两种竞争性方案，用实测数据（真实耗时、行数构成、依赖调用链）说话，诚实区分“哪些可直接达成、哪些受外部物理墙限制及真实上限”，给出分步落地蓝图。最终报告须重点前置、完全自包含、直白易懂。
     ```

- <a name="formal-engineering-review"></a>**Highest engineering discipline — Zero-Edit Owner Two-Bucket Approval Gate (no maintainer/agent bypass):** At handoff, update the [current summary](STATE.md#current-assignment-and-status) with the result, evidence location and pending decision when documentation edits are authorized. After a formal `GPT-6.3 Astra` engineering review returns, the primary agent MUST perform **strictly ZERO code edits (even for routine engineering findings — no maintainer or agent bypass)** until it presents a plain, concise Simplified Chinese two-bucket summary (`大白话`, avoiding programmer jargon) to `主人` and receives `主人`'s explicit approval on which items to edit:
  1. **`桶 A: 真问题·建议修`** — genuinely miscalculates money/margin, falsely kills blue oceans, misses IP/counterfeit conflicts, crashes on real provider payload shapes, or leaks PII/secrets -> explain clearly what breaks for the seller; edit ONLY after `主人` approves.
  2. **`桶 B: 过度防御·建议驳回`** — extreme hypothetical absent from a single-person local tool (in-process prototype tampering, symlink/hardlink attacks, multi-tenant RBAC, imaginary local attackers, nuclear local settlement locks duplicating platform `Auto-recharge OFF` + `$200` hard cap, heavy front-end attribution engines, or redundant tests) -> explain in plain Chinese why it does not apply to a single-person local workflow; add **zero** defensive lines unless `主人` explicitly directs otherwise.
- **Architectural slimming without `code-golfing`:** Retire verified over-defensive bloat, duplicate calculators, and shallow pass-through layers cleanly when touched or authorized by `主人` (verifying callers and keeping core business behavior and `node --test` 100% green), never compressing readable code into unreadable one-liners.
- **Curatorial Studio (`01 视觉策展室`) UI invariants & local preview:** Future HTML report or workbench updates must preserve the anti-AI-slop editorial aesthetic (`0` Impeccable warnings), unboxed typographic navigation (zero pill-box tag clutter), and high-contrast CJK ink legibility (`--ink-2: #1c1d22`, `--muted: #383a42`, `>= 11:1` contrast, body weight `>= 460`). Never hand the owner a bare local `.html` file path to click in chat; always serve and link a rendered `http://127.0.0.1:<port>/...` local preview URL.

## Long-term maintainability, test pragmatism & periodic signal-vs-noise hygiene

Apply the following practices during delivery when relevant.

1. **Design code and tests for long-term evolution (low coupling, zero bloat):**
   - Keep every new module and refactor cleanly decoupled with narrow interfaces so adding new discovery channels, updating 2028+ annual fee schedules, or swapping AI models stays low-friction.
   - Apply the single-person local use case to both code and tests. Check realistic ledger behavior, interface contracts and relevant failures. Use the [owner approval gate](#formal-engineering-review) for formal GPT reviews.
2. **Maintain repository docs, files, branches, and local hygiene by signal-vs-noise (no arbitrary size caps):**
   - Maintain project records (`docs/SPEC.md`, `docs/adr/`, `GLOSSARY.md`, `docs/STATE.md`, issue plans, and TDD/acceptance evidence) as thoroughly as needed — never impose artificial KB or line limits on high-signal records.
   - Periodically prune duplicated copy-pasting, stale contradictions, and obsolete noise with one clear benchmark: **a brand-new AI with zero prior chat history reading only the repository's living docs and `.local/state/` can resume work seamlessly with zero ambiguity or misreading.**
3. **Keep decisions recoverable.** Keep active business rules in [SPEC](SPEC.md), engineering practices here and progress in [STATE](STATE.md). Preserve why a consequential option was rejected in the relevant Non-Goals section or ADR. The archived PRODUCT and DECISIONS documents remain historical. Condense settled history into dated milestones when authorized.
4. **Cleanup.** Plan for [temporary files and experiment closeout](RUNBOOK.md#temporary-files-and-experiment-closeout) before a large replay. Follow [the project cleanup boundary](../AGENTS.md). Check repository references before any approved retirement. A review or retrospective alone never authorizes deletion of drafts, scripts, tracked files or local or remote branches. Protect `.local/secrets/`, SQLite ledgers and core `.local/state/` files during cleanup.

## Engineering practice

The following guidance adapts Matt Pocock's and Poteto's methods to this project.

### Retrospectives

Use this procedure for a requested or required retrospective, a recurring failure or a high-impact incident. Use `retro-correct` when available and applicable. Investigate the cause even when a workaround hides the symptom. Routine delivery needs the applicable checks and a status update within scope.

Trace a repeated symptom to its cause before grouping incidents. If attempts based on the same explanation fail, test that explanation against raw inputs and caller behavior before patching again. A single costly failure can merit the same depth of investigation.

Choose a remedy that covers the confirmed cause at a proportionate cost. Consolidate conflicting implementations when they share a rule. Enforce a stable invariant where data crosses a boundary. Use a real workflow or redacted artifact for integration failures. Clarify an ambiguous instruction at the point of decision. A verified local fix may suffice.

Show that new guards and regression tests catch the original failure before relying on a pass. Respect existing review and approval requirements. Record what was verified, what remains open and why. When no additional change is justified, state the evidence and stop.

### 1. Rule-to-Enforcer Map

| Active Rule / Invariant | Automated Enforcer | Scope & Ratchet Ceiling |
| --- | --- | --- |
| Owner-confirmed business cutoffs (`confirmed_at`, `provenance`, `unit`, runtime parity) & ban on AI-invented cutoffs | `test/business-thresholds.test.mjs` + `src/business-thresholds.mjs` | Deep-frozen registry; live parity with `r59` profile, 2027 FBA windows, `$200/mo` limit, and normal-speed `Codex CLI`; scans `src/` against purged unapproved cutoffs |
| Zero residual `r50–r58` dead branches/fallbacks in `src/` | `test/repo-hygiene-ratchet.test.mjs` (Rule 1) | `RESIDUAL_R50_R58_MAX = 0` (monotonic ceiling) |
| Zero broken relative `.md` links across living docs | `test/repo-hygiene-ratchet.test.mjs` (Rules 2 & 2b) | All `docs/**/*.md` plus root `README.md`, `AGENTS.md`, `GLOSSARY.md` |
| Frozen historical archive immutability | `test/repo-hygiene-ratchet.test.mjs` (Rule 3) | Exact 22-file SHA-256 + byte-length manifest for `docs/archive/` |
| Domain-organized tests (no fragmented chronicle suites) | `test/repo-hygiene-ratchet.test.mjs` (Rule 4) | `CHRONICLE_TEST_ALLOWLIST` empty (`0` allowlisted files) recursively across `test/` (forbids `issue-*`, `batch-*`, `stage*`, `r59-*`) |
| Single-source core utilities & email PII redaction regexes | `test/repo-hygiene-ratchet.test.mjs` (Rule 5) | `0` duplicate utility declarations outside `src/utils/` (plus `assertNonemptyString` in `src/contracts.mjs`) and `0` duplicate email regexes outside `src/contracts.mjs` |
| Review round limit, owner decision after review, prompting modes and code readability | Owner and reviewer at the approval gate | Follow the [formal engineering review](#formal-engineering-review) and the project prompts above. |
| Single-card adjudication across single-product, daily-batch, interrupted/resumed selection-agent-loop and report export | `test/card-adjudication.test.mjs` (Rule 7 replacement) | Compare receipt-backed eligibility, total and core-85 scores, margin interval and target leaf. Dedicated script placement checks still restrict tracked scripts to standard directories. |
| Zero stale `src/`, `test/`, `scripts/` file references in active docs | `test/repo-hygiene-ratchet.test.mjs` (Rule 8) | Scans root `.md` + `docs/**/*.md` (excluding `docs/archive/**`) without false-positiving on historical/planned `docs/` names |
| Complete Simplified Chinese translation coverage for screening condition states | `test/repo-hygiene-ratchet.test.mjs` (Rule 9) | Verifies `src/report.mjs` `STATES` covers every screening condition `status` emitted by `src/scoring.mjs` |
| Strict 5-layer DAG (`L5 -> L4 -> L3 -> L2 -> L1`) & zero Layer-1 I/O | `test/repo-hygiene-ratchet.test.mjs` (Rule 10) | Lexical multi-line & dynamic-import scanner enforcing `src/` layer boundaries and pure deterministic Layer-1 math/rate modules |
| Zero retired semantic wordlists or brittle phrasing-veto regexes in `src/` | `test/repo-hygiene-ratchet.test.mjs` (Rule 11) | Blocks reintroduction of retired keyword/stemmer/regex semantic classifiers delegated to structured `v2` LLM contracts |

### 2. Deterministic Code vs. LLM Semantic Boundary & No-Shadow-Script Rule

- **Ban ad-hoc shadow assembly/ingest scripts under `.local/trials/`:** `.local/trials/` stores raw inputs, receipts, logs, and rendered outputs ONLY. Never write ad-hoc shadow assembly, ingest, scoring, or OpenAI runner scripts in `.local/trials/` that bypass tested `src/` pipelines (volumetric weight, SP-API restrictions, elimination cutoffs, single-pass `scoreBatch`, and privacy redaction). Route all live runs through tested canonical `src/` entrypoints.
- **Never veto LLM semantic understanding with brittle post-hoc regexes:** Deterministic code owns arithmetic, fees, margin gates, schema/ID integrity, score immutability, no-auto-send constraints, and true secret/PII redaction. Never use rigid phrasing or wording regexes to hard-fail and discard valid paid LLM semantic outputs (especially under `max_retries = 0`); prefer light sanitization or per-item graceful degradation over trashing paid responses.
- **Pin redacted real-model contract fixtures:** Maintain 2–3 redacted real-model response fixtures (e.g., `gpt-6.1-terra` / `gpt-6-luna`) per structured LLM task in offline contract tests so parsers stay verified against actual model output shapes rather than synthetic happy-path mocks.

### 3. Structured Debugging & Anti-Omission Discipline

- **Diagnosis.** Start with the observed failure. When several checks fail the same way, look for a shared cause first. Use a focused failing example when feasible unless a trace, artifact or visible defect already isolates the cause. Keep uncertainty explicit and preserve the core TDD requirements below.
- **Decision changes.** Check the affected rule, its callers and any derived outputs. Update the owning record when authorized. For new thresholds, obtain the owner's decision and record its provenance in `src/business-thresholds.mjs`.
- **Verification.** Follow the changed path to its observable result, such as a CLI calculation, persisted state or a rendered card. Choose checks by impact and uncertainty, covering realistic failures and nearby behavior to preserve. Prefer the project's offline `node --test` setup. Extra isolation should preserve the behavior under test (`--permission` can block `fsync` on receipt writes). Respect limits on paid requests, private data and store access. Report any unverified live step.
- **Derived state.** Derive counts, badges, totals and summaries from the same source. Reuse the canonical calculator.

### 4. Anti-Bloat Maintenance, Ratchet Integrity & Operational Hygiene

- **Behavioural gates at maintained module boundaries.** Four entry points must yield the same decision from the same raw observations. The former twelve per-file line limits are retired. Keep independent debt, archive, script-placement and documentation checks.
  - Orchestration calls the canonical fee, margin, price-band, ingest and scoring modules. Remove parallel calculations, field mapping and scenario-rebuilding glue as touched. Reuse the canonical calculator and assembler.
  - **Replace, don't layer.** Apply the Deep-Module Deletion Test. Remove superseded branches, forwarding wrappers and obsolete shallow tests in the same PR. Report what was removed and what was added, with deleted, added and net line counts.
- **Anti-relaxation / anti-cheating rule (`cookout` ADR 0109 / ADR 0021):** Never tamper with audit conclusions or SQLite ledgers; and never raise a ratchet ceiling, weaken a guard or assertion, skip a failing test, or introduce third-party npm dependencies (preserving zero-dependency Node.js 24 ESM) without an explicit `Merge Danger` declaration and explicit owner approval.
- **Dated + commit-SHA anchors in [STATE.md](STATE.md):** Record milestones using dates plus commit SHAs / Git tags rather than brittle prose architecture snapshots or volatile manual test-count totals that rot across PRs.
- **Cost-of-error Plan-vs-Prototype split:** Use Matt's living [SPEC.md](SPEC.md) + `src/business-thresholds.mjs` + vertical slices for hard-to-reverse domains (money, fees, freight, margin, scoring, compliance, spending limits); use Poteto's throwaway prototype-first loop for low-cost reversible surfaces (Chinese HTML UI redesigns, unfamiliar external APIs) before freezing specs.
- **Pragmatic TDD & comment hygiene:** Apply strict Red->Green TDD on deterministic core seams (economics, scoring, state machines, queue/recovery); rely on redacted real-model fixtures and real rendered-artifact checks for LLM parsing, browser flows, and HTML output (rejecting brittle mock-heavy tests). Purge workaround/excuse comments by fixing root causes while retaining concise policy/year provenance comments (e.g., 2027 FBA rules and confirmed threshold sources).
- **Smart-Zone stage continuity:** Prefer continuing within the active session (`Continue`) while inside the context Smart Zone (~`<125k–150k` tokens) to keep firsthand evidence intact. Use `/handoff` only when moving between tools or sessions. Keep focused refactors in the current session by default. Always start a fresh context for independent reviews and closeout audits.
- **2026-11 Superseded Anti-Patterns (Skip List):**
  - Heavy upfront multi-stage Markdown planning walls (`write-a-prd`, speculative architecture specs) and `/init` directory-tree dumps pasted into `AGENTS.md`.
  - Unattended autonomous agent factories or custom shell orchestrators (`noodle`, `/ralph-loop`, `sandcastle`, `software-factory`, Slack bots) — mismatched to a single-person seller operating under a `$200/month` cap with manual sample sign-off.
  - Multi-vendor paid adversarial review panels (`/arena` or parallel paid multi-model critique loops) and unverified style-only nitpick reviews — replaced by our 1-round `$0` local `Codex CLI` (`gpt-6.3-astra`) empirical review + Zero-Edit Owner Two-Bucket Approval Gate.
  - Heavy formal verification / UI fuzzing stacks (TLA+, Lean, Bombadil) and third-party npm lint/TypeScript toolchains (`dependency-cruiser`, ESLint) — replaced by zero-dependency Node.js 24 ESM `node:test` ratchets and `BigInt` seam tests.
  - Blanket dogmatic comment wiping (`comment-sicko` erasing legal/fee provenance) and brittle mock-everything unit tests.

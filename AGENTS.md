# Project working agreement

## 1. Startup, continuity & owner communication

- **每次开工必读。** 开始新的项目任务，或在对话压缩后接着做时，先读两处。同一任务中连续追问，已经读过且没有变化的内容可以沿用。

  1. **本文件 `AGENTS.md` 的项目规则。** 确认主人这次授权做什么，哪些动作需要等主人决定。
  2. **[docs/STATE.md 的当前任务摘要](docs/STATE.md#current-assignment-and-status)。** 读文件开头和这一节，到下一个二级标题为止，确认最新决定、未决事项和下一步。只在接手对应问题时展开历史记录。若新纠正与旧资料冲突，回到原始依据核对适用条件。

  **Read by task.** Combine relevant sections. Consult local notes only as needed. If a note is missing in a linked worktree, check the same path in this repository’s main worktree (`git worktree list`). Read it in place. Missing notes grant no approval.

  | 这次要做什么 | 读什么 |
  |---|---|
  | **Requirements interviews and domain terminology** | [Project interview and delivery guidance](docs/DEVELOPMENT.md#interviews-and-delivery) |
  | **选产品、算利润、改评分或淘汰规则** | 先读 [docs/SPEC.md](docs/SPEC.md) 第 1 节的业务目标和红线，再读本次涉及的成本、采购、评分或取证条款。提出新选品方向或功能前，查第 2 节「已否决事项」。 |
  | **开始或恢复一批选品、改选品流程、改报告交付要求** | 读 [docs/SELECTION-AGENT-UPGRADE.md](docs/SELECTION-AGENT-UPGRADE.md) 中对应的步骤。跑批时看哪些产品算交付、哪些要待核、何时暂停。恢复批次按执行规范的 [`Running and resuming a selection batch`](docs/SELECTION-AGENT-UPGRADE.md#running-and-resuming-a-selection-batch) 小节操作。跨日沿用旧卡，或压缩后复核这段续跑代码时，先核对[美亚售价和 1688 报价是否在本批实查时段内](docs/SELECTION-AGENT-UPGRADE.md#batch-observation-window)、[原审核是否对应当前规格版本](docs/SELECTION-AGENT-UPGRADE.md#review-spec-version)（连读下一行，核对重放只计一次）和[报告核验后才记展示](docs/adr/0005-waiting-reservoir-and-five-step-anti-skip-gates.md#verified-delivery-record)。这四行有疑点时，再展开对应小节。改报告看第 5 节的交付要求。 |
  | **查现在还有多少候选、哪款正在做、用了多少预算** | Use the [read-only status check](docs/RUNBOOK.md#1-minute-0-0-preflight-checklist) for the requested batch and ledger. |
  | **查以前某款为什么入选、待核或淘汰** | 按产品或批次查本机的 `.local/state/CANDIDATE-PROGRESS.md`。需要复核当时的判断时，沿笔记找到原始报价、截图或报告。 |
  | **Historical MCP receipts** | Use the ledger payload or [`new CanonicalEvidenceReader(batchDir).read(file)`](src/canonical-evidence-reader.mjs) with the original batch directory. Verify the recorded hash. Distinguish missing, invalid and valid empty responses. |
  | **操作 1688、核对付费回执、清理文件或进行正式评审** | 动作前查本机 `.local/state/OWNER-OPERATING-NOTES.md` 的对应条目。浏览器和命令操作查 [docs/RUNBOOK.md](docs/RUNBOOK.md)。评审按下方协作约定执行。 |
  | **做普通代码修改、跨模块改动或追查旧决定** | 普通修改从目标代码和相关测试入手。涉及模块分工时读 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，需要查清旧决定的来由时读 [docs/CONTEXT-ROUTER.md](docs/CONTEXT-ROUTER.md)。 |
  | **排查遗漏或接手未完的审查** | 从 [当前任务摘要](docs/STATE.md#current-assignment-and-status) 找到对应依据，分清主人已确认的要求、尚未采纳的建议、已实施的变化和已验证的结果。 |

- Maintain [STATE](docs/STATE.md#current-assignment-and-status) as the single recovery record. At milestones and material corrections, update the current summary within the authorized scope. Keep sensitive sources local. For chat-only work, keep the handoff in chat.
- Report to `主人` in clear, self-contained plain Simplified Chinese (`说人话`, conclusion and real seller/margin impact first, free of internal reasoning or subagent shorthand). Serve HTML reports via rendered `http://127.0.0.1:<port>/...` URLs (`serve-report`), never bare local `.html` paths. Prefer the active agent’s native browser for previews. Isolate test writes from personal data and reset any state that affects the next check.

## 2. Authority hierarchy, coding standards & persistence

- **Priority order when instructions interact:**
  1. **Immutable safety & business-math red lines:** [docs/SPEC.md](docs/SPEC.md) 4 hard kill lines, 2027 FBA/Kaiqi schedules (`src/rates/`), 21-item `r59` `BigInt` scoring ([docs/design/reference-profile.r59.draft.json](docs/design/reference-profile.r59.draft.json)), owner-confirmed cutoffs in `src/business-thresholds.mjs` (`test/business-thresholds.test.mjs` — zero AI-invented numbers), `$200/month` natural-month realized-spend ceiling (`Auto-recharge OFF`, `max_retries = 0` on billable `POST`, paid `Astra` blocked, PII/secret redaction), and zero unapproved store/ad writes or 1688 messages.
  2. **`主人`'s current explicit instruction:** When `主人` authorizes refactoring, architectural consolidation, or slimming, superseded internal wrappers and obsolete over-defensive mock tests may be retired in lockstep.
  3. **Prior engineering conventions & legacy internal scaffolding.**
- **Implementation.** Reuse canonical `src/` entry points. Keep business logic out of scratch scripts. Choose reversible methods independently and explain consequential assumptions. Follow [DEVELOPMENT.md](docs/DEVELOPMENT.md) for coding, verification and retrospective work. Complete affected caller migrations within scope and preserve readability.

## 3. Gemini and Codex collaboration

- Codex leads project integration, engineering and delivery. Gemini is an optional collaborator when authorized. Follow [project collaboration](docs/DEVELOPMENT.md#project-collaboration) for the independent subscription review and pass the owner's latest decisions, conditions and acceptance criteria.
- Follow [formal engineering review](docs/DEVELOPMENT.md#formal-engineering-review) for non-exempt changes to spending, privacy, request recovery, core economics, scoring or gates. One fresh round maximum. After a formal GPT review, pause all code edits, present both groups to 主人 and resume only explicitly approved fixes.

## 4. Browser, SP-API, privacy & local disk safety

- **Emergency stops & strict store-write ban:** Reuse local signed-in Chrome under the 5 anti-slider rules (`src/sourcing-browser.mjs`, [docs/RUNBOOK.md](docs/RUNBOOK.md)). Pause immediately on `CAPTCHA_PAUSED`, unavailable finalist read-only SP-API (`sp_api_read_only`), or real market/supplier collisions with active rules. **Never open Amazon Seller Central or advertising consoles/login pages in any browser**, and never execute store/ad writes or 1688 supplier messages without per-item `主人` approval.
- **Local isolation.** Keep Node.js 24 ESM runtime dependency-free (`enabled: false` by default for paid OpenAI HTTP in offline/CI runs; PowerShell 7 + UTF-8 Python for auxiliary scripts). Keep secrets, raw payloads, candidate data, and live SQLite ledgers strictly inside git-ignored `.local/`.
- **Temporary files.** Follow [experiment storage and cleanup](docs/RUNBOOK.md#temporary-files-and-experiment-closeout) before copying databases or code, after each experiment and at the end of each development round. Preserve protected files. Without further approval, remove only disposable files you created in the current step that have no remaining use. For other local cleanup, including historical, superseded, or uncertain files, run `node src/phase2-cli.mjs prune-local --dry-run`, show `主人` the two-column manifest, and delete only individually approved files.

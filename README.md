# US product selection

Independent product reviewers use the [case-only entry](docs/INDEPENDENT-REVIEW.md) in a fresh context. The remaining instructions are for operators.

Research one representative retail set for each promising direction for an independent US seller. Each card explains the buyer's need, entry case, comparable prices, per-set contribution and pre-ad margin, the strongest counterevidence and what to check with a sample. The owner decides which directions to pursue.

Five discovery routes share one investigation and [business policy](docs/SPEC.md). An independent reader checks the evidence behind each proposed card. One report evolves as approved versions appear, change or are withdrawn. The batch is registered once. [Costs and owner feedback](docs/RUNBOOK.md#outcomes-and-owner-feedback) use that frozen version. The 120-minute observation and the authorized stop time are reported separately.

## Offline verification

Run from this directory with Node.js 24. The backend uses ESM and built-in SQLite. No dependency installation, accounts, browser, Git checkout or business database are needed for these checks.

```sh
node lean/cli.mjs check
node --test --test-concurrency=4
```

The startup check opens an empty in-memory database. The tests use synthetic fixtures, including a nonempty frozen batch read through the CLI and the loopback workbench. Replays count as zero formal deliveries. [CI](.github/workflows/offline.yml) uses the same commands. Passing them establishes offline behavior only.

See the [operator guide](docs/RUNBOOK.md) for input, recovery and delivery, and the [module map](docs/ARCHITECTURE.md) for implementation and verification. The offline distribution omits private instructions, current authorizations, ledgers, raw evidence, historical reports and credentials. Consult the current owner decisions and local handoff before any operational work. No live run is authorized by this distribution.

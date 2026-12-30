# Agent Handover and Working Instructions

Use this file as repository-specific guidance for coding agents and future work sessions.

## Before changing code

1. Read [current.md](current.md) for the current status and next action.
2. Read the relevant sections of [README.md](README.md), especially its roadmap, architecture, and validation notes.
3. Run `git status --short --branch`. Do not overwrite, revert, or absorb unrelated user changes.
4. Inspect the implementation and tests that own the behavior before editing. Treat source and tests as authoritative if older prose disagrees.

## Project conventions

- Keep changes narrow and follow the existing TypeScript patterns and formatting.
- Preserve deterministic CCR behavior and exact reconstruction requirements. Experimental transform or policy changes should remain opt-in until evaluated.
- The freeze benchmark is an offline regression tool, not evidence of live-provider quality, API cost, or network latency. Do not update or promote an approved baseline without reviewing the candidate/delta and following the documented PR approval process.
- Session persistence is in `ha_core/cache/sessionStore.ts`; the compatibility cache API is in `ha_core/cache/store.ts`. Session files default to the OS temporary directory unless `SMAGE_CACHE_DIR` is set. Do not assume temporary storage is durable, and do not persist credentials or sensitive user data.
- Report errors and failed validation explicitly. Do not claim a test, benchmark, or integration was run unless it was.

## Validation

Choose the smallest checks that cover the change; expand as needed:

```bash
npx tsc --noEmit
npx vitest --run
npx vitest --run tests/cache/sessionStore.test.ts
npm run ast:characterize
npm run ast:token-experiment
npm run code:slice-experiment
npm run code:slice-followup
npm run code:slice-blind
task frzbench:current
task frzdlta
```

For AST evaluation, `npm run ast:characterize` regenerates `docs/benchmarks/ast_roundtrip_characterization.json`. `npm run ast:token-experiment` regenerates `docs/benchmarks/ast_token_reduction.json`; it uses the project's whitespace-delimited estimate, not a provider tokenizer, and does not integrate a transform into CCR. `npm run code:slice-experiment` regenerates `docs/benchmarks/code_slicing_experiment.json`; it uses oracle-labeled targets and is not evidence of natural-language target selection. `npm run code:slice-followup` regenerates `docs/benchmarks/code_slicing_followup.json`; it uses local `o200k_base` tokenization on seven authored scenarios and is not a production accuracy or CCR-integration result. `npm run code:slice-blind` regenerates `docs/benchmarks/code_slicing_blind.json`; it additionally requires local Ollama with `gpt-oss:20b` available and measures its `prompt_eval_count`. It sends no source to a hosted API; `-- --skip-ollama` skips only those local counts for iteration. The current blind gate had 58.33% retrieval recall and is not a promotion result. For a transform or benchmark change, consult the task definitions and [baseline sequence](docs/tech_debt/baseline/baseline_sequence.md) and run the relevant freeze checks. Some Taskfile shortcuts use `arch -arm64`, which may need adjustment for the host.

## Handover requirements

When project state or the next step changes, update [current.md](current.md). Record:

- what changed and what remains incomplete;
- important decisions, constraints, or risks;
- the exact tests/commands run and their outcomes;
- the next concrete action or command.

Keep the handover factual and concise. Distinguish application runtime session data from agent conversation context; neither an uncommitted working tree nor an AI session is a durable project handover.

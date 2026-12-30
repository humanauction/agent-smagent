# Code Slicing

Status: the oracle-labeled pilot, controlled follow-up, and real-repository blind retrieval gate are complete. The blind gate did not pass selection reliability; slicing is not integrated into CCR.

## Hypothesis

When a task concerns one function or declaration, include that declaration and its same-file symbol dependency closure instead of the full source file. Unlike lossless AST printing, slicing removes unrelated code rather than encoding it for exact reconstruction.

## Initial experiment

Run the experiment with:

```bash
npm run code:slice-experiment
```

The target list is in `tests/transform/codeSlicingTargets.ts`; the runner uses the TypeScript checker to find same-file top-level declaration dependencies and emits `docs/benchmarks/code_slicing_experiment.json`.

| Target | Full prompt estimate | Slice prompt estimate | Estimated savings |
| --- | ---: | ---: | ---: |
| `relevanceScore` | 1,079 | 178 | 901 (83.50%) |
| `extractAnchor` | 411 | 232 | 179 (43.55%) |
| `collectSamples` | 479 | 317 | 162 (33.82%) |
| `restoreFactoredJson` | 833 | 369 | 464 (55.70%) |
| **Total** | **2,802** | **1,096** | **1,706 (60.89%)** |

All four targets were positive under the repository's whitespace-delimited token estimate. Expected declarations were included, no same-file local dependencies were missing, and both baseline and sliced target files had zero TypeScript diagnostics.

## Natural-language and multi-file follow-up

Run the local evaluation with:

```bash
npm run code:slice-followup
```

The runner and seven labeled scenarios are in `scripts/codeSlicingFollowup.ts` and `tests/transform/codeSlicingFollowupFixtures.ts`. It uses TypeScript's checker to close dependencies across fixture files, a lexical task-to-function retrieval baseline, and local `js-tiktoken` `o200k_base` counts of complete task/context JSON. No source is sent to an API; API message framing is excluded. The generated evidence is `docs/benchmarks/code_slicing_followup.json`.

| Measure | Result |
| --- | ---: |
| Scenarios | 7 |
| Natural-language target selection | 5/5 expected targets; precision 100%, recall 100% |
| Abstention controls | 2/2 (ambiguous request and no-match request) |
| Dependency slices | 3 |
| Unchanged fallbacks | 4 (two controls, reflection, module-load side effect) |
| Required declaration/symbol/fact misses | 0 |
| Baseline/candidate compile failures | 0 / 0 |
| Complete task/context tokens, baseline → candidate | 3,479 → 2,983 |
| Net tokens saved | 496 (14.26% over all seven scenarios) |

All 496 tokens were saved across the three eligible slices; the four conservative fallbacks were byte-for-byte unchanged. The selector is a lexical retrieval baseline, the corpus is small and purpose-built, and the reported 100% retrieval result is not a general accuracy claim. Dynamic accesses through included `const` object literals are allowed because the complete lookup declaration is retained; reflection and accesses without a closed included lookup fall back unchanged. Unselected runtime imports and module top-level executable statements also force fallback.

## Blind real-repository evaluation

Run the broader gate with:

```bash
npm run code:slice-blind
```

It evaluates 12 target tasks and two abstention controls over real repository source graphs, including top-level functions, class methods, and imported declarations. Expected symbols are not included in task text. The runner performs token counts locally with both `o200k_base` and the installed `gpt-oss:20b` model via Ollama's `/api/chat` `prompt_eval_count`; no source is sent to a hosted API. `--skip-ollama` is available for fast selector/retention iteration, but the normal gate fails explicitly if the local model or endpoint is unavailable. The report is `docs/benchmarks/code_slicing_blind.json`.

| Measure | Result |
| --- | ---: |
| Scenarios | 14 (12 target tasks, 2 abstention controls) |
| Correct target selections | 7/12; precision 87.50%, recall 58.33% |
| Correct control abstentions | 2/2 |
| Dependency slices / unchanged fallbacks | 4 / 10 |
| Required declaration/symbol/fact misses | 0 |
| Baseline/candidate compile failures | 0 / 0 |
| `o200k_base` prompt tokens, baseline → candidate | 50,725 → 30,555 |
| Local `gpt-oss:20b` prompt tokens, baseline → candidate | 51,593 → 31,423 |
| Net saved (`o200k_base`) | 20,170 (39.76%) |
| Net saved (`gpt-oss:20b`) | 20,170 (39.09%) |

The measured gate **does not pass**: retrieval missed five expected targets and confidently chose one wrong target. Retention and compile checks passed in part because uncertain cases fell back to the full input unchanged; these checks do not establish answer quality. Two barrel-import scenarios (`normalizeProviderResponse` and `mapProviderRole`) account for 19,756 of the 20,170 saved tokens. Excluding those cases, the remaining scenarios saved 414 tokens (1.36% of their baseline), so the aggregate reduction is not representative of typical modules. Ollama's count uses the installed `gpt-oss:20b` chat template for one user message, with no application-specific system prompt or tool schema; it is local-model usage, not provider billing. Class-method selection is tested, but a selected method retains its whole class.

## Limits and safety requirements

- The initial pilot supplies the target symbol directly (oracle selection); only the follow-up measures mapping natural-language requests to functions.
- The initial pilot selects top-level declarations from one file. The follow-up resolves dependencies across controlled fixture files, but neither result validates production-scale modules.
- The initial experiment does not cover method-level slicing or cross-file dependency closure. The follow-up tests cross-file closure only on controlled fixtures; it does not validate production-scale modules, class methods, or semantic answer quality after declarations are omitted.
- `tokenCount` is a deterministic whitespace heuristic, not a provider tokenizer. The results are a promising screening signal, not measured API-token savings.
- The follow-up's `o200k_base` counts are local tokenizer measurements, but exclude API message framing and do not establish hosted-provider cost or answer quality.
- The blind evaluation uses an authored 12-task corpus and a lexical selector. Its precision/recall are evidence about this benchmark only; the two import-barrel cases dominate the savings, and class members are not sliced independently.
- Do not integrate or enable slicing by default based on these pilots. A production path needs a larger blind retrieval corpus, conservative fallback on unresolved/ambiguous targets, representative dependency coverage, task-correctness evaluation, and end-to-end savings.

## Next evaluation

The next deliverable is a held-out comparison of lexical retrieval with a local model-assisted selector, keeping task labels out of both selectors and retaining the current fail-closed behavior. Report precision/recall, coverage, wrong-target retention failures, fallback rate, and per-scenario token savings; separately evaluate class-member slicing. Do not integrate into CCR until task selection and task correctness are reliable and savings remain positive outside unusually large import-barrel contexts.

# Code Slicing

Status: the oracle-labeled pilot and a seven-scenario natural-language/multi-file follow-up are complete. The follow-up is a promising controlled result, not production validation; slicing is not integrated into CCR.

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

## Limits and safety requirements

- The initial pilot supplies the target symbol directly (oracle selection); only the follow-up measures mapping natural-language requests to functions.
- The initial pilot selects top-level declarations from one file. The follow-up resolves dependencies across controlled fixture files, but neither result validates production-scale modules.
- The initial experiment does not cover method-level slicing or cross-file dependency closure. The follow-up tests cross-file closure only on controlled fixtures; it does not validate production-scale modules, class methods, or semantic answer quality after declarations are omitted.
- `tokenCount` is a deterministic whitespace heuristic, not a provider tokenizer. The results are a promising screening signal, not measured API-token savings.
- The follow-up's `o200k_base` counts are local tokenizer measurements, but exclude API message framing and do not establish hosted-provider cost or answer quality.
- Do not integrate or enable slicing by default based on these pilots. A production path needs a larger blind retrieval corpus, conservative fallback on unresolved/ambiguous targets, representative dependency coverage, task-correctness evaluation, and end-to-end savings.

## Next evaluation

The controlled follow-up meets its fixture-level retention, compile, and fallback gates, but its small, authored corpus is insufficient to promote the approach. Next, run a blind retrieval/retention evaluation over a broader set of real repository tasks and source modules, including class methods and cross-file dependencies. Keep source unchanged whenever retrieval is ambiguous or dependency closure/safety is uncertain; do not integrate into CCR until the broader evaluation demonstrates reliable task selection, task correctness, and net savings.

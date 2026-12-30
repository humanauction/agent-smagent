# Code Slicing

Status: an oracle-labeled, single-file TypeScript experiment shows promising estimated savings. This is not integrated into CCR; natural-language target selection and multi-file slicing remain unvalidated.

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

## Limits and safety requirements

- The experiment supplies the target symbol directly (oracle selection); it does not measure mapping a natural-language request to the right symbol.
- It selects top-level declarations from one file. Imports are retained, but imported module source is not part of the measured context.
- It does not cover method-level slicing, cross-file dependency closure, dynamic property access, reflection, module side effects, or semantic behavior after declarations are omitted.
- `tokenCount` is a deterministic whitespace heuristic, not a provider tokenizer. The results are a promising screening signal, not measured API-token savings.
- Do not integrate or enable slicing by default based on this pilot. A production path needs conservative fallback on unresolved/ambiguous targets and must demonstrate dependency coverage, task correctness, and end-to-end savings.

## Next evaluation

Expand the labeled corpus with natural-language task descriptions, multi-file dependencies, dynamic/reflection cases, and negative controls. Measure target-selection precision/recall, full-request tokens using an appropriate tokenizer, compile/test results, and task-required symbol/fact retention. Keep the existing source unchanged as fallback whenever target resolution or dependency closure is uncertain.

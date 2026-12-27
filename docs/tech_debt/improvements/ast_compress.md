# Improvement Proposal: AST Compression for Code

Status: fixture corpus, parser/printer selection, and the lossless reconstruction contract are defined; round-trip characterization and evaluation remain. No AST parser/encoder or source reconstruction module exists in the CCR transforms. Do not integrate an AST transform into CCR until the evaluation contract below is satisfied.

## Hypothesis

For selected code tasks, a syntax-aware representation may reduce repeated syntax while retaining code semantics. The earlier 70–90% estimate is unvalidated and should not be used for planning until measured on representative code.

## Dependencies and risks

- Choose supported languages and parser versions, beginning with TypeScript/JavaScript only if justified.
- Preserve comments, formatting-sensitive constructs, directives, and source locations where needed.
- Define a lossless representation and exact reconstruction contract before attempting semantic compression.
- Fall back to original source on parse errors or unsupported syntax.
- Measure parser/runtime overhead as well as token reduction.

## Evaluation plan

### Stage 1: fixture corpus

The initial corpus is in `tests/transform/astCompressionFixtures.ts`. It covers ordinary functions, imports/exports, interfaces and generics, decorators, comments/directives, BOM/CRLF/trailing whitespace, Unicode normalization, strings containing code-like syntax, malformed source, and syntax outside the initial `.ts`/`.js` scope. Each fixture records a stable ID, category, source filename, source text, expected parser diagnostic status, and an evaluation note. Add cases when the declared language/syntax scope changes; do not mix generated reports into the approved freeze benchmark.

### Stage 2: parser/printer selection

Use the TypeScript compiler API parser and printer from the repository's existing `typescript` dependency, pinned exactly to **6.0.3** in `package.json` and `package-lock.json`. The parser entry point will be `createSourceFile`; the corresponding printer is `createPrinter`. This keeps parsing and printing on one grammar/version, supports the initial TypeScript/JavaScript scope, and avoids adding another parser dependency before the experiment demonstrates a need. The printer is not assumed to reproduce original formatting: exact source reconstruction remains a measured acceptance criterion, and if this pair cannot satisfy it, record that result before considering another pair. JSX/TSX and pipeline-operator syntax are explicitly outside the first pass.

The selected pair is for evaluation only. No AST transform or parser dependency is wired into CCR.

### Stage 3: lossless reconstruction contract

The source passed to an AST experiment is the original UTF-8 text decoded as a JavaScript string. A successful reconstruction must return that exact string, with no Unicode normalization or newline conversion. This includes the BOM when present, line endings, indentation, all whitespace, comments, directives, quote and escape spelling, and the final newline state. Equality is exact string equality; token equivalence, AST equivalence, successful compilation, or printer output that merely looks the same does not satisfy reconstruction.

The parser/printer pair may be used to inspect or encode syntax, but its printer output is not accepted as the reconstruction by itself. If parse → print changes any source character, a future codec must preserve enough original source/trivia data to restore it exactly. If the complete representation needed for exact restoration costs as much as or more than the original, the fixture is a no-go for compression and must pass through unchanged.

Fallback is mandatory and preserves the original content unchanged for parser diagnostics, syntax outside the declared `.ts`/`.js` scope, unsupported constructs, encoder/decoder errors, invalid packet data, or any reconstruction mismatch. A fallback result must not expose a partially transformed packet. The initial scope excludes TSX/JSX and proposal syntax such as the pipeline operator; fixture IDs and explicit allowlists define what is in scope.

Compilation is a separate validation signal: valid supported fixtures should retain their compilation behavior after reconstruction, while fixtures with intentional parser diagnostics must take fallback. Compilation success cannot replace exact source equality. Packet metadata, decoder instructions, and any shared dictionary are included in the compression accounting; positive savings must be measured on the complete request.

The next characterization step is to run the pinned parser/printer over every fixture, record parse diagnostics and exact-source round-trip results, and identify which fixtures need source/trivia preservation beyond the TypeScript printer. This is an evaluation artifact; it does not add an AST transform to CCR.

### Later evaluation stages

After characterization, evaluate each fixture for source token estimate, complete serialized packet including schema and reference metadata, reconstructed source equality, TypeScript compilation result where applicable, parser/printer runtime, and fallback behavior. Do not use abstract AST node count as a compression result. Require exact reconstruction, unchanged fallback for unsupported/malformed input, `baselineFreeze` parity, and positive net savings after packet overhead. Keep this experiment separate from the approved freeze benchmark and opt-in if implementation follows.

Entity Dictionary remains opt-in and is queued after AST evaluation. Its post-AST work will test whether decoder and dictionary overhead can be amortized across repeated messages. AST evaluation still requires its own gated, task-specific provider check after lossless reconstruction and fallback behavior pass locally. Live validation must not change the deterministic freeze gate.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import ts from "typescript";
import { tokenCount } from "../ha_core/analyze/tokens.js";
import {
    astCompressionFixtures,
    type AstCompressionFixture,
} from "../tests/transform/astCompressionFixtures.js";

type Edit = [offset: number, deleteCount: number, replacement: string];

interface FixtureResult {
    id: string;
    category: AstCompressionFixture["category"];
    fileName: string;
    candidate: "reversible-printer-packet" | "unchanged-fallback";
    fallbackReason: "parser-diagnostics" | "out-of-scope" | null;
    expectedParse: AstCompressionFixture["expectedParse"];
    actualParse: "clean" | "diagnostics";
    parseDiagnosticCount: number;
    sourceLengthCodeUnits: number;
    sourceBytes: number;
    candidateLengthCodeUnits: number;
    candidateBytes: number;
    sourceTokenEstimate: number;
    candidateTokenEstimate: number;
    netTokenEstimateSaved: number;
    exactReconstruction: boolean;
    editCount: number;
    transpilation: {
        attempted: boolean;
        originalDiagnosticCount: number | null;
        reconstructedDiagnosticCount: number | null;
        diagnosticParity: boolean | null;
        outputMatches: boolean | null;
    };
}

const DECODER_INSTRUCTION =
    "Restore the source by applying each edit [offset, deleteCount, replacement] to code at UTF-16 code-unit offsets, from highest offset to lowest. Output only the restored source.";

function createEdits(source: string, printed: string): Edit[] {
    const sourceLength = source.length;
    const printedLength = printed.length;
    const rowLength = printedLength + 1;
    const lcs = new Uint32Array((sourceLength + 1) * rowLength);

    for (let sourceIndex = sourceLength - 1; sourceIndex >= 0; sourceIndex -= 1) {
        for (
            let printedIndex = printedLength - 1;
            printedIndex >= 0;
            printedIndex -= 1
        ) {
            const cell = sourceIndex * rowLength + printedIndex;
            lcs[cell] =
                source[sourceIndex] === printed[printedIndex]
                    ? (lcs[cell + rowLength + 1] ?? 0) + 1
                    : Math.max(
                          lcs[cell + rowLength] ?? 0,
                          lcs[cell + 1] ?? 0,
                      );
        }
    }

    const edits: Edit[] = [];
    let sourceIndex = 0;
    let printedIndex = 0;
    let editStartSource: number | null = null;
    let editStartPrinted: number | null = null;

    const finishEdit = () => {
        if (editStartSource === null || editStartPrinted === null) return;
        edits.push([
            editStartPrinted,
            printedIndex - editStartPrinted,
            source.slice(editStartSource, sourceIndex),
        ]);
        editStartSource = null;
        editStartPrinted = null;
    };

    while (sourceIndex < sourceLength || printedIndex < printedLength) {
        if (
            sourceIndex < sourceLength &&
            printedIndex < printedLength &&
            source[sourceIndex] === printed[printedIndex]
        ) {
            finishEdit();
            sourceIndex += 1;
            printedIndex += 1;
            continue;
        }

        if (editStartSource === null) {
            editStartSource = sourceIndex;
            editStartPrinted = printedIndex;
        }

        const lcsAfterSource =
            sourceIndex < sourceLength
                ? (lcs[(sourceIndex + 1) * rowLength + printedIndex] ?? 0)
                : -1;
        const lcsAfterPrinted =
            printedIndex < printedLength
                ? (lcs[sourceIndex * rowLength + printedIndex + 1] ?? 0)
                : -1;

        if (
            sourceIndex < sourceLength &&
            (printedIndex === printedLength || lcsAfterSource > lcsAfterPrinted)
        ) {
            sourceIndex += 1;
        } else {
            printedIndex += 1;
        }
    }
    finishEdit();
    return edits;
}

function applyEdits(printed: string, edits: Edit[]): string {
    let restored = printed;
    for (const [offset, deleteCount, replacement] of [...edits].reverse()) {
        restored =
            restored.slice(0, offset) +
            replacement +
            restored.slice(offset + deleteCount);
    }
    return restored;
}

function getSourceFiles(): ts.SourceFile[] {
    return astCompressionFixtures.map((fixture) => {
        const fileName = resolve("tests/transform", fixture.fileName);
        const scriptKind = fileName.endsWith(".js")
            ? ts.ScriptKind.JS
            : ts.ScriptKind.TS;
        return ts.createSourceFile(
            fileName,
            fixture.content,
            ts.ScriptTarget.Latest,
            true,
            scriptKind,
        );
    });
}

const sourceFiles = getSourceFiles();
const sourceFilesByName = new Map(
    sourceFiles.map((sourceFile) => [
        normalize(sourceFile.fileName),
        sourceFile,
    ]),
);
const compilerOptions: ts.CompilerOptions = {
    allowJs: true,
    experimentalDecorators: true,
    module: ts.ModuleKind.ESNext,
    noLib: true,
    noResolve: true,
    target: ts.ScriptTarget.ES2022,
};
const compilerHost = ts.createCompilerHost(compilerOptions);
const defaultGetSourceFile = compilerHost.getSourceFile.bind(compilerHost);
compilerHost.getSourceFile = (
    fileName,
    languageVersionOrOptions,
    onError,
    shouldCreateNewSourceFile,
) =>
    sourceFilesByName.get(normalize(fileName)) ??
    defaultGetSourceFile(
        fileName,
        languageVersionOrOptions,
        onError,
        shouldCreateNewSourceFile,
    );
const program = ts.createProgram({
    rootNames: sourceFiles.map((sourceFile) => sourceFile.fileName),
    options: compilerOptions,
    host: compilerHost,
});
const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });

const results: FixtureResult[] = astCompressionFixtures.map(
    (fixture, index) => {
        const sourceFile = sourceFiles[index];
        if (!sourceFile) {
            throw new Error(`Missing parsed source for fixture "${fixture.id}"`);
        }

        const diagnostics = program.getSyntacticDiagnostics(sourceFile);
        const actualParse = diagnostics.length === 0 ? "clean" : "diagnostics";
        const isOutOfScope = fixture.category === "unsupported";
        const fallbackReason =
            isOutOfScope
                ? "out-of-scope"
                : actualParse === "diagnostics"
                  ? "parser-diagnostics"
                  : null;
        const isFallback = fallbackReason !== null;
        const source = fixture.content;
        const printed = printer.printFile(sourceFile);
        const edits = isFallback ? [] : createEdits(source, printed);
        const packet = isFallback
            ? null
            : JSON.stringify({
                  format: "smage-ast-reversible-v1",
                  fileName: fixture.fileName,
                  instruction: DECODER_INSTRUCTION,
                  code: printed,
                  edits,
              });
        const candidate = packet ?? source;
        const reconstructed = isFallback
            ? candidate
            : applyEdits(printed, edits);
        const exactReconstruction = reconstructed === source;

        const originalTranspile = isFallback
            ? null
            : ts.transpileModule(source, {
                  compilerOptions,
                  fileName: fixture.fileName,
                  reportDiagnostics: true,
              });
        const reconstructedTranspile = isFallback
            ? null
            : ts.transpileModule(reconstructed, {
                  compilerOptions,
                  fileName: fixture.fileName,
                  reportDiagnostics: true,
              });
        const originalDiagnosticCount =
            originalTranspile?.diagnostics?.length ?? null;
        const reconstructedDiagnosticCount =
            reconstructedTranspile?.diagnostics?.length ?? null;
        const diagnosticParity =
            originalDiagnosticCount === null ||
            reconstructedDiagnosticCount === null
                ? null
                : originalDiagnosticCount === reconstructedDiagnosticCount;
        const outputMatches =
            originalTranspile === null || reconstructedTranspile === null
                ? null
                : originalTranspile.outputText ===
                  reconstructedTranspile.outputText;
        const sourceTokenEstimate = tokenCount(source);
        const candidateTokenEstimate = tokenCount(candidate);

        return {
            id: fixture.id,
            category: fixture.category,
            fileName: fixture.fileName,
            candidate: isFallback
                ? "unchanged-fallback"
                : "reversible-printer-packet",
            fallbackReason,
            expectedParse: fixture.expectedParse,
            actualParse,
            parseDiagnosticCount: diagnostics.length,
            sourceLengthCodeUnits: source.length,
            sourceBytes: Buffer.byteLength(source, "utf8"),
            candidateLengthCodeUnits: candidate.length,
            candidateBytes: Buffer.byteLength(candidate, "utf8"),
            sourceTokenEstimate,
            candidateTokenEstimate,
            netTokenEstimateSaved: sourceTokenEstimate - candidateTokenEstimate,
            exactReconstruction,
            editCount: edits.length,
            transpilation: {
                attempted: originalTranspile !== null,
                originalDiagnosticCount,
                reconstructedDiagnosticCount,
                diagnosticParity,
                outputMatches,
            },
        };
    },
);

const totalSourceTokenEstimate = results.reduce(
    (total, result) => total + result.sourceTokenEstimate,
    0,
);
const totalCandidateTokenEstimate = results.reduce(
    (total, result) => total + result.candidateTokenEstimate,
    0,
);
const summary = {
    fixtureCount: results.length,
    encodedFixtureCount: results.filter(
        (result) => result.candidate === "reversible-printer-packet",
    ).length,
    fallbackFixtureCount: results.filter(
        (result) => result.candidate === "unchanged-fallback",
    ).length,
    parserDiagnosticFallbackCount: results.filter(
        (result) => result.fallbackReason === "parser-diagnostics",
    ).length,
    outOfScopeFallbackCount: results.filter(
        (result) => result.fallbackReason === "out-of-scope",
    ).length,
    exactReconstructionCount: results.filter(
        (result) => result.exactReconstruction,
    ).length,
    positiveSavingsFixtureCount: results.filter(
        (result) => result.netTokenEstimateSaved > 0,
    ).length,
    totalSourceTokenEstimate,
    totalCandidateTokenEstimate,
    totalNetTokenEstimateSaved:
        totalSourceTokenEstimate - totalCandidateTokenEstimate,
    aggregateSavingsPercent:
        totalSourceTokenEstimate === 0
            ? 0
            : Math.round(
                  ((totalSourceTokenEstimate - totalCandidateTokenEstimate) /
                      totalSourceTokenEstimate) *
                      10000,
              ) / 100,
    parseExpectationMismatchCount: results.filter(
        (result) => result.expectedParse !== result.actualParse,
    ).length,
    reconstructionFailureCount: results.filter(
        (result) => !result.exactReconstruction,
    ).length,
    transpilationParityFailureCount: results.filter(
        (result) =>
            result.transpilation.attempted &&
            (result.transpilation.diagnosticParity !== true ||
                result.transpilation.outputMatches !== true),
    ).length,
};
const report = {
    experiment: "ast-lossless-token-reduction-v1",
    scope: "offline fixture experiment; no CCR integration or hosted-provider requests",
    candidate: {
        codec: "TypeScript printer output plus LCS-derived reversible source edits",
        packet: "compact JSON containing format, file name, decoder instruction, printed code, and UTF-16 edit tuples",
        fallback: "parser diagnostics and out-of-scope syntax pass through unchanged",
    },
    tokenizer: {
        name: "ha_core/analyze/tokens.ts tokenCount",
        method: "whitespace-delimited lexical estimate",
        caveat: "not a model/provider tokenizer; estimates are comparative and do not establish API token savings",
    },
    typescriptVersion: ts.version,
    compilerOptions: {
        module: "ESNext",
        target: "ES2022",
        experimentalDecorators: true,
        allowJs: true,
    },
    summary,
    fixtures: results,
};
const outputPath =
    process.env.SMAGE_AST_TOKEN_EXPERIMENT_OUTPUT ??
    "docs/benchmarks/ast_token_reduction.json";
const outputFile = isAbsolute(outputPath)
    ? outputPath
    : join(process.cwd(), outputPath);
mkdirSync(dirname(outputFile), { recursive: true });
writeFileSync(outputFile, `${JSON.stringify(report, null, 2)}\n`, "utf8");

console.log(JSON.stringify({ outputFile, ...summary }, null, 2));
if (
    summary.parseExpectationMismatchCount > 0 ||
    summary.reconstructionFailureCount > 0 ||
    summary.transpilationParityFailureCount > 0
) {
    throw new Error("AST token experiment failed one or more correctness gates");
}

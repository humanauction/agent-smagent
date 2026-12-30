import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import ts from "typescript";
import {
    astCompressionFixtures,
    type AstCompressionFixture,
} from "../tests/transform/astCompressionFixtures.js";

interface ParseDiagnosticResult {
    code: number;
    category: string;
    message: string;
    start: number | null;
    length: number | null;
    line: number | null;
    column: number | null;
}

interface SourceDifference {
    offset: number;
    sourceContext: string;
    printedContext: string;
}

interface FixtureResult {
    id: string;
    category: AstCompressionFixture["category"];
    fileName: string;
    expectedParse: AstCompressionFixture["expectedParse"];
    actualParse: "clean" | "diagnostics";
    expectedParseMatchesActual: boolean;
    sourceLengthCodeUnits: number;
    printedLengthCodeUnits: number;
    exactSourceMatch: boolean;
    firstDifference: SourceDifference | null;
    disposition:
        | "out-of-scope-fallback"
        | "parser-diagnostic-fallback"
        | "printer-changed-source"
        | "exact-printer-round-trip";
    diagnostics: ParseDiagnosticResult[];
}

function getDifference(source: string, printed: string): SourceDifference | null {
    const sharedLength = Math.min(source.length, printed.length);
    let offset = 0;
    while (offset < sharedLength && source[offset] === printed[offset]) {
        offset += 1;
    }

    if (offset === source.length && offset === printed.length) return null;

    const contextStart = Math.max(0, offset - 24);
    const contextEnd = offset + 40;
    return {
        offset,
        sourceContext: source.slice(contextStart, contextEnd),
        printedContext: printed.slice(contextStart, contextEnd),
    };
}

function getDiagnostics(
    program: ts.Program,
    sourceFile: ts.SourceFile,
): ParseDiagnosticResult[] {
    return program.getSyntacticDiagnostics(sourceFile).map((diagnostic) => {
        const start = diagnostic.start ?? null;
        const position =
            start === null ? null : sourceFile.getLineAndCharacterOfPosition(start);

        return {
            code: diagnostic.code,
            category: ts.DiagnosticCategory[diagnostic.category],
            message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
            start,
            length: diagnostic.length ?? null,
            line: position === null ? null : position.line + 1,
            column: position === null ? null : position.character + 1,
        };
    });
}

function characterizeFixture(
    fixture: AstCompressionFixture,
    sourceFile: ts.SourceFile,
    program: ts.Program,
    printer: ts.Printer,
): FixtureResult {
    const diagnostics = getDiagnostics(program, sourceFile);
    const actualParse = diagnostics.length === 0 ? "clean" : "diagnostics";
    const printed = printer.printFile(sourceFile);
    const firstDifference = getDifference(fixture.content, printed);
    const exactSourceMatch = firstDifference === null;

    let disposition: FixtureResult["disposition"];
    if (fixture.category === "unsupported") {
        disposition = "out-of-scope-fallback";
    } else if (diagnostics.length > 0) {
        disposition = "parser-diagnostic-fallback";
    } else if (!exactSourceMatch) {
        disposition = "printer-changed-source";
    } else {
        disposition = "exact-printer-round-trip";
    }

    return {
        id: fixture.id,
        category: fixture.category,
        fileName: fixture.fileName,
        expectedParse: fixture.expectedParse,
        actualParse,
        expectedParseMatchesActual: fixture.expectedParse === actualParse,
        sourceLengthCodeUnits: fixture.content.length,
        printedLengthCodeUnits: printed.length,
        exactSourceMatch,
        firstDifference,
        disposition,
        diagnostics,
    };
}

const sourceFiles = astCompressionFixtures.map((fixture) => {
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
const sourceFilesByName = new Map(
    sourceFiles.map((sourceFile) => [
        normalize(sourceFile.fileName),
        sourceFile,
    ]),
);
const compilerOptions: ts.CompilerOptions = {
    module: ts.ModuleKind.ESNext,
    noLib: true,
    noResolve: true,
    target: ts.ScriptTarget.Latest,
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
const printer = ts.createPrinter({
    newLine: ts.NewLineKind.LineFeed,
});
const results = astCompressionFixtures.map((fixture, index) => {
    const sourceFile = sourceFiles[index];
    if (!sourceFile) {
        throw new Error(`Missing parsed source for fixture "${fixture.id}"`);
    }
    return characterizeFixture(fixture, sourceFile, program, printer);
});
const summary = {
    fixtureCount: results.length,
    parserDiagnosticFixtureCount: results.filter(
        (result) => result.actualParse === "diagnostics",
    ).length,
    expectedParseMismatchCount: results.filter(
        (result) => !result.expectedParseMatchesActual,
    ).length,
    exactPrinterRoundTripCount: results.filter(
        (result) => result.exactSourceMatch,
    ).length,
    changedPrinterOutputCount: results.filter(
        (result) => !result.exactSourceMatch,
    ).length,
    outOfScopeFallbackCount: results.filter(
        (result) => result.disposition === "out-of-scope-fallback",
    ).length,
};
const report = {
    experiment: "ast-round-trip-characterization-v1",
    scope: "offline TypeScript/JavaScript parser and printer characterization; no CCR integration or token-savings claim",
    typescriptVersion: ts.version,
    parser: "createSourceFile with ScriptTarget.Latest",
    printer: "createPrinter with LF output",
    sourceEquality: "exact JavaScript string equality",
    summary,
    fixtures: results,
};
const outputPath =
    process.env.SMAGE_AST_CHARACTERIZATION_OUTPUT ??
    "docs/benchmarks/ast_roundtrip_characterization.json";
const outputFile = isAbsolute(outputPath)
    ? outputPath
    : join(process.cwd(), outputPath);
mkdirSync(dirname(outputFile), { recursive: true });
writeFileSync(outputFile, `${JSON.stringify(report, null, 2)}\n`, "utf8");

console.log(JSON.stringify({ outputFile, ...summary }, null, 2));
if (summary.expectedParseMismatchCount > 0) {
    throw new Error(
        `AST characterization found ${summary.expectedParseMismatchCount} fixture(s) whose parser diagnostics differ from expectations`,
    );
}

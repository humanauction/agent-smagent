import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import ts from "typescript";
import { tokenCount } from "../ha_core/analyze/tokens.js";
import { codeSlicingTargets } from "../tests/transform/codeSlicingTargets.js";

const SLICE_INSTRUCTION =
    "This file contains declarations selected for the task; omitted declarations from the original file are not present.";

interface DiagnosticResult {
    code: number;
    category: string;
    message: string;
}

interface TargetResult {
    fileName: string;
    task: string;
    targetSymbol: string;
    selectedDeclarations: string[];
    omittedTopLevelStatementCount: number;
    expectedDeclarations: string[];
    missingExpectedDeclarations: string[];
    unresolvedLocalDependencies: string[];
    baselinePromptBytes: number;
    slicePromptBytes: number;
    baselinePromptTokenEstimate: number;
    slicePromptTokenEstimate: number;
    netTokenEstimateSaved: number;
    reductionPercent: number;
    baselineDiagnostics: DiagnosticResult[];
    sliceDiagnostics: DiagnosticResult[];
}

const configPath = resolve("tsconfig.json");
const configResult = ts.readConfigFile(configPath, ts.sys.readFile);
if (configResult.error) {
    throw new Error(
        ts.flattenDiagnosticMessageText(configResult.error.messageText, "\n"),
    );
}

const parsedConfig = ts.parseJsonConfigFileContent(
    configResult.config,
    ts.sys,
    process.cwd(),
    { noEmit: true },
    configPath,
);
if (parsedConfig.errors.length > 0) {
    throw new Error(
        parsedConfig.errors
            .map((diagnostic) =>
                ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
            )
            .join("\n"),
    );
}
const compilerOptions = parsedConfig.options;

function statementForNode(
    node: ts.Node,
    sourceFile: ts.SourceFile,
): ts.Statement | null {
    let current = node;
    while (current.parent && current.parent !== sourceFile) {
        current = current.parent;
    }
    return current.parent === sourceFile && ts.isStatement(current)
        ? current
        : null;
}

function statementNames(
    statement: ts.Statement,
    sourceFile: ts.SourceFile,
): string[] {
    if (
        ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement)
    ) {
        return statement.name ? [statement.name.text] : [];
    }
    if (ts.isVariableStatement(statement)) {
        return statement.declarationList.declarations.map((declaration) =>
            declaration.name.getText(sourceFile),
        );
    }
    if (ts.isImportDeclaration(statement)) {
        return [`import:${statement.moduleSpecifier.getText(sourceFile)}`];
    }
    return [];
}

function declarationClosure(
    sourceFile: ts.SourceFile,
    checker: ts.TypeChecker,
    targetSymbol: string,
): Set<ts.Statement> {
    const rootStatement = sourceFile.statements.find(
        (statement) =>
            ts.isFunctionDeclaration(statement) &&
            statement.name?.text === targetSymbol,
    );
    if (
        !rootStatement ||
        !ts.isFunctionDeclaration(rootStatement) ||
        !rootStatement.name
    ) {
        throw new Error(
            `Could not find function declaration "${targetSymbol}" in ${sourceFile.fileName}`,
        );
    }

    const rootSymbol = checker.getSymbolAtLocation(rootStatement.name);
    if (!rootSymbol) {
        throw new Error(`Could not resolve target symbol "${targetSymbol}"`);
    }

    const included = new Set<ts.Statement>();
    const pending: ts.Statement[] = [];
    const include = (statement: ts.Statement) => {
        if (included.has(statement)) return;
        included.add(statement);
        pending.push(statement);
    };
    include(rootStatement);

    while (pending.length > 0) {
        const statement = pending.pop();
        if (!statement) continue;

        const visit = (node: ts.Node): void => {
            if (ts.isIdentifier(node)) {
                const symbol = checker.getSymbolAtLocation(node);
                for (const declaration of symbol?.declarations ?? []) {
                    if (declaration.getSourceFile() !== sourceFile) continue;
                    const dependency = statementForNode(declaration, sourceFile);
                    if (dependency) include(dependency);
                }
            }
            node.forEachChild(visit);
        };
        visit(statement);
    }

    return included;
}

function findUnresolvedLocalDependencies(
    selected: Set<ts.Statement>,
    sourceFile: ts.SourceFile,
    checker: ts.TypeChecker,
): string[] {
    const unresolved = new Set<string>();
    for (const statement of selected) {
        const visit = (node: ts.Node): void => {
            if (ts.isIdentifier(node)) {
                const symbol = checker.getSymbolAtLocation(node);
                for (const declaration of symbol?.declarations ?? []) {
                    if (declaration.getSourceFile() !== sourceFile) continue;
                    const dependency = statementForNode(declaration, sourceFile);
                    if (dependency && !selected.has(dependency)) {
                        for (const name of statementNames(dependency, sourceFile)) {
                            unresolved.add(name);
                        }
                    }
                }
            }
            node.forEachChild(visit);
        };
        visit(statement);
    }
    return [...unresolved].sort();
}

function getDiagnostics(
    fileName: string,
    content: string,
): DiagnosticResult[] {
    const absoluteFileName = resolve(fileName);
    const sourceFile = ts.createSourceFile(
        absoluteFileName,
        content,
        compilerOptions.target ?? ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
    );
    const host = ts.createCompilerHost(compilerOptions);
    const defaultGetSourceFile = host.getSourceFile.bind(host);
    host.getSourceFile = (
        requestedFileName,
        languageVersionOrOptions,
        onError,
        shouldCreateNewSourceFile,
    ) =>
        normalize(resolve(requestedFileName)) === normalize(absoluteFileName)
            ? sourceFile
            : defaultGetSourceFile(
                  requestedFileName,
                  languageVersionOrOptions,
                  onError,
                  shouldCreateNewSourceFile,
              );

    const program = ts.createProgram({
        rootNames: [absoluteFileName],
        options: compilerOptions,
        host,
    });
    const programSource = program.getSourceFile(absoluteFileName);
    if (!programSource) {
        throw new Error(`Compiler did not load ${absoluteFileName}`);
    }
    return [
        ...program.getSyntacticDiagnostics(programSource),
        ...program.getSemanticDiagnostics(programSource),
    ].map((diagnostic) => ({
        code: diagnostic.code,
        category: ts.DiagnosticCategory[diagnostic.category],
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    }));
}

function runTarget(
    target: (typeof codeSlicingTargets)[number],
): TargetResult {
    const absoluteFileName = resolve(target.fileName);
    const source = readFileSync(absoluteFileName, "utf8");
    const sourceFile = ts.createSourceFile(
        absoluteFileName,
        source,
        compilerOptions.target ?? ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
    );
    const host = ts.createCompilerHost(compilerOptions);
    const program = ts.createProgram({
        rootNames: [absoluteFileName],
        options: compilerOptions,
        host,
    });
    const programSource = program.getSourceFile(absoluteFileName);
    if (!programSource) {
        throw new Error(`Compiler did not load ${absoluteFileName}`);
    }

    const included = declarationClosure(
        programSource,
        program.getTypeChecker(),
        target.targetSymbol,
    );
    const selectedStatements = programSource.statements.filter((statement) =>
        included.has(statement),
    );
    const slice = selectedStatements
        .map((statement) =>
            programSource.text
                .slice(statement.getFullStart(), statement.end)
                .trim(),
        )
        .filter(Boolean)
        .join("\n\n");
    const includedNames = new Set(
        selectedStatements.flatMap((statement) =>
            statementNames(statement, programSource),
        ),
    );
    const missingExpectedDeclarations = target.expectedDeclarations.filter(
        (name) => !includedNames.has(name),
    );
    const unresolvedLocalDependencies = findUnresolvedLocalDependencies(
        included,
        programSource,
        program.getTypeChecker(),
    );
    const relativeFileName = target.fileName;
    const baselinePrompt = `${target.task}\n\n${relativeFileName}\n${source}`;
    const slicePrompt = JSON.stringify({
        instruction: SLICE_INSTRUCTION,
        task: target.task,
        files: [{ path: relativeFileName, content: slice }],
    });
    const baselineDiagnostics = getDiagnostics(absoluteFileName, source);
    const sliceDiagnostics = getDiagnostics(absoluteFileName, slice);
    const baselinePromptTokenEstimate = tokenCount(baselinePrompt);
    const slicePromptTokenEstimate = tokenCount(slicePrompt);

    return {
        fileName: relativeFileName,
        task: target.task,
        targetSymbol: target.targetSymbol,
        selectedDeclarations: selectedStatements.flatMap((statement) =>
            statementNames(statement, programSource),
        ),
        omittedTopLevelStatementCount:
            programSource.statements.length - selectedStatements.length,
        expectedDeclarations: target.expectedDeclarations,
        missingExpectedDeclarations,
        unresolvedLocalDependencies,
        baselinePromptBytes: Buffer.byteLength(baselinePrompt, "utf8"),
        slicePromptBytes: Buffer.byteLength(slicePrompt, "utf8"),
        baselinePromptTokenEstimate,
        slicePromptTokenEstimate,
        netTokenEstimateSaved:
            baselinePromptTokenEstimate - slicePromptTokenEstimate,
        reductionPercent:
            baselinePromptTokenEstimate === 0
                ? 0
                : Math.round(
                      ((baselinePromptTokenEstimate -
                          slicePromptTokenEstimate) /
                          baselinePromptTokenEstimate) *
                          10000,
                  ) / 100,
        baselineDiagnostics,
        sliceDiagnostics,
    };
}

const results = codeSlicingTargets.map(runTarget);
const totalBaselineTokenEstimate = results.reduce(
    (total, result) => total + result.baselinePromptTokenEstimate,
    0,
);
const totalSliceTokenEstimate = results.reduce(
    (total, result) => total + result.slicePromptTokenEstimate,
    0,
);
const summary = {
    targetCount: results.length,
    totalBaselineTokenEstimate,
    totalSliceTokenEstimate,
    netTokenEstimateSaved: totalBaselineTokenEstimate - totalSliceTokenEstimate,
    reductionPercent:
        totalBaselineTokenEstimate === 0
            ? 0
            : Math.round(
                  ((totalBaselineTokenEstimate - totalSliceTokenEstimate) /
                      totalBaselineTokenEstimate) *
                      10000,
              ) / 100,
    positiveSavingsTargetCount: results.filter(
        (result) => result.netTokenEstimateSaved > 0,
    ).length,
    expectedDeclarationMissCount: results.reduce(
        (total, result) => total + result.missingExpectedDeclarations.length,
        0,
    ),
    unresolvedLocalDependencyCount: results.reduce(
        (total, result) => total + result.unresolvedLocalDependencies.length,
        0,
    ),
    sliceCompileFailureCount: results.filter(
        (result) => result.sliceDiagnostics.length > 0,
    ).length,
    baselineCompileFailureCount: results.filter(
        (result) => result.baselineDiagnostics.length > 0,
    ).length,
};
const report = {
    experiment: "oracle-labeled-single-file-code-slicing-v1",
    scope: "dependency closure of labeled TypeScript top-level functions in the existing repository; no CCR integration",
    selection: "oracle target symbols supplied by the experiment; natural-language task-to-symbol selection is not measured",
    dependencyScope:
        "same-file declarations are resolved with the TypeScript checker; existing import statements are retained, but imported module source is outside the measured context",
    tokenEstimator: {
        name: "ha_core/analyze/tokens.ts tokenCount",
        method: "whitespace-delimited lexical estimate over task plus complete file/slice packet",
        caveat: "not a model/provider tokenizer; estimates do not establish API token savings",
    },
    typescriptVersion: ts.version,
    summary,
    targets: results,
};
const outputPath =
    process.env.SMAGE_CODE_SLICING_OUTPUT ??
    "docs/benchmarks/code_slicing_experiment.json";
const outputFile = isAbsolute(outputPath)
    ? outputPath
    : join(process.cwd(), outputPath);
mkdirSync(dirname(outputFile), { recursive: true });
writeFileSync(outputFile, `${JSON.stringify(report, null, 2)}\n`, "utf8");

console.log(JSON.stringify({ outputFile, ...summary }, null, 2));
if (
    summary.expectedDeclarationMissCount > 0 ||
    summary.unresolvedLocalDependencyCount > 0 ||
    summary.sliceCompileFailureCount > 0 ||
    summary.baselineCompileFailureCount > 0
) {
    throw new Error("Code-slicing experiment failed dependency or compile checks");
}

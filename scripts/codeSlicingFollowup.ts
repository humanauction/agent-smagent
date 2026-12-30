import { mkdirSync, writeFileSync } from "node:fs";
import {
    dirname,
    isAbsolute,
    join,
    normalize,
    relative,
    resolve,
    sep,
} from "node:path";
import { getEncoding } from "js-tiktoken";
import ts from "typescript";
import {
    codeSlicingFollowupScenarios,
    type CodeSlicingScenario,
    type CodeSlicingSourceFile,
} from "../tests/transform/codeSlicingFollowupFixtures.js";
import { codeSlicingBlindScenarios } from "../tests/transform/codeSlicingBlindFixtures.js";

const MINIMUM_QUERY_COVERAGE = 0.25;
const MINIMUM_SCORE_MARGIN = 0.08;
const OLLAMA_MODEL = "gpt-oss:20b";
const OLLAMA_CHAT_URL = "http://127.0.0.1:11434/api/chat";
const STOP_WORDS = new Set([
    "a",
    "an",
    "and",
    "are",
    "as",
    "at",
    "by",
    "can",
    "does",
    "for",
    "from",
    "has",
    "how",
    "in",
    "into",
    "is",
    "it",
    "of",
    "on",
    "or",
    "the",
    "then",
    "this",
    "to",
    "using",
    "what",
    "whether",
    "which",
    "with",
    "export",
    "function",
    "const",
    "let",
    "return",
    "if",
    "else",
    "true",
    "false",
    "null",
    "undefined",
    "string",
    "number",
    "boolean",
    "void",
    "type",
    "interface",
    "readonly",
    "import",
    "from",
    "new",
]);
const encoder = getEncoding("o200k_base");
const configPath = resolve("tsconfig.json");
const configResult = ts.readConfigFile(configPath, ts.sys.readFile);
if (configResult.error) {
    throw new Error(
        ts.flattenDiagnosticMessageText(configResult.error.messageText, "\n"),
    );
}
const projectCompilerOptions = ts.parseJsonConfigFileContent(
    configResult.config,
    ts.sys,
    process.cwd(),
    { noEmit: true },
    configPath,
);
const COMPILER_OPTIONS: ts.CompilerOptions = {
    ...projectCompilerOptions.options,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    noUncheckedIndexedAccess: true,
    skipLibCheck: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
};

interface FunctionCandidate {
    symbol: string;
    fileName: string;
    statement: ts.FunctionDeclaration | ts.MethodDeclaration;
    parentClass?: ts.ClassDeclaration;
    sourceFile: ts.SourceFile;
    terms: Set<string>;
}

interface CandidateScore {
    symbol: string;
    fileName: string;
    score: number;
    matchedTerms: string[];
}

interface DiagnosticResult {
    fileName: string;
    code: number;
    category: string;
    message: string;
}

interface TargetDecision {
    selectedSymbol: string | null;
    reason: "selected" | "below-threshold" | "ambiguous";
    bestScore: number;
    scoreMargin: number;
    rankedCandidates: CandidateScore[];
}

interface ScenarioResult {
    id: string;
    control: CodeSlicingScenario["control"];
    task: string;
    expectedTargets: string[];
    selection: TargetDecision;
    selectedRootIsExpected: boolean;
    candidateMode: "dependency-slice" | "unchanged-fallback";
    fallbackReason:
        | "selection-below-threshold"
        | "selection-ambiguous"
        | "dynamic-access"
        | "top-level-side-effect"
        | "unresolved-dependency"
        | null;
    fullSourceFileCount: number;
    slicedSourceFileCount: number;
    selectedDeclarations: string[];
    expectedDeclarations: string[];
    missingExpectedDeclarations: string[];
    requiredSymbols: string[];
    missingRequiredSymbols: string[];
    requiredFacts: string[];
    missingRequiredFacts: string[];
    fallbackUnchanged: boolean;
    baselinePromptBytes: number;
    candidatePromptBytes: number;
    baselineO200kTokens: number;
    candidateO200kTokens: number;
    baselineOllamaTokens: number | null;
    candidateOllamaTokens: number | null;
    o200kTokensSaved: number;
    reductionPercent: number;
    baselineDiagnostics: DiagnosticResult[];
    candidateDiagnostics: DiagnosticResult[];
};

interface LexicalSelection {
    candidate: FunctionCandidate | null;
    decision: TargetDecision;
}

function normalizedPath(fileName: string): string {
    return normalize(resolve(fileName));
}

function tokenizeWords(text: string): Set<string> {
    const splitCamelCase = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
    const words = splitCamelCase.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    return new Set(
        words.filter((word) => word.length > 1 && !STOP_WORDS.has(word)),
    );
}

function tokenEstimate(text: string): number {
    return encoder.encode(text).length;
}

async function ollamaTokenCount(prompt: string): Promise<number> {
    const response = await fetch(OLLAMA_CHAT_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            model: OLLAMA_MODEL,
            messages: [{ role: "user", content: prompt }],
            stream: false,
            think: false,
            keep_alive: "5m",
            options: { num_predict: 1 },
        }),
        signal: AbortSignal.timeout(180_000),
    });
    if (!response.ok) {
        throw new Error(
            `Local Ollama request failed (${response.status}): ${await response.text()}`,
        );
    }
    const result: unknown = await response.json();
    if (
        typeof result !== "object" ||
        result === null ||
        !("prompt_eval_count" in result) ||
        typeof result.prompt_eval_count !== "number"
    ) {
        throw new Error(
            `Local Ollama response omitted prompt_eval_count for ${OLLAMA_MODEL}`,
        );
    }
    return result.prompt_eval_count;
}

function sourceMap(
    files: CodeSlicingSourceFile[],
    projectId: string,
): Map<string, string> {
    return new Map(
        files.map((file) => [
            normalizedPath(
                join("tests/_code_slicing_eval", projectId, file.path),
            ),
            file.content,
        ]),
    );
}

function createVirtualProgram(
    sources: Map<string, string>,
): ts.Program {
    const firstSource = sources.keys().next().value as string | undefined;
    if (!firstSource) {
        throw new Error("Cannot compile a source graph with no files");
    }
    const marker = `${sep}_code_slicing_eval${sep}`;
    const markerIndex = firstSource.indexOf(marker);
    if (markerIndex < 0) {
        throw new Error(`Not an evaluation source path: ${firstSource}`);
    }
    const projectPathStart = markerIndex + marker.length;
    const projectPathEnd = firstSource.indexOf(sep, projectPathStart);
    const fixtureRoot =
        projectPathEnd < 0
            ? firstSource
            : firstSource.slice(0, projectPathEnd);
    const compilerOptions = {
        ...COMPILER_OPTIONS,
        baseUrl: fixtureRoot,
    };
    const host = ts.createCompilerHost(compilerOptions);
    const defaultFileExists = host.fileExists.bind(host);
    const defaultReadFile = host.readFile.bind(host);
    const defaultGetSourceFile = host.getSourceFile.bind(host);
    const defaultDirectoryExists = host.directoryExists?.bind(host);
    const directories = new Set<string>();

    for (const fileName of sources.keys()) {
        let directory = dirname(fileName);
        while (!directories.has(directory)) {
            directories.add(directory);
            const parent = dirname(directory);
            if (parent === directory) break;
            directory = parent;
        }
    }

    host.fileExists = (fileName) =>
        sources.has(normalizedPath(fileName)) || defaultFileExists(fileName);
    host.readFile = (fileName) =>
        sources.get(normalizedPath(fileName)) ?? defaultReadFile(fileName);
    host.directoryExists = (directoryName) =>
        directories.has(normalizedPath(directoryName)) ||
        (defaultDirectoryExists?.(directoryName) ?? false);
    host.getSourceFile = (
        fileName,
        languageVersionOrOptions,
        onError,
        shouldCreateNewSourceFile,
    ) => {
        const key = normalizedPath(fileName);
        const content = sources.get(key);
        if (content !== undefined) {
            return ts.createSourceFile(
                key,
                content,
                languageVersionOrOptions,
                true,
                ts.ScriptKind.TS,
            );
        }
        return defaultGetSourceFile(
            fileName,
            languageVersionOrOptions,
            onError,
            shouldCreateNewSourceFile,
        );
    };

    return ts.createProgram({
        rootNames: [...sources.keys()],
        options: compilerOptions,
        host,
    });
}

function getSourceFileMap(program: ts.Program): Map<string, ts.SourceFile> {
    return new Map(
        program
            .getSourceFiles()
            .filter((sourceFile) =>
                sourceFile.fileName.includes(`${sep}_code_slicing_eval${sep}`),
            )
            .map((sourceFile) => [
                normalizedPath(sourceFile.fileName),
                sourceFile,
            ]),
    );
}

function topLevelStatement(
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

function getFunctionCandidates(
    sourceFiles: Map<string, ts.SourceFile>,
): FunctionCandidate[] {
    const candidates: FunctionCandidate[] = [];
    for (const [fileName, sourceFile] of sourceFiles) {
        for (const statement of sourceFile.statements) {
            if (!ts.isFunctionDeclaration(statement) || !statement.name) {
                continue;
            }
            const text = sourceFile.text.slice(
                statement.getFullStart(),
                statement.end,
            );
            const symbol = statement.name.text;
            candidates.push({
                symbol,
                fileName,
                statement,
                sourceFile,
                terms: tokenizeWords(`${symbol}\n${text}`),
            });
        }
        for (const statement of sourceFile.statements) {
            if (!ts.isClassDeclaration(statement) || !statement.name) continue;
            for (const member of statement.members) {
                if (
                    !ts.isMethodDeclaration(member) ||
                    !member.name ||
                    (!ts.isIdentifier(member.name) &&
                        !ts.isStringLiteral(member.name))
                ) {
                    continue;
                }
                const symbol = `${statement.name.text}.${member.name.text}`;
                const text = sourceFile.text.slice(
                    member.getFullStart(),
                    member.end,
                );
                candidates.push({
                    symbol,
                    fileName,
                    statement: member,
                    parentClass: statement,
                    sourceFile,
                    terms: tokenizeWords(`${symbol}\n${text}`),
                });
            }
        }
    }
    return candidates;
}

function selectTarget(
    task: string,
    candidates: FunctionCandidate[],
): LexicalSelection {
    const queryTerms = tokenizeWords(task);
    const ranked = candidates
        .map((candidate) => {
            const matchedTerms = [...queryTerms]
                .filter((term) => candidate.terms.has(term))
                .sort();
            return {
                candidate,
                score:
                    queryTerms.size === 0
                        ? 0
                        : matchedTerms.length / queryTerms.size,
                matchedTerms,
            };
        })
        .sort(
            (left, right) =>
                right.score - left.score ||
                left.candidate.fileName.localeCompare(right.candidate.fileName) ||
                left.candidate.symbol.localeCompare(right.candidate.symbol),
        );
    const first = ranked[0];
    const second = ranked[1];
    const bestScore = first?.score ?? 0;
    const scoreMargin = bestScore - (second?.score ?? 0);
    const rankedCandidates = ranked.slice(0, 5).map((item) => ({
        symbol: item.candidate.symbol,
        fileName: relative(process.cwd(), item.candidate.fileName),
        score: Math.round(item.score * 10000) / 10000,
        matchedTerms: item.matchedTerms,
    }));

    if (!first || bestScore < MINIMUM_QUERY_COVERAGE) {
        return {
            candidate: null,
            decision: {
                selectedSymbol: null,
                reason: "below-threshold",
                bestScore: Math.round(bestScore * 10000) / 10000,
                scoreMargin: Math.round(scoreMargin * 10000) / 10000,
                rankedCandidates,
            },
        };
    }
    if (second && scoreMargin < MINIMUM_SCORE_MARGIN) {
        return {
            candidate: null,
            decision: {
                selectedSymbol: null,
                reason: "ambiguous",
                bestScore: Math.round(bestScore * 10000) / 10000,
                scoreMargin: Math.round(scoreMargin * 10000) / 10000,
                rankedCandidates,
            },
        };
    }
    return {
        candidate: first.candidate,
        decision: {
            selectedSymbol: first.candidate.symbol,
            reason: "selected",
            bestScore: Math.round(bestScore * 10000) / 10000,
            scoreMargin: Math.round(scoreMargin * 10000) / 10000,
            rankedCandidates,
        },
    };
}

function declarationClosure(
    root: FunctionCandidate,
    program: ts.Program,
    sourceFiles: Map<string, ts.SourceFile>,
): Map<string, Set<ts.Statement>> {
    const checker = program.getTypeChecker();
    const selected = new Map<string, Set<ts.Statement>>();
    const pending: ts.Statement[] = [];

    const include = (statement: ts.Statement) => {
        const sourceFile = statement.getSourceFile();
        const fileName = normalizedPath(sourceFile.fileName);
        if (!sourceFiles.has(fileName)) return;
        let statements = selected.get(fileName);
        if (!statements) {
            statements = new Set();
            selected.set(fileName, statements);
        }
        if (statements.has(statement)) return;
        statements.add(statement);
        pending.push(statement);
    };

    const rootStatement =
        root.parentClass ??
        (ts.isFunctionDeclaration(root.statement) ? root.statement : null);
    if (!rootStatement) {
        throw new Error(`Could not find a top-level declaration for "${root.symbol}"`);
    }
    include(rootStatement);
    while (pending.length > 0) {
        const statement = pending.pop();
        if (!statement || ts.isImportDeclaration(statement)) continue;

        const visit = (node: ts.Node): void => {
            if (ts.isIdentifier(node)) {
                const symbol = checker.getSymbolAtLocation(node);
                if (symbol) {
                    const symbols = [symbol];
                    if ((symbol.flags & ts.SymbolFlags.Alias) !== 0) {
                        const aliased = checker.getAliasedSymbol(symbol);
                        if (aliased !== symbol) symbols.push(aliased);
                    }
                    for (const candidateSymbol of symbols) {
                        for (const declaration of candidateSymbol.declarations ?? []) {
                            const sourceFile = declaration.getSourceFile();
                            if (!sourceFiles.has(normalizedPath(sourceFile.fileName))) {
                                continue;
                            }
                            const dependency = topLevelStatement(
                                declaration,
                                sourceFile,
                            );
                            if (dependency) include(dependency);
                        }
                    }
                }
            }
            node.forEachChild(visit);
        };
        visit(statement);
    }
    return selected;
}

function selectedSourceMap(
    selected: Map<string, Set<ts.Statement>>,
): Map<string, string> {
    const output = new Map<string, string>();
    for (const [fileName, statements] of selected) {
        const sourceFile = statements.values().next().value?.getSourceFile();
        if (!sourceFile) continue;
        const selectedStatements = sourceFile.statements.filter((statement) =>
            statements.has(statement),
        );
        const content = selectedStatements
            .map((statement) =>
                sourceFile.text
                    .slice(statement.getFullStart(), statement.end)
                    .trim(),
            )
            .filter(Boolean)
            .join("\n\n");
        output.set(fileName, content);
    }
    return output;
}

function unresolvedDependencies(
    selected: Map<string, Set<ts.Statement>>,
    program: ts.Program,
    sourceFiles: Map<string, ts.SourceFile>,
): string[] {
    const checker = program.getTypeChecker();
    const unresolved = new Set<string>();
    for (const [fileName, statements] of selected) {
        const sourceFile = sourceFiles.get(fileName);
        if (!sourceFile) continue;
        const visitStatement = (statement: ts.Statement) => {
            if (ts.isImportDeclaration(statement)) return;
            const visit = (node: ts.Node): void => {
                if (ts.isIdentifier(node)) {
                    const symbol = checker.getSymbolAtLocation(node);
                    if (symbol) {
                        const symbols = [symbol];
                        if ((symbol.flags & ts.SymbolFlags.Alias) !== 0) {
                            const aliased = checker.getAliasedSymbol(symbol);
                            if (aliased !== symbol) symbols.push(aliased);
                        }
                        for (const candidateSymbol of symbols) {
                            for (const declaration of candidateSymbol.declarations ?? []) {
                                const declarationFile = declaration.getSourceFile();
                                const declarationFileName = normalizedPath(
                                    declarationFile.fileName,
                                );
                                if (!sourceFiles.has(declarationFileName)) continue;
                                const dependency = topLevelStatement(
                                    declaration,
                                    declarationFile,
                                );
                                if (
                                    dependency &&
                                    !selected
                                        .get(declarationFileName)
                                        ?.has(dependency)
                                ) {
                                    for (const name of statementNames(
                                        dependency,
                                        declarationFile,
                                    )) {
                                        unresolved.add(name);
                                    }
                                }
                            }
                        }
                    }
                }
                node.forEachChild(visit);
            };
            visit(statement);
        };
        for (const statement of statements) visitStatement(statement);
    }
    return [...unresolved].sort();
}

function isClosedObjectLookup(
    expression: ts.Expression,
    checker: ts.TypeChecker,
    selected: Map<string, Set<ts.Statement>>,
    sourceFiles: Map<string, ts.SourceFile>,
): boolean {
    const symbol = checker.getSymbolAtLocation(expression);
    if (!symbol) return false;
    const symbols = [symbol];
    if ((symbol.flags & ts.SymbolFlags.Alias) !== 0) {
        const aliased = checker.getAliasedSymbol(symbol);
        if (aliased !== symbol) symbols.push(aliased);
    }

    return symbols.some((candidateSymbol) =>
        (candidateSymbol.declarations ?? []).some((declaration) => {
            const sourceFile = declaration.getSourceFile();
            const fileName = normalizedPath(sourceFile.fileName);
            if (!sourceFiles.has(fileName)) return false;
            const statement = topLevelStatement(declaration, sourceFile);
            if (!statement || !selected.get(fileName)?.has(statement)) {
                return false;
            }
            if (!ts.isVariableDeclaration(declaration)) return false;
            const variableStatement = topLevelStatement(
                declaration,
                sourceFile,
            );
            return (
                variableStatement !== null &&
                ts.isVariableStatement(variableStatement) &&
                (variableStatement.declarationList.flags &
                    ts.NodeFlags.Const) !==
                    0 &&
                declaration.initializer !== undefined &&
                ts.isObjectLiteralExpression(declaration.initializer)
            );
        }),
    );
}

function hasDynamicBehavior(
    selected: Map<string, Set<ts.Statement>>,
    program: ts.Program,
    sourceFiles: Map<string, ts.SourceFile>,
): boolean {
    const checker = program.getTypeChecker();
    for (const statements of selected.values()) {
        for (const statement of statements) {
            let dynamic = false;
            const visit = (node: ts.Node): void => {
                if (
                    ts.isElementAccessExpression(node) &&
                    node.argumentExpression &&
                    !ts.isStringLiteralLike(node.argumentExpression) &&
                    !ts.isNumericLiteral(node.argumentExpression) &&
                    !isClosedObjectLookup(
                        node.expression,
                        checker,
                        selected,
                        sourceFiles,
                    )
                ) {
                    dynamic = true;
                }
                if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
                    const expression = node.expression.getText();
                    if (
                        expression === "eval" ||
                        expression === "Function" ||
                        expression === "Reflect.get" ||
                        expression === "Object.getOwnPropertyNames"
                    ) {
                        dynamic = true;
                    }
                }
                node.forEachChild(visit);
            };
            visit(statement);
            if (dynamic) return true;
        }
    }
    return false;
}

function hasTopLevelSideEffects(
    selected: Map<string, Set<ts.Statement>>,
    sourceFiles: Map<string, ts.SourceFile>,
): boolean {
    for (const fileName of selected.keys()) {
        const sourceFile = sourceFiles.get(fileName);
        if (!sourceFile) continue;
        for (const statement of sourceFile.statements) {
            if (
                ts.isImportDeclaration(statement) &&
                !selected.get(fileName)?.has(statement) &&
                !statement.importClause?.isTypeOnly
            ) {
                return true;
            }
            if (
                ts.isExpressionStatement(statement) &&
                !ts.isStringLiteral(statement.expression)
            ) {
                return true;
            }
            if (
                !selected.get(fileName)?.has(statement) &&
                ts.isVariableStatement(statement)
            ) {
                for (const declaration of statement.declarationList.declarations) {
                    if (!declaration.initializer) continue;
                    let effectful = false;
                    const visit = (node: ts.Node): void => {
                        if (
                            ts.isCallExpression(node) ||
                            ts.isNewExpression(node) ||
                            ts.isAwaitExpression(node) ||
                            ts.isYieldExpression(node)
                        ) {
                            effectful = true;
                        }
                        node.forEachChild(visit);
                    };
                    visit(declaration.initializer);
                    if (effectful) return true;
                }
            }
            if (
                !selected.get(fileName)?.has(statement) &&
                ts.isClassDeclaration(statement) &&
                statement.members.some(ts.isClassStaticBlockDeclaration)
            ) {
                return true;
            }
        }
    }
    return false;
}

function getCompilationDiagnostics(program: ts.Program): DiagnosticResult[] {
    const fixtureFiles = new Set(
        program
            .getSourceFiles()
            .filter((sourceFile) =>
                sourceFile.fileName.includes(`${sep}_code_slicing_eval${sep}`),
            )
            .map((sourceFile) => normalizedPath(sourceFile.fileName)),
    );
    return [
        ...program.getOptionsDiagnostics(),
        ...program.getSyntacticDiagnostics(),
        ...program.getSemanticDiagnostics(),
    ]
        .filter(
            (diagnostic) =>
                diagnostic.file &&
                fixtureFiles.has(normalizedPath(diagnostic.file.fileName)),
        )
        .map((diagnostic) => ({
            fileName: relative(process.cwd(), diagnostic.file!.fileName),
            code: diagnostic.code,
            category: ts.DiagnosticCategory[diagnostic.category],
            message: ts.flattenDiagnosticMessageText(
                diagnostic.messageText,
                "\n",
            ),
        }));
}

function namesForSelection(
    selected: Map<string, Set<ts.Statement>>,
    sourceFiles: Map<string, ts.SourceFile>,
): string[] {
    const names = new Set<string>();
    for (const [fileName, statements] of selected) {
        const sourceFile = sourceFiles.get(fileName);
        if (!sourceFile) continue;
        for (const statement of statements) {
            for (const name of statementNames(statement, sourceFile)) {
                names.add(name);
            }
        }
    }
    return [...names].sort();
}

function promptContent(
    task: string,
    files: Array<{ path: string; content: string }>,
    instruction: string,
): string {
    return JSON.stringify({ task, instruction, files });
}

async function runScenario(
    scenario: CodeSlicingScenario,
    includeOllamaCounts: boolean,
): Promise<ScenarioResult> {
    for (const expectedTarget of scenario.expectedTargets) {
        const targetParts = expectedTarget.split(".");
        if (
            targetParts.some((targetPart) =>
                new RegExp(
                    `\\b${targetPart.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
                    "i",
                ).test(scenario.task),
            )
        ) {
            throw new Error(
                `Scenario "${scenario.id}" leaks target symbol "${expectedTarget}" into its task`,
            );
        }
    }

    const originalSources = sourceMap(scenario.files, scenario.id);
    const originalProgram = createVirtualProgram(originalSources);
    const originalSourceFiles = getSourceFileMap(originalProgram);
    const candidates = getFunctionCandidates(originalSourceFiles);
    const retrieval = selectTarget(scenario.task, candidates);
    let selected = new Map<string, Set<ts.Statement>>();
    let fallbackReason: ScenarioResult["fallbackReason"] = null;

    if (!retrieval.candidate) {
        fallbackReason =
            retrieval.decision.reason === "ambiguous"
                ? "selection-ambiguous"
                : "selection-below-threshold";
    } else {
        selected = declarationClosure(
            retrieval.candidate,
            originalProgram,
            originalSourceFiles,
        );
        if (unresolvedDependencies(selected, originalProgram, originalSourceFiles).length > 0) {
            fallbackReason = "unresolved-dependency";
        } else if (
            hasDynamicBehavior(selected, originalProgram, originalSourceFiles)
        ) {
            fallbackReason = "dynamic-access";
        } else if (hasTopLevelSideEffects(selected, originalSourceFiles)) {
            fallbackReason = "top-level-side-effect";
        }
    }

    const slices =
        fallbackReason === null ? selectedSourceMap(selected) : new Map<string, string>();
    const candidateIsSlice = fallbackReason === null;
    const candidateSources = candidateIsSlice ? slices : originalSources;
    const baselineFiles = scenario.files.map((file) => ({
        path: file.path,
        content: file.content,
    }));
    const candidateFiles = [...candidateSources.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([fileName, content]) => ({
            path: relative(
                normalizedPath(join("tests/_code_slicing_eval", scenario.id)),
                fileName,
            ),
            content,
        }));
    const baselinePrompt = promptContent(
        scenario.task,
        baselineFiles,
        "Use the supplied complete source files to answer the task.",
    );
    const candidatePrompt = candidateIsSlice
        ? promptContent(
              scenario.task,
              candidateFiles,
              "Use these dependency-selected source declarations; omitted declarations are not present.",
          )
        : baselinePrompt;
    const candidateProgram = createVirtualProgram(candidateSources);
    const baselineDiagnostics = getCompilationDiagnostics(originalProgram);
    const candidateDiagnostics = getCompilationDiagnostics(candidateProgram);
    const includedNames = new Set(
        candidateIsSlice
            ? namesForSelection(selected, originalSourceFiles)
            : namesForSelection(
                  new Map(
                      [...originalSourceFiles].map(([fileName, sourceFile]) => [
                          fileName,
                          new Set(sourceFile.statements),
                      ]),
                  ),
                  originalSourceFiles,
              ),
    );
    const missingExpectedDeclarations = scenario.expectedDeclarations.filter(
        (name) => !includedNames.has(name),
    );
    const candidateCode = [...candidateSources.values()].join("\n");
    const missingRequiredSymbols = scenario.requiredSymbols.filter(
        (symbol) => !includedNames.has(symbol),
    );
    const missingRequiredFacts = scenario.requiredFacts.filter(
        (fact) => !candidateCode.includes(fact),
    );
    const selectedRootIsExpected =
        scenario.expectedTargets.length === 0
            ? retrieval.candidate === null
            : scenario.expectedTargets.includes(
                  retrieval.candidate?.symbol ?? "",
              );
    const baselineO200kTokens = tokenEstimate(baselinePrompt);
    const candidateO200kTokens = tokenEstimate(candidatePrompt);
    const baselineOllamaTokens = includeOllamaCounts
        ? await ollamaTokenCount(baselinePrompt)
        : null;
    const candidateOllamaTokens = includeOllamaCounts
        ? candidatePrompt === baselinePrompt
            ? baselineOllamaTokens
            : await ollamaTokenCount(candidatePrompt)
        : null;
    const result: ScenarioResult = {
        id: scenario.id,
        control: scenario.control,
        task: scenario.task,
        expectedTargets: scenario.expectedTargets,
        selection: retrieval.decision,
        selectedRootIsExpected,
        candidateMode: candidateIsSlice
            ? "dependency-slice"
            : "unchanged-fallback",
        fallbackReason,
        fullSourceFileCount: originalSources.size,
        slicedSourceFileCount: candidateSources.size,
        selectedDeclarations: namesForSelection(
            candidateIsSlice
                ? selected
                : new Map(
                      [...originalSourceFiles].map(([fileName, sourceFile]) => [
                          fileName,
                          new Set(sourceFile.statements),
                      ]),
                  ),
            originalSourceFiles,
        ),
        expectedDeclarations: scenario.expectedDeclarations,
        missingExpectedDeclarations,
        requiredSymbols: scenario.requiredSymbols,
        missingRequiredSymbols,
        requiredFacts: scenario.requiredFacts,
        missingRequiredFacts,
        fallbackUnchanged: !candidateIsSlice && candidatePrompt === baselinePrompt,
        baselinePromptBytes: Buffer.byteLength(baselinePrompt, "utf8"),
        candidatePromptBytes: Buffer.byteLength(candidatePrompt, "utf8"),
        baselineO200kTokens,
        candidateO200kTokens,
        baselineOllamaTokens,
        candidateOllamaTokens,
        o200kTokensSaved: baselineO200kTokens - candidateO200kTokens,
        reductionPercent:
            baselineO200kTokens === 0
                ? 0
                : Math.round(
                      ((baselineO200kTokens - candidateO200kTokens) /
                          baselineO200kTokens) *
                          10000,
                  ) / 100,
        baselineDiagnostics,
        candidateDiagnostics,
    };
    return result;
}

const blindMode = process.argv.includes("--blind");
const includeOllamaCounts =
    blindMode && !process.argv.includes("--skip-ollama");
const activeScenarios = blindMode
    ? codeSlicingBlindScenarios
    : codeSlicingFollowupScenarios;
const results: ScenarioResult[] = [];
for (const scenario of activeScenarios) {
    const result = await runScenario(scenario, includeOllamaCounts);
    results.push(result);
    if (includeOllamaCounts) {
        console.log(
            JSON.stringify({
                scenario: result.id,
                baselineOllamaTokens: result.baselineOllamaTokens,
                candidateOllamaTokens: result.candidateOllamaTokens,
            }),
        );
    }
}
const expectedPositiveTargets = results.flatMap((result) =>
    result.expectedTargets.map((symbol) => ({ id: result.id, symbol })),
);
const truePositiveCount = results.reduce(
    (total, result) =>
        total +
        (result.selection.selectedSymbol &&
        result.expectedTargets.includes(result.selection.selectedSymbol)
            ? 1
            : 0),
    0,
);
const falsePositiveCount = results.reduce(
    (total, result) =>
        total +
        (result.selection.selectedSymbol &&
        !result.expectedTargets.includes(result.selection.selectedSymbol)
            ? 1
            : 0),
    0,
);
const falseNegativeCount = expectedPositiveTargets.length - truePositiveCount;
const totalBaselineO200kTokens = results.reduce(
    (total, result) => total + result.baselineO200kTokens,
    0,
);
const totalCandidateO200kTokens = results.reduce(
    (total, result) => total + result.candidateO200kTokens,
    0,
);
const summary = {
    scenarioCount: results.length,
    positiveTargetCount: expectedPositiveTargets.length,
    truePositiveCount,
    falsePositiveCount,
    falseNegativeCount,
    targetSelectionPrecision:
        truePositiveCount + falsePositiveCount === 0
            ? null
            : Math.round(
                  (truePositiveCount /
                      (truePositiveCount + falsePositiveCount)) *
                      10000,
              ) / 10000,
    targetSelectionRecall:
        expectedPositiveTargets.length === 0
            ? null
            : Math.round(
                  (truePositiveCount / expectedPositiveTargets.length) * 10000,
              ) / 10000,
    expectedAbstentionCount: results.filter(
        (result) => result.expectedTargets.length === 0,
    ).length,
    correctAbstentionCount: results.filter(
        (result) =>
            result.expectedTargets.length === 0 &&
            result.selection.selectedSymbol === null,
    ).length,
    unchangedFallbackCount: results.filter(
        (result) => result.candidateMode === "unchanged-fallback",
    ).length,
    fallbackIntegrityFailureCount: results.filter(
        (result) =>
            result.candidateMode === "unchanged-fallback" &&
            !result.fallbackUnchanged,
    ).length,
    fallbackPolicyFailureCount: results.filter((result) => {
        const scenario = activeScenarios.find(
            (candidate) => candidate.id === result.id,
        );
        if (scenario?.expectedCandidateMode === "either") return false;
        if (scenario?.expectedCandidateMode) {
            return result.candidateMode !== scenario.expectedCandidateMode;
        }
        switch (result.control) {
            case "positive":
                return result.candidateMode !== "dependency-slice";
            case "ambiguous":
                return (
                    result.candidateMode !== "unchanged-fallback" ||
                    result.fallbackReason !== "selection-ambiguous"
                );
            case "no-match":
                return (
                    result.candidateMode !== "unchanged-fallback" ||
                    result.fallbackReason !== "selection-below-threshold"
                );
            case "dynamic-access":
                return (
                    result.candidateMode !== "unchanged-fallback" ||
                    result.fallbackReason !== "dynamic-access"
                );
            case "top-level-side-effect":
                return (
                    result.candidateMode !== "unchanged-fallback" ||
                    result.fallbackReason !== "top-level-side-effect"
                );
        }
    }).length,
    totalBaselineO200kTokens,
    totalCandidateO200kTokens,
    ...(includeOllamaCounts
        ? {
              ollamaModel: OLLAMA_MODEL,
              totalBaselineOllamaTokens: results.reduce(
                  (total, result) => total + (result.baselineOllamaTokens ?? 0),
                  0,
              ),
              totalCandidateOllamaTokens: results.reduce(
                  (total, result) => total + (result.candidateOllamaTokens ?? 0),
                  0,
              ),
              ollamaTokensSaved:
                  results.reduce(
                      (total, result) =>
                          total + (result.baselineOllamaTokens ?? 0),
                      0,
                  ) -
                  results.reduce(
                      (total, result) =>
                          total + (result.candidateOllamaTokens ?? 0),
                      0,
                  ),
          }
        : {}),
    o200kTokensSaved: totalBaselineO200kTokens - totalCandidateO200kTokens,
    reductionPercent:
        totalBaselineO200kTokens === 0
            ? 0
            : Math.round(
                  ((totalBaselineO200kTokens - totalCandidateO200kTokens) /
                      totalBaselineO200kTokens) *
                      10000,
              ) / 100,
    expectedDeclarationMissCount: results.reduce(
        (total, result) => total + result.missingExpectedDeclarations.length,
        0,
    ),
    requiredSymbolMissCount: results.reduce(
        (total, result) => total + result.missingRequiredSymbols.length,
        0,
    ),
    requiredFactMissCount: results.reduce(
        (total, result) => total + result.missingRequiredFacts.length,
        0,
    ),
    baselineCompileFailureCount: results.filter(
        (result) => result.baselineDiagnostics.length > 0,
    ).length,
    candidateCompileFailureCount: results.filter(
        (result) => result.candidateDiagnostics.length > 0,
    ).length,
};
const report = {
    experiment: blindMode
        ? "blind-real-repository-code-slicing-v1"
        : "natural-language-multifile-code-slicing-v1",
    scope: blindMode
        ? "real repository TypeScript source; local-only Ollama gpt-oss:20b prompt counts; no CCR integration"
        : "offline TypeScript fixtures; no source sent to an API and no CCR integration",
    targetSelector: {
        method: "local lexical query-term coverage over top-level function and class-method names, comments, and source",
        minimumQueryCoverage: MINIMUM_QUERY_COVERAGE,
        minimumBestVersusRunnerUpMargin: MINIMUM_SCORE_MARGIN,
        note: "Task text omits expected target identifiers; a retrieval baseline, not a semantic understanding claim.",
    },
    dependencyClosure:
        "TypeScript checker resolves referenced declarations and imported aliases across the supplied source graph; methods retain their entire containing class. Dynamic access outside included const object literals, reflection, unresolved dependencies, unselected runtime imports, and top-level executable statements force unchanged fallback.",
    tokenCounter: {
        tokenizer: "OpenAI o200k_base",
        package: "js-tiktoken@1.0.21",
        scope: "complete JSON task/context content; excludes API message framing",
        localOnly: true,
    },
    ...(includeOllamaCounts
        ? {
              ollamaTokenCounter: {
                  model: OLLAMA_MODEL,
                  endpoint: OLLAMA_CHAT_URL,
                  method: "Ollama /api/chat prompt_eval_count; one user message, num_predict=1",
                  scope: "Uses the installed model's chat template for one user message; no application-specific system prompt or tool schema is supplied.",
                  localOnly: true,
                  failurePolicy:
                      "Missing/unavailable local model or API errors fail the run; no tokenizer estimate fallback.",
              },
          }
        : {}),
    limitations: blindMode
        ? [
              "The labeled tasks are authored repository scenarios, not held-out production traffic; lexical overlap may overstate generalization.",
              "Class-method retrieval is evaluated, but slicing retains the complete containing class rather than individual members.",
              "Prompt counts do not measure semantic answer quality; Ollama counts are model-specific and not provider billing estimates.",
          ]
        : [
              "The corpus is small and purpose-built; lexical overlap with comments may overstate performance on unseen requests.",
              "Function-level selection does not cover class methods or runtime semantic answer quality.",
          ],
    summary,
    scenarios: results,
};
const outputPath =
    (blindMode
        ? process.env.SMAGE_CODE_SLICING_BLIND_OUTPUT
        : process.env.SMAGE_CODE_SLICING_FOLLOWUP_OUTPUT) ??
    (blindMode
        ? "docs/benchmarks/code_slicing_blind.json"
        : "docs/benchmarks/code_slicing_followup.json");
const outputFile = isAbsolute(outputPath)
    ? outputPath
    : join(process.cwd(), outputPath);
mkdirSync(dirname(outputFile), { recursive: true });
writeFileSync(outputFile, `${JSON.stringify(report, null, 2)}\n`, "utf8");

console.log(JSON.stringify({ outputFile, ...summary }, null, 2));
if (
    summary.expectedDeclarationMissCount > 0 ||
    summary.requiredSymbolMissCount > 0 ||
    summary.requiredFactMissCount > 0 ||
    summary.baselineCompileFailureCount > 0 ||
    summary.candidateCompileFailureCount > 0 ||
    summary.fallbackIntegrityFailureCount > 0 ||
    summary.fallbackPolicyFailureCount > 0
) {
    throw new Error(
        `Code-slicing ${blindMode ? "blind" : "follow-up"} evaluation failed retention, fallback, or compile checks`,
    );
}

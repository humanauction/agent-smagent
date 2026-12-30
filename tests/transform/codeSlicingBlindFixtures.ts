import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import ts from "typescript";
import type {
    CodeSlicingScenario,
    CodeSlicingSourceFile,
} from "./codeSlicingFollowupFixtures.js";

const repositoryRoot = resolve(process.cwd());
const configPath = resolve(repositoryRoot, "tsconfig.json");
const configResult = ts.readConfigFile(configPath, ts.sys.readFile);
if (configResult.error) {
    throw new Error(
        ts.flattenDiagnosticMessageText(configResult.error.messageText, "\n"),
    );
}
const projectOptions = ts.parseJsonConfigFileContent(
    configResult.config,
    ts.sys,
    repositoryRoot,
    {},
    configPath,
).options;

function isWithinRepository(path: string): boolean {
    const relativePath = relative(repositoryRoot, path);
    return (
        relativePath !== "" &&
        relativePath !== ".." &&
        !relativePath.startsWith(`..${sep}`) &&
        !isAbsolute(relativePath)
    );
}

function loadRepositorySources(entryPaths: string[]): CodeSlicingSourceFile[] {
    const pending = entryPaths.map((filePath) =>
        resolve(repositoryRoot, filePath),
    );
    const sources = new Map<string, string>();

    while (pending.length > 0) {
        const fileName = pending.pop();
        if (!fileName || sources.has(fileName)) continue;
        if (!isWithinRepository(fileName)) {
            throw new Error(`Source path escapes repository: ${fileName}`);
        }

        const content = readFileSync(fileName, "utf8");
        sources.set(fileName, content);
        const sourceFile = ts.createSourceFile(
            fileName,
            content,
            ts.ScriptTarget.Latest,
            true,
        );
        const moduleSpecifiers: string[] = [];
        for (const statement of sourceFile.statements) {
            if (
                (ts.isImportDeclaration(statement) ||
                    ts.isExportDeclaration(statement)) &&
                statement.moduleSpecifier &&
                ts.isStringLiteral(statement.moduleSpecifier)
            ) {
                moduleSpecifiers.push(statement.moduleSpecifier.text);
            }
        }

        for (const specifier of moduleSpecifiers) {
            const resolvedModule = ts.resolveModuleName(
                specifier,
                fileName,
                projectOptions,
                ts.sys,
            ).resolvedModule;
            const resolvedFile = resolvedModule?.resolvedFileName;
            if (
                resolvedFile &&
                isWithinRepository(resolvedFile) &&
                /\.(?:[cm]?tsx?|d\.ts)$/i.test(resolvedFile) &&
                !resolvedFile.includes(`${sep}node_modules${sep}`)
            ) {
                pending.push(resolve(resolvedFile));
            }
        }
    }

    return [...sources.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([fileName, content]) => ({
            path: relative(repositoryRoot, fileName).split(sep).join("/"),
            content,
        }));
}

function repositoryScenario(
    id: string,
    task: string,
    filePath: string,
    expectedTarget: string,
    expectedDeclarations: string[],
    requiredSymbols: string[],
    requiredFacts: string[],
): CodeSlicingScenario {
    return {
        id,
        task,
        files: loadRepositorySources([filePath]),
        control: "positive",
        expectedCandidateMode: "either",
        expectedTargets: [expectedTarget],
        expectedDeclarations,
        requiredSymbols,
        requiredFacts,
    };
}

function repositoryControlScenario(
    id: string,
    task: string,
    filePath: string,
    control: "ambiguous" | "no-match",
): CodeSlicingScenario {
    return {
        id,
        task,
        files: loadRepositorySources([filePath]),
        control,
        expectedTargets: [],
        expectedDeclarations: [],
        requiredSymbols: [],
        requiredFacts: [],
    };
}

export const codeSlicingBlindScenarios: CodeSlicingScenario[] = [
    repositoryScenario(
        "repo-session-cache-path",
        "Choose the configured session-cache directory, using the operating system temporary folder when no override is set.",
        "ha_core/cache/sessionStore.ts",
        "defaultSessionStorePath",
        ["defaultSessionStorePath"],
        ["defaultSessionStorePath"],
        [
            "process.env.SMAGE_CACHE_DIR",
            'join(tmpdir(), "smage-sessions")',
        ],
    ),
    repositoryScenario(
        "repo-session-recovery",
        "Recover a corrupt persisted session record from its backup snapshot, then rewrite the primary record after recovery.",
        "ha_core/cache/sessionStore.ts",
        "FileSessionStore.read",
        ["FileSessionStore", "SessionStoreError"],
        ["FileSessionStore", "SessionStoreError"],
        [
            "const backup = this.backupPath(session);",
            "const recovered = this.readFile(backup, session);",
            "this.write(recovered);",
        ],
    ),
    repositoryScenario(
        "repo-session-continue",
        "Continue an existing active session, reject expired or deleted records, or create a fresh record with a new expiry.",
        "ha_core/cache/sessionStore.ts",
        "FileSessionStore.resume",
        ["FileSessionStore", "SessionRecord", "SessionStoreError"],
        ["FileSessionStore", "SessionRecord", "SessionStoreError"],
        [
            "const existing = this.inspect(session);",
            "Cannot resume ${existing.status} session",
            "expiresAt: now + ttlMs",
        ],
    ),
    repositoryScenario(
        "repo-session-history",
        "Append an entry to the persisted session history and refresh the record's update timestamp.",
        "ha_core/cache/sessionStore.ts",
        "FileSessionStore.appendHistory",
        ["FileSessionStore", "SessionRecord"],
        ["FileSessionStore", "SessionRecord"],
        [
            "record.history.push(clone(entry));",
            "record.updatedAt = Date.now();",
        ],
    ),
    repositoryScenario(
        "repo-provider-retry-policy",
        "Decide which provider failure categories should be retried and which should stop immediately.",
        "ha_core/call/providers/errors.ts",
        "classifyRetry",
        ["ProviderErrorType", "classifyRetry"],
        ["ProviderErrorType", "classifyRetry"],
        ['case "transport":', 'case "rate_limit":', "return false;"],
    ),
    repositoryScenario(
        "repo-provider-error-record",
        "Build a consistent provider failure record with retry delay, retry-attempt metadata, and a timeout flag.",
        "ha_core/call/providers/errors.ts",
        "providerError",
        ["ProviderErrorType", "ProviderError", "providerError", "classifyRetry"],
        ["ProviderError", "providerError", "classifyRetry"],
        [
            "retryDelay: classifyRetry(type) ? 250 * (retryCount + 1) : undefined",
            "timeout: type === \"timeout\"",
        ],
    ),
    repositoryScenario(
        "repo-provider-error-normalize",
        "Convert thrown exceptions, text failures, or unknown values into a consistent internal provider error.",
        "ha_core/call/providers/errors.ts",
        "normalizeError",
        ["ProviderError", "normalizeError", "providerError"],
        ["ProviderError", "normalizeError", "providerError"],
        [
            'providerError(\n            "internal",\n            provider,\n            "unknown",',
            '"Unknown error"',
        ],
    ),
    repositoryScenario(
        "repo-provider-response-shape",
        "Coerce a non-string response body to text and ensure the result always has a role and string content.",
        "ha_core/call/providers/providerNormalize.ts",
        "normalizeProviderResponse",
        ["ProviderResponse", "normalizeProviderResponse"],
        ["ProviderResponse", "normalizeProviderResponse"],
        [
            'typeof content === "string" ? content : String(content ?? "")',
            "role,",
        ],
    ),
    repositoryScenario(
        "repo-role-aliases",
        "Map provider-specific model and developer role labels onto the internal assistant and system roles, with a safe default.",
        "ha_core/call/providers/roles.ts",
        "mapProviderRole",
        ["SMAGEMessage", "mapProviderRole"],
        ["SMAGEMessage", "mapProviderRole"],
        [
            'case "assistant_model":',
            'case "system_instruction":',
            'default:\n            return "user";',
        ],
    ),
    repositoryScenario(
        "repo-schema-factor",
        "Encode repeated same-shaped scalar JSON records as a session-scoped row packet only when the packet reduces the token estimate.",
        "ha_core/transform/schemaFactoring.ts",
        "factorJsonRecords",
        [
            "SchemaDefinition",
            "SchemaRegistryAccess",
            "FactoredJson",
            "factorJsonRecords",
            "buildDefinition",
            "makeReference",
        ],
        [
            "SchemaRegistryAccess",
            "factorJsonRecords",
            "buildDefinition",
            "makeReference",
            "estimateSchemaTokens",
        ],
        [
            "if (!Array.isArray(parsed)) return null;",
            "if (estimatedTokensAfter >= estimatedTokensBefore) return null;",
            "registryAccess.write(session, registry);",
        ],
    ),
    repositoryScenario(
        "repo-session-record-expiry",
        "Read a persisted session record and mark it expired when its deadline has passed, clearing its schema registry.",
        "ha_core/cache/sessionStore.ts",
        "FileSessionStore.get",
        ["FileSessionStore", "SessionRecord"],
        ["FileSessionStore", "SessionRecord"],
        [
            "record.expiresAt <= Date.now()",
            'record.status = "expired";',
            "record.schemaRegistry = {};",
        ],
    ),
    repositoryScenario(
        "repo-session-inspection",
        "Examine a session record's current status, marking it expired and clearing its schema registry when its deadline passes.",
        "ha_core/cache/sessionStore.ts",
        "FileSessionStore.inspect",
        ["FileSessionStore", "SessionRecord"],
        ["FileSessionStore", "SessionRecord"],
        [
            "record.expiresAt <= Date.now()",
            "record.schemaRegistry = {};",
            "return clone(record);",
        ],
    ),
    repositoryControlScenario(
        "repo-session-ambiguous-operation",
        "Review the persisted session record.",
        "ha_core/cache/sessionStore.ts",
        "ambiguous",
    ),
    repositoryControlScenario(
        "repo-session-unrelated-ui",
        "Crop a profile image into a circle and apply a dark background.",
        "ha_core/cache/sessionStore.ts",
        "no-match",
    ),
];

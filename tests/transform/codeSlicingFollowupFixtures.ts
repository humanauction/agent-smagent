export interface CodeSlicingSourceFile {
    path: string;
    content: string;
}

export type CodeSlicingControl =
    | "positive"
    | "ambiguous"
    | "no-match"
    | "dynamic-access"
    | "top-level-side-effect";

export interface CodeSlicingScenario {
    id: string;
    task: string;
    files: CodeSlicingSourceFile[];
    control: CodeSlicingControl;
    expectedCandidateMode?: "dependency-slice" | "unchanged-fallback" | "either";
    expectedTargets: string[];
    expectedDeclarations: string[];
    requiredSymbols: string[];
    requiredFacts: string[];
}

const checkoutFiles: CodeSlicingSourceFile[] = [
    {
        path: "checkout/checkout.ts",
        content: `import { applyRegionalTax, sumCart } from "./money.js";
import type { CartLine, Money } from "./money.js";
import { convertCurrency } from "./currency.js";
import type { CurrencyCode } from "./currency.js";

/** Calculate a checkout total by summing quantity-weighted lines, applying regional sales tax, and converting to the requested currency. */
export function buildCheckoutTotal(
    lines: readonly CartLine[],
    region: string,
    currency: CurrencyCode,
): Money {
    const subtotal = sumCart(lines);
    const taxedTotal = applyRegionalTax(subtotal, region);
    return convertCurrency(taxedTotal, currency);
}

/** Format a short receipt label for the cart. */
export function formatCheckoutMessage(itemCount: number): string {
    return itemCount === 1 ? "1 item" : \`\${itemCount} items\`;
}

/** Estimate how long delivery takes for a postal zone. */
export function estimateDeliveryDays(zone: string): number {
    return zone.startsWith("rural") ? 5 : 2;
}
`,
    },
    {
        path: "checkout/money.ts",
        content: `export type Money = number;

export interface CartLine {
    quantity: number;
    unitPrice: Money;
}

const REGIONAL_TAX_RATES: Record<string, number> = {
    standard: 0.08,
    reduced: 0.02,
};

/** Sum quantity-weighted cart lines into one monetary amount. */
export function sumCart(lines: readonly CartLine[]): Money {
    return lines.reduce(
        (total, line) => total + line.quantity * line.unitPrice,
        0,
    );
}

function regionalTaxRate(region: string): number {
    return REGIONAL_TAX_RATES[region] ?? REGIONAL_TAX_RATES.standard ?? 0;
}

/** Apply regional sales tax to a monetary amount. */
export function applyRegionalTax(amount: Money, region: string): Money {
    return amount * (1 + regionalTaxRate(region));
}

/** Format a monetary amount for a receipt. */
export function formatMoney(amount: Money): string {
    return amount.toFixed(2);
}
`,
    },
    {
        path: "checkout/currency.ts",
        content: `import type { Money } from "./money.js";

export type CurrencyCode = "USD" | "EUR";

const EUR_TO_USD_RATE = 1.08;

/** Convert an amount from the base currency to the requested currency. */
export function convertCurrency(
    amount: Money,
    currency: CurrencyCode,
): Money {
    return currency === "EUR" ? amount / EUR_TO_USD_RATE : amount;
}

/** Return the display symbol for a currency code. */
export function currencySymbol(currency: CurrencyCode): string {
    return currency === "EUR" ? "€" : "$";
}
`,
    },
];

const accessFiles: CodeSlicingSourceFile[] = [
    {
        path: "access/audit.ts",
        content: `import { normalizeRole, permissionsForRole } from "./policy.js";

/** Check whether a normalized account role has read permission for audit reports. */
export function canReadAuditReport(role: string): boolean {
    const normalizedRole = normalizeRole(role);
    return permissionsForRole(normalizedRole).includes("audit:read");
}

/** Check whether a normalized account role has export permission for audit reports. */
export function canExportAuditReport(role: string): boolean {
    const normalizedRole = normalizeRole(role);
    return permissionsForRole(normalizedRole).includes("audit:export");
}

/** Check whether a normalized account role can edit dashboard settings. */
export function canEditDashboard(role: string): boolean {
    const normalizedRole = normalizeRole(role);
    return permissionsForRole(normalizedRole).includes("dashboard:edit");
}
`,
    },
    {
        path: "access/policy.ts",
        content: `export type Role = "reader" | "auditor" | "editor" | "administrator";
export type Permission =
    | "audit:read"
    | "audit:export"
    | "dashboard:edit";

const ROLE_ALIASES: Record<string, Role> = {
    viewer: "reader",
    finance: "auditor",
    admin: "administrator",
};

const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
    reader: ["audit:read"],
    auditor: ["audit:read", "audit:export"],
    editor: ["dashboard:edit"],
    administrator: ["audit:read", "audit:export", "dashboard:edit"],
};

/** Normalize aliases before looking up a role's permissions. */
export function normalizeRole(role: string): Role {
    const normalized = role.toLowerCase();
    return ROLE_ALIASES[normalized] ?? (normalized as Role);
}

/** Return permissions assigned to one normalized role. */
export function permissionsForRole(role: Role): readonly Permission[] {
    return ROLE_PERMISSIONS[role] ?? [];
}

/** Format a role name for the access settings page. */
export function formatRoleLabel(role: Role): string {
    return role.replaceAll("_", " ");
}
`,
    },
];

const runtimeFiles: CodeSlicingSourceFile[] = [
    {
        path: "runtime/plugin.ts",
        content: `type PluginResult = string;
type PluginHandler = () => PluginResult;

const PLUGIN_HANDLERS: Record<string, PluginHandler> = {
    health: () => "ok",
    version: () => "v1",
};

/** Dispatch to a plugin chosen by a runtime-provided string key. */
export function dispatchByRuntimeName(name: string): PluginResult {
    const handler = Reflect.get(PLUGIN_HANDLERS, name) as
        | PluginHandler
        | undefined;
    return handler ? handler() : "not-found";
}

/** Format a stable plugin version for display. */
export function formatPluginVersion(version: string): string {
    return \`plugin-\${version}\`;
}
`,
    },
    {
        path: "runtime/searchWorker.ts",
        content: `const startedWorkers: string[] = [];

/** Start the background search index worker during module initialization. */
export function startSearchIndexer(): void {
    startedWorkers.push("search-index");
}

/** Run module initialization so the search worker is registered at startup. */
startSearchIndexer();

/** Report the names of workers already started. */
export function startedWorkerNames(): string[] {
    return [...startedWorkers];
}
`,
    },
];

export const codeSlicingFollowupScenarios: CodeSlicingScenario[] = [
    {
        id: "checkout-total",
        task: "Calculate the checkout total by summing quantity-weighted lines, applying regional sales tax, then converting to the requested currency.",
        files: checkoutFiles,
        control: "positive",
        expectedTargets: ["buildCheckoutTotal"],
        expectedDeclarations: [
            "buildCheckoutTotal",
            "CartLine",
            "Money",
            "sumCart",
            "REGIONAL_TAX_RATES",
            "regionalTaxRate",
            "applyRegionalTax",
            "CurrencyCode",
            "EUR_TO_USD_RATE",
            "convertCurrency",
        ],
        requiredSymbols: [
            "buildCheckoutTotal",
            "sumCart",
            "applyRegionalTax",
            "convertCurrency",
            "CartLine",
            "CurrencyCode",
        ],
        requiredFacts: [
            "const subtotal = sumCart(lines);",
            "const taxedTotal = applyRegionalTax(subtotal, region);",
            "return convertCurrency(taxedTotal, currency);",
        ],
    },
    {
        id: "audit-read-access",
        task: "Check whether a user's role alias is normalized before verifying permission to read audit reports.",
        files: accessFiles,
        control: "positive",
        expectedTargets: ["canReadAuditReport"],
        expectedDeclarations: [
            "canReadAuditReport",
            "normalizeRole",
            "ROLE_ALIASES",
            "Role",
            "permissionsForRole",
            "ROLE_PERMISSIONS",
            "Permission",
        ],
        requiredSymbols: [
            "canReadAuditReport",
            "normalizeRole",
            "permissionsForRole",
            "ROLE_ALIASES",
            "ROLE_PERMISSIONS",
            "Permission",
        ],
        requiredFacts: [
            'permissionsForRole(normalizedRole).includes("audit:read")',
            'viewer: "reader"',
            'reader: ["audit:read"]',
        ],
    },
    {
        id: "dashboard-edit-access",
        task: "Determine whether an editor role is allowed to change dashboard settings.",
        files: accessFiles,
        control: "positive",
        expectedTargets: ["canEditDashboard"],
        expectedDeclarations: [
            "canEditDashboard",
            "normalizeRole",
            "ROLE_ALIASES",
            "Role",
            "permissionsForRole",
            "ROLE_PERMISSIONS",
            "Permission",
        ],
        requiredSymbols: [
            "canEditDashboard",
            "normalizeRole",
            "permissionsForRole",
            "ROLE_PERMISSIONS",
        ],
        requiredFacts: [
            'permissionsForRole(normalizedRole).includes("dashboard:edit")',
            'editor: ["dashboard:edit"]',
        ],
    },
    {
        id: "ambiguous-audit-access",
        task: "Check whether a role has access to an audit report.",
        files: accessFiles,
        control: "ambiguous",
        expectedTargets: [],
        expectedDeclarations: [],
        requiredSymbols: [],
        requiredFacts: [],
    },
    {
        id: "unrelated-ui-task",
        task: "Render profile avatars with a dark color scheme and a circular crop.",
        files: checkoutFiles,
        control: "no-match",
        expectedTargets: [],
        expectedDeclarations: [],
        requiredSymbols: [],
        requiredFacts: [],
    },
    {
        id: "runtime-plugin-dispatch",
        task: "Call the plugin whose name arrives as a runtime string from the incoming request.",
        files: [runtimeFiles[0]!],
        control: "dynamic-access",
        expectedTargets: ["dispatchByRuntimeName"],
        expectedDeclarations: [
            "dispatchByRuntimeName",
            "PluginResult",
            "PluginHandler",
            "PLUGIN_HANDLERS",
        ],
        requiredSymbols: [
            "dispatchByRuntimeName",
            "PLUGIN_HANDLERS",
            "PluginHandler",
        ],
        requiredFacts: [
            "const handler = Reflect.get(PLUGIN_HANDLERS, name) as",
            'return handler ? handler() : "not-found";',
        ],
    },
    {
        id: "startup-side-effect",
        task: "Trace the background search index worker that starts automatically when its module loads.",
        files: [runtimeFiles[1]!],
        control: "top-level-side-effect",
        expectedTargets: ["startSearchIndexer"],
        expectedDeclarations: ["startSearchIndexer", "startedWorkers"],
        requiredSymbols: ["startSearchIndexer", "startedWorkers"],
        requiredFacts: [
            'startedWorkers.push("search-index");',
            "startSearchIndexer();",
        ],
    },
];

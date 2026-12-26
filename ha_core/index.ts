export * from "./providerMetadata.js";
export interface SMAGEOptions {
    ast?: boolean;
    intent?: string;
    maxAge?: number; // ms
    maxPayloadChars?: number;
    maxTokens?: number;
    model?: string;
    strategy?: "auto" | "single" | "round_robin" | "fan_out";
    baselineFreeze?: boolean;
    tierPolicy?: "baseline" | "relevanceFirst";
    schemaFactoring?: boolean;
    entityDictionary?: boolean;

    // Provider‑specific CCR shaping metadata
    provider?: string;
    depth?: number;
    cost?: number;
    quality?: number;
    reliability?: number;
}

export interface SMAGEMessage {
    role: "system" | "user" | "assistant" | "tool" | "summary";
    content: string | any;
    name?: string;
    meta?: Record<string, any>;
}

export interface SMAGECompressParams {
    messages: SMAGEMessage[];
    agent: string;
    session: string;
    options?: SMAGEOptions;
}

export function msg(m: SMAGEMessage): SMAGEMessage {
    return m;
}

export { compress } from "./compress.js";
export {
    factorJsonRecords,
    restoreFactoredJson,
} from "./transform/schemaFactoring.js";
export {
    COMPACT_ENTITY_DICTIONARY_INSTRUCTIONS,
    factorRepeatedEntities,
    factorRepeatedEntitiesCompact,
    restoreRepeatedEntities,
} from "./transform/entityDictionary.js";

export interface CodeSlicingTarget {
    fileName: string;
    task: string;
    targetSymbol: string;
    expectedDeclarations: string[];
}

export const codeSlicingTargets: CodeSlicingTarget[] = [
    {
        fileName: "ha_core/transform/relevance.ts",
        task: "Trace how relevanceScore computes keyword overlap and recency; identify the declarations needed to change that calculation.",
        targetSymbol: "relevanceScore",
        expectedDeclarations: ["extractKeywords", "relevanceScore"],
    },
    {
        fileName: "ha_core/transform/anchor.ts",
        task: "Update extractAnchor's role selection and fallback summary behavior.",
        targetSymbol: "extractAnchor",
        expectedDeclarations: ["CCRAnchor", "extractAnchor"],
    },
    {
        fileName: "ha_learn/miner.ts",
        task: "Explain how collectSamples reads cached timeline entries and handles malformed data.",
        targetSymbol: "collectSamples",
        expectedDeclarations: [
            "TimelineEntry",
            "isRecord",
            "messagesFrom",
            "sampleFromEntry",
            "collectSamples",
        ],
    },
    {
        fileName: "ha_core/transform/schemaFactoring.ts",
        task: "Trace restoreFactoredJson's validation and safe rejection of malformed or stale schema packets.",
        targetSymbol: "restoreFactoredJson",
        expectedDeclarations: [
            "JsonScalarType",
            "SchemaDefinition",
            "SchemaRegistryAccess",
            "PACKET_MARKER",
            "SCHEMA_VERSION",
            "sessionRegistry",
            "isRecord",
            "isSchemaDefinition",
            "sameSchema",
            "scalarType",
            "restoreFactoredJson",
        ],
    },
];

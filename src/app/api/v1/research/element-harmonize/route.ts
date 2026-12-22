import type Anthropic from "@anthropic-ai/sdk";
import { limit } from "@/lib/research/config";
import { withResearch } from "@/lib/research/guard";
import {
    createMessage, estimateUnits, HAIKU, holdBudget, releaseHold, SONNET, type LlmContext,
} from "@/lib/research/llm";
import { isFatalResearchError, NO_STORE, ResearchError } from "@/lib/research/responses";
import { badRequest, clippedText, objectList, requiredText, shortName, textList } from "@/lib/research/validate";
import { contentWords, preprocessMatchText, wordSetOverlap } from "@/lib/rosettaSearch";
import type { ElementHarmonizeResponse, ElementHarmonizeSite, ConstructGroup, DataElement } from "@/types";

interface IncomingSuggestion {
    shortName: string;
    title: string;
    sites?: string[];
}

interface NdaStructureResponse {
    dataElements?: DataElement[];
}

interface ElementRef {
    shortName: string;
    elementName: string;
    description: string;
    matchText: string;
    conceptLabel?: string;
}

const CONCEPT_BATCH_SIZE = 40;
const CONCEPT_MAX_TOKENS = 1024;
const CONCEPT_PROMPT_BYTES = 18_000; // instructions plus 40 elements of up to 300 characters
const NAMING_MAX_TOKENS = 8192;
const NAMING_PROMPT_BYTES = 60_000;

/** Splits a total allowance fairly: small groups keep everything, large ones share the rest. */
function fairShares(sizes: number[], perGroup: number, total: number): number[] {
    const shares = sizes.map(() => 0);
    let remaining = total;
    const order = sizes.map((_, i) => i).sort((a, b) => sizes[a] - sizes[b]);
    order.forEach((index, position) => {
        shares[index] = Math.min(sizes[index], perGroup, Math.floor(remaining / (order.length - position)));
        remaining -= shares[index];
    });
    return shares;
}

// Fields present in many instruments but NOT in ndar_subject01 — supplemental exclusion list
const SUPPLEMENTAL_ADMIN_FIELDS = new Set([
    "interview_type", "respondent", "comqother", "fneill",
    "translation_language", "visit_number",
    "data_file1", "data_file1_type", "data_file2", "data_file2_type",
]);

async function fetchStructureElements(shortName: string): Promise<DataElement[]> {
    try {
        const res = await fetch(
            `https://nda.nih.gov/api/datadictionary/datastructure/${encodeURIComponent(shortName)}`,
            { signal: AbortSignal.timeout(12000) }
        );
        if (!res.ok) return [];
        const data = await res.json() as NdaStructureResponse;
        return data.dataElements ?? [];
    } catch {
        return [];
    }
}

// --------------------------------------------------------------------------
// Union-Find for clustering matched element pairs
// --------------------------------------------------------------------------
function buildClusters(pairs: Array<{ a: ElementRef; b: ElementRef; score: number; matchSource?: "semantic" | "lexical" }>): Map<string, ElementRef[]> {
    const keyOf = (e: ElementRef) => `${e.shortName}::${e.elementName}`;
    const refMap = new Map<string, ElementRef>();
    const parent = new Map<string, string>();

    const find = (x: string): string => {
        if (parent.get(x) !== x) parent.set(x, find(parent.get(x)!));
        return parent.get(x)!;
    };

    const union = (x: string, y: string) => {
        const rx = find(x), ry = find(y);
        if (rx !== ry) parent.set(rx, ry);
    };

    for (const { a, b } of pairs) {
        const ka = keyOf(a), kb = keyOf(b);
        if (!parent.has(ka)) { parent.set(ka, ka); refMap.set(ka, a); }
        if (!parent.has(kb)) { parent.set(kb, kb); refMap.set(kb, b); }
        union(ka, kb);
    }

    // Ensure all nodes point to their root
    for (const k of parent.keys()) find(k);

    // Group by root
    const clusters = new Map<string, ElementRef[]>();
    for (const [k, root] of parent) {
        if (!clusters.has(root)) clusters.set(root, []);
        clusters.get(root)!.push(refMap.get(k)!);
    }

    return clusters;
}

// --------------------------------------------------------------------------
// Confidence from overlap score
// --------------------------------------------------------------------------
function confidenceFromScore(score: number): "direct" | "partial" | "proxy" {
    if (score >= 0.6) return "direct";
    if (score >= 0.35) return "partial";
    return "proxy";
}

// --------------------------------------------------------------------------
// LLM Concept Normalization
// --------------------------------------------------------------------------
async function normalizeConcepts(
    elements: ElementRef[],
    question: string,
    ctx: LlmContext,
    batchSize = CONCEPT_BATCH_SIZE,
): Promise<Map<string, string>> {
    const conceptMap = new Map<string, string>();
    for (let start = 0; start < elements.length; start += batchSize) {
        const batch = elements.slice(start, start + batchSize);
        const elementList = batch
            .map((e, i) => `${i}: [${e.shortName}] ${e.elementName} — ${e.matchText.slice(0, 300)}`)
            .join("\n");
        try {
            const msg = await createMessage(ctx, {
                model: HAIKU,
                max_tokens: CONCEPT_MAX_TOKENS,
                temperature: 0,
                messages: [{
                    role: "user",
                    content: `You are a clinical research data harmonization expert working with the NIMH Data Archive (NDA).
Research question: "${question}"

Assign each element a SHORT canonical symptom-level construct label in snake_case.
Use the SAME label for elements measuring the SAME SPECIFIC SYMPTOM, even across different scales or phrasings.

CRITICAL: Labels must be SYMPTOM-SPECIFIC, never disorder-level.
  BAD: "depression_symptom", "bdi_item", "phq_item", "depression", "mood"
  GOOD: "anhedonia", "depressed_mood", "sleep_disturbance", "fatigue_energy"

Common psychiatric symptom mappings — use these exact labels when you see these constructs:
- "little interest or pleasure" / "loss of pleasure" / "loss of interest" / "enjoyment" → anhedonia
- "feeling down / depressed / hopeless" / "sadness" / "dysphoria" → depressed_mood
- "sleep problems" / "insomnia" / "hypersomnia" / "trouble sleeping" → sleep_disturbance
- "tired / little energy" / "loss of energy" / "fatigue" / "anergia" → fatigue_energy
- "appetite change" / "weight change" / "poor appetite" / "overeating" → appetite_change
- "worthlessness" / "guilt" / "feeling like a failure" / "self-dislike" → worthlessness_guilt
- "trouble concentrating" / "indecisiveness" / "concentration difficulty" → concentration
- "moving slowly / speaking slowly" / "restless / fidgety" / "psychomotor" → psychomotor_change
- "thoughts of death / suicide / self-harm" → suicidal_ideation
- "anxiety" / "worry" / "nervousness" → anxiety
- "irritability" / "agitation" / "anger" → irritability
Total/summary scores → prefix with "total_": total_phq9, total_bdi
Imputed/computed versions → same label as source item
If construct is unidentifiable → unknown

Elements (index: [instrument] elementName — description):
${elementList}

Return ONLY valid JSON mapping each index (as string) to its label:
{"0": "anhedonia", "1": "depressed_mood", ...}`,
                }],
            }, 45_000);
            const text = msg.content[0];
            if (text.type !== "text") continue;
            const raw = text.text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
            const parsed = JSON.parse(raw) as Record<string, string>;
            for (const [idxStr, label] of Object.entries(parsed)) {
                const idx = parseInt(idxStr, 10);
                if (!isNaN(idx) && idx >= 0 && idx < batch.length) {
                    const el = batch[idx];
                    conceptMap.set(`${el.shortName}::${el.elementName}`, label);
                }
            }
        } catch (err) {
            if (isFatalResearchError(err)) throw err;
            console.warn(`[element-harmonize] concept normalization batch ${start} failed:`, err instanceof Error ? err.message : String(err));
        }
    }
    return conceptMap;
}

// --------------------------------------------------------------------------
// Route
// --------------------------------------------------------------------------
export const POST = withResearch("element-harmonize", async (ctx, body) => {
    const question = requiredText(body, "question", limit("RESEARCH_MAX_QUESTION_CHARS"));
    const requested = objectList(body.suggestions, "suggestions", 200).map((s): IncomingSuggestion => ({
        shortName: shortName(s.shortName),
        title: clippedText(s.title, "title", 200),
        sites: textList(s.sites, "sites", 100),
    }));
    const unique = [...new Map(requested.map((s) => [s.shortName.toLowerCase(), s])).values()];
    if (unique.length < 2) {
        throw badRequest("Select at least two instruments to find element relations.");
    }
    const suggestions = unique.slice(0, limit("RESEARCH_MAX_STRUCTURES"));
    const notes: string[] = [];
    if (suggestions.length < unique.length) {
        notes.push(`Only the first ${suggestions.length} of ${unique.length} selected instruments were compared.`);
    }

    // Set the budget aside before streaming starts, so running out is a real 429
    const maxBatches = Math.ceil(limit("RESEARCH_MAX_ELEMENTS_TOTAL") / CONCEPT_BATCH_SIZE);
    const hold = holdBudget(
        ctx,
        maxBatches * estimateUnits(HAIKU, CONCEPT_PROMPT_BYTES, CONCEPT_MAX_TOKENS) +
            estimateUnits(SONNET, NAMING_PROMPT_BYTES, NAMING_MAX_TOKENS)
    );

    const encoder = new TextEncoder();
    const releaseSlot = ctx.holdSlot();
    const cancelled = new AbortController();
    const llm: LlmContext = { ...ctx, hold, signal: AbortSignal.any([ctx.signal, cancelled.signal]) };

    const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
            const enqueue = (event: Record<string, unknown>) => {
                if (llm.signal.aborted) return;
                controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
            };
            // Keeps proxies from closing the connection during long LLM calls
            const heartbeat = setInterval(() => enqueue({ type: "ping" }), 15_000);

            try {
                // Step 1: Fetch element schemas from NDA in parallel, reporting each as it resolves
                enqueue({ type: "status", text: "Fetching element schemas from NDA…" });

                const [ndarSubjectElements, ...elementResults] = await Promise.all([
                    fetchStructureElements("ndar_subject01"),
                    ...suggestions.map((s, i) =>
                        fetchStructureElements(s.shortName).then((els) => {
                            enqueue({ type: "progress", current: i + 1, total: suggestions.length, shortName: s.shortName });
                            return els;
                        })
                    ),
                ]);

                const ndarSubjectFieldNames = new Set(ndarSubjectElements.map((el) => el.name.toLowerCase()));

                const structuresWithElements = suggestions.map((s, i) => ({
                    shortName: s.shortName,
                    title: s.title,
                    sites: s.sites ?? [],
                    dataElements: elementResults[i],
                }));

                // Step 2: Collect clinical elements (exclude admin/linkage fields)
                const clinicalElements: ElementRef[][] = structuresWithElements.map((s) =>
                    s.dataElements
                        .filter((el) => {
                            const name = el.name.toLowerCase();
                            return !ndarSubjectFieldNames.has(name)
                                && !SUPPLEMENTAL_ADMIN_FIELDS.has(name)
                                && (el.description ?? "").length > 5;
                        })
                        .map((el) => ({
                            shortName: s.shortName,
                            elementName: el.name,
                            description: el.description ?? "",
                            matchText: preprocessMatchText(el.name, el.description ?? "", el.notes),
                        }))
                );

                const shares = fairShares(
                    clinicalElements.map((els) => els.length),
                    limit("RESEARCH_MAX_ELEMENTS_PER_STRUCTURE"),
                    limit("RESEARCH_MAX_ELEMENTS_TOTAL")
                );
                const allElements = clinicalElements.flatMap((els, i) => els.slice(0, shares[i]));
                const totalElements = clinicalElements.reduce((sum, els) => sum + els.length, 0);
                if (allElements.length < totalElements) {
                    notes.push(`Large instruments were shortened: ${allElements.length} of ${totalElements} elements were compared.`);
                }
                const withNotes = (text: string) => [text, ...notes].filter(Boolean).join(" ");

                // Step 3: LLM concept normalization — assign canonical construct labels
                enqueue({ type: "status", text: "Running concept normalization…" });

                const conceptMap = await normalizeConcepts(allElements, question, llm);
                for (const el of allElements) {
                    el.conceptLabel = conceptMap.get(`${el.shortName}::${el.elementName}`);
                }

                // Step 4: Build pairs — semantic first, then lexical
                const OVERLAP_THRESHOLD = 0.75;
                const pairs: Array<{ a: ElementRef; b: ElementRef; score: number; matchSource: "semantic" | "lexical" }> = [];
                const semanticPairKeys = new Set<string>();

                for (let i = 0; i < allElements.length; i++) {
                    for (let j = i + 1; j < allElements.length; j++) {
                        const a = allElements[i], b = allElements[j];
                        if (a.shortName === b.shortName) continue;
                        if (!a.conceptLabel || !b.conceptLabel) continue;
                        if (a.conceptLabel === "unknown" || b.conceptLabel === "unknown") continue;
                        if (a.conceptLabel !== b.conceptLabel) continue;
                        const key = `${a.shortName}::${a.elementName}|${b.shortName}::${b.elementName}`;
                        semanticPairKeys.add(key);
                        pairs.push({ a, b, score: 0.9, matchSource: "semantic" });
                    }
                }

                // Tokenize once per element; the loop below visits every pair
                const contentTokens = allElements.map((el) => contentWords(el.matchText));
                const allTokens = allElements.map((el) => new Set(
                    el.matchText.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(w => w.length > 2)
                ));

                for (let i = 0; i < allElements.length; i++) {
                    for (let j = i + 1; j < allElements.length; j++) {
                        const a = allElements[i], b = allElements[j];
                        if (a.shortName === b.shortName) continue;
                        const key = `${a.shortName}::${a.elementName}|${b.shortName}::${b.elementName}`;
                        if (semanticPairKeys.has(key)) continue;

                        let score = wordSetOverlap(contentTokens[i], contentTokens[j]);

                        // Recall-biased scoring for short descriptions (≤4 content words)
                        const tokA = allTokens[i], tokB = allTokens[j];
                        const minWords = Math.min(tokA.size, tokB.size);
                        if (minWords <= 4 && minWords > 0) {
                            const intersection = [...tokA].filter(w => tokB.has(w)).length;
                            score = intersection / minWords;
                        }

                        if (score >= OVERLAP_THRESHOLD) {
                            pairs.push({ a, b, score, matchSource: "lexical" });
                        }
                    }
                }

                // Step 4: Union-Find clustering — keep only clusters spanning ≥2 instruments
                const rawClusters = buildClusters(pairs);

                interface ClusterItem {
                    shortName: string;
                    elementName: string;
                    description: string;
                    score: number;
                    matchSource?: "semantic" | "lexical";
                }

                const bestScore = new Map<string, number>();
                const bestMatchSource = new Map<string, "semantic" | "lexical">();
                for (const { a, b, score, matchSource } of pairs) {
                    const ka = `${a.shortName}::${a.elementName}`;
                    const kb = `${b.shortName}::${b.elementName}`;
                    if (score > (bestScore.get(ka) ?? 0)) { bestScore.set(ka, score); bestMatchSource.set(ka, matchSource); }
                    if (score > (bestScore.get(kb) ?? 0)) { bestScore.set(kb, score); bestMatchSource.set(kb, matchSource); }
                }

                const multiInstrumentClusters: ClusterItem[][] = [];
                for (const members of rawClusters.values()) {
                    const instruments = new Set(members.map((m) => m.shortName));
                    if (instruments.size < 2) continue;
                    multiInstrumentClusters.push(
                        members.map((m) => ({
                            ...m,
                            score: bestScore.get(`${m.shortName}::${m.elementName}`) ?? 0,
                            matchSource: bestMatchSource.get(`${m.shortName}::${m.elementName}`),
                        }))
                    );
                }

                const structures: ElementHarmonizeSite[] = structuresWithElements.map((s) => ({
                    shortName: s.shortName,
                    title: s.title,
                    sites: s.sites,
                }));

                if (multiInstrumentClusters.length === 0) {
                    enqueue({
                        type: "result",
                        structures,
                        constructs: [],
                        summary: withNotes("No shared elements found across these instruments. Try lowering the threshold or describing your research question more specifically."),
                        reasoning: "",
                    });
                    return;
                }

                // Step 5: LLM names each cluster
                enqueue({ type: "status", text: "Naming constructs with Claude…" });

                const nameClustersTool: Anthropic.Tool = {
                    name: "name_clusters",
                    description: "Assign a construct name, domain, and mapping confidence to each pre-discovered element cluster",
                    input_schema: {
                        type: "object" as const,
                        properties: {
                            named: {
                                type: "array",
                                items: {
                                    type: "object",
                                    properties: {
                                        clusterIndex: { type: "number" },
                                        constructName: { type: "string" },
                                        domain: { type: "string" },
                                        mappings: {
                                            type: "array",
                                            items: {
                                                type: "object",
                                                properties: {
                                                    shortName: { type: "string" },
                                                    elementName: { type: "string" },
                                                    mappingConfidence: { type: "string", enum: ["direct", "partial", "proxy"] },
                                                },
                                                required: ["shortName", "elementName", "mappingConfidence"],
                                            },
                                        },
                                    },
                                    required: ["clusterIndex", "constructName", "domain", "mappings"],
                                },
                            },
                            summary: { type: "string" },
                            reasoning: { type: "string" },
                        },
                        required: ["named", "summary", "reasoning"],
                    },
                };

                const elementValueRangeMap = new Map<string, string>();
                for (const s of structuresWithElements) {
                    for (const el of s.dataElements) {
                        if (el.valueRange) {
                            elementValueRangeMap.set(`${s.shortName}::${el.name}`, String(el.valueRange));
                        }
                    }
                }

                const clusterSummary = multiInstrumentClusters.map((cluster, i) => {
                    const byInstrument = new Map<string, typeof cluster[0]>();
                    for (const m of cluster) {
                        const prev = byInstrument.get(m.shortName);
                        if (!prev || m.score > prev.score) byInstrument.set(m.shortName, m);
                    }
                    const representatives = [...byInstrument.values()]
                        .sort((a, b) => b.score - a.score)
                        .slice(0, 8);
                    return {
                        clusterIndex: i,
                        elements: representatives.map((m) => ({
                            shortName: m.shortName,
                            elementName: m.elementName,
                            description: m.description,
                            overlapScore: Math.round(m.score * 100) / 100,
                        })),
                    };
                });

                let constructs: ConstructGroup[] = [];
                let summary = "";
                let reasoning = "";

                try {
                    const message = await createMessage(llm, {
                        model: SONNET,
                        max_tokens: NAMING_MAX_TOKENS,
                        tools: [nameClustersTool],
                        tool_choice: { type: "tool", name: "name_clusters" },
                        messages: [{
                            role: "user" as const,
                            content: `Research question: "${question}"

The following element clusters were discovered by semantic similarity matching (wordOverlapScore) across instruments.
Each cluster contains elements from different instruments that describe similar concepts.

Your task: give each cluster a concise construct name and domain, and assign mapping confidence:
- "direct": elements clearly measure the same specific construct
- "partial": elements partially overlap (e.g., one is a subscale item, the other is a broader measure including that construct)
- "proxy": elements are loosely related (share vocabulary but measure different aspects)

You may split a cluster into two named constructs if it clearly contains two distinct concepts.
Include ALL elements from the provided cluster in your output — do not drop any.

Clusters:
${JSON.stringify(clusterSummary)}`,
                        }],
                    }, 150_000);

                    const toolBlock = message.content.find((b) => b.type === "tool_use");
                    if (!toolBlock || toolBlock.type !== "tool_use") throw new Error("No tool_use block");

                    const parsed = toolBlock.input as {
                        named: Array<{
                            clusterIndex: number;
                            constructName: string;
                            domain: string;
                            mappings: Array<{ shortName: string; elementName: string; mappingConfidence: string }>;
                        }>;
                        summary: string;
                        reasoning: string;
                    };

                    summary = parsed.summary ?? "";
                    reasoning = parsed.reasoning ?? "";

                    const validShortNames = new Set(structuresWithElements.map((s) => s.shortName.toLowerCase()));

                    for (const named of (parsed.named ?? [])) {
                        const mappings = named.mappings
                            .filter((m) => validShortNames.has(m.shortName.toLowerCase()))
                            .map((m) => ({
                                shortName: m.shortName,
                                elementName: m.elementName,
                                description: clusterSummary[named.clusterIndex]?.elements
                                    .find((e) => e.shortName === m.shortName && e.elementName === m.elementName)
                                    ?.description,
                                valueRange: elementValueRangeMap.get(`${m.shortName}::${m.elementName}`),
                                mappingConfidence: (["direct", "partial", "proxy"].includes(m.mappingConfidence)
                                    ? m.mappingConfidence
                                    : confidenceFromScore(
                                        bestScore.get(`${m.shortName}::${m.elementName}`) ?? 0
                                    )) as "direct" | "partial" | "proxy",
                                matchSource: bestMatchSource.get(`${m.shortName}::${m.elementName}`),
                            }));

                        if (new Set(mappings.map((m) => m.shortName)).size >= 2) {
                            constructs.push({
                                constructName: named.constructName,
                                domain: named.domain,
                                mappings,
                            });
                        }
                    }

                } catch (err) {
                    if (isFatalResearchError(err)) throw err;
                    console.error("[element-harmonize] LLM naming error:", err);
                    constructs = multiInstrumentClusters.map((cluster, i) => ({
                        constructName: `Cluster ${i + 1}`,
                        domain: "unknown",
                        mappings: cluster.map((m) => ({
                            shortName: m.shortName,
                            elementName: m.elementName,
                            description: m.description,
                            valueRange: elementValueRangeMap.get(`${m.shortName}::${m.elementName}`),
                            mappingConfidence: confidenceFromScore(m.score),
                            matchSource: bestMatchSource.get(`${m.shortName}::${m.elementName}`),
                        })),
                    }));
                    summary = `Found ${constructs.length} element clusters across instruments.`;
                }

                enqueue({ type: "result", structures, constructs, summary: withNotes(summary), reasoning });

            } catch (err) {
                if (!llm.signal.aborted) {
                    if (!(err instanceof ResearchError)) console.error("[element-harmonize] stream error:", err);
                    enqueue({
                        type: "error",
                        ...(err instanceof ResearchError
                            ? { message: err.message, code: err.code, retryAfter: err.retryAfter }
                            : { message: "Finding element relations failed. Please try again.", code: "server_error" }),
                    });
                }
            } finally {
                clearInterval(heartbeat);
                releaseSlot();
                releaseHold(hold);
                if (!llm.signal.aborted) controller.close();
            }
        },
        cancel() {
            cancelled.abort();
        },
    });

    return new Response(stream, {
        headers: {
            ...NO_STORE,
            "Content-Type": "application/x-ndjson",
            "X-Accel-Buffering": "no",
        },
    });
});

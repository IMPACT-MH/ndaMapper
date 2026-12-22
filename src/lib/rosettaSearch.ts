/**
 * Finds NDA elements for one plain-language description. Used by the Rosetta
 * and RDoC routes. The word helpers below are also used by element-harmonize.
 */

import { getElementIndex } from "./elementIndex";
import type { LlmContext } from "./research/llm";
import {
    askForJson,
    CHOOSING_RULES,
    choiceSchema,
    DEFAULT_STRUCTURE_RULE,
    describeCandidates,
    gatherCandidates,
    listOf,
    MATCH_DEADLINE_MS,
    NDA_CONVENTIONS,
    object,
    structureList,
    text,
    toResults,
    uncheckedResults,
    type Choice,
    type RosettaResult,
} from "./rosettaMatch";

export type { RosettaResult } from "./rosettaMatch";

export interface RosettaSearchResponse {
    searchTerms: string[];
    candidateNames: string[];
    results: RosettaResult[];
}

export const CHOOSE_MAX_TOKENS = 1200;
/** Upper estimate of the choosing prompt, for callers that set budget aside first. */
export const CHOOSE_PROMPT_BYTES = 30_000;

const STOPWORDS = new Set([
    "are","you","the","is","do","did","does","was","were","have","has","had",
    "will","would","can","could","should","may","might","shall",
    "and","or","but","not","for","with","that","this","from","your",
    "what","how","when","where","which","who","why","any","all","been",
    "about","also","its","their","they","them","there","here","each",
    "into","than","then","more","some","such","like","out","use","one",
    "two","three","four","five","six","seven","eight","nine","ten",
]);

export function contentWords(s: string): Set<string> {
    return new Set(
        s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/)
         .filter((w) => w.length > 2 && !STOPWORDS.has(w))
    );
}

export function wordOverlapScore(a: string, b: string): number {
    return wordSetOverlap(contentWords(a), contentWords(b));
}

/** Same score for already tokenized text, for comparing many pairs. */
export function wordSetOverlap(setA: Set<string>, setB: Set<string>): number {
    if (setA.size === 0 || setB.size === 0) return 0;
    const intersection = [...setA].filter((w) => setB.has(w)).length;
    return intersection / Math.max(setA.size, setB.size, 1);
}

export function preprocessMatchText(elementName: string, description: string, notes?: string): string {
    let text = description
        .replace(/Imputation Rule\s*:[\s\S]*$/i, "")
        .replace(/\(Imputed\s*Version\)/gi, "")
        .replace(/\(Computed\)/gi, "")
        .trim();
    if (notes && notes.length < 300) text = `${text} ${notes}`;
    const expanded = elementName
        .replace(/_/g, " ")
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .replace(/([A-Za-z])(\d)/g, "$1 $2")
        .replace(/(\d)([A-Za-z])/g, "$1 $2")
        .toLowerCase();
    return `${text} ${expanded}`.trim();
}

const strings = (value: unknown, max: number): string[] =>
    (Array.isArray(value) ? value : [])
        .filter((v): v is string => typeof v === "string" && v.trim() !== "" && v.length <= 200)
        .slice(0, max);

interface SearchTargets {
    searchTerms: string[];
    candidateNames: string[];
    structures: string[];
}

/** Works out what the description means and where to look for it. */
async function findSearchTargets(ctx: LlmContext, description: string): Promise<SearchTargets> {
    const index = await getElementIndex();
    const answer = await askForJson<SearchTargets>(ctx, {
        system: `You know the NIMH Data Archive (NDA) data dictionary and clinical measurement well. Given a description of a research variable, say where to look for it in NDA.

- searchTerms: 2 to 4 short phrases worded the way an NDA element description would word this variable. Include the full question text if it is an item from a known questionnaire.
- candidateNames: up to 6 likely NDA element names.
- structures: up to 3 structure short names likely to hold it, best first. Prefer the IMPACT-MH list below; use another NDA structure only if none there fits.

${NDA_CONVENTIONS}
${DEFAULT_STRUCTURE_RULE}

IMPACT-MH structures:
${structureList(index)}`,
        prompt: `Variable description: ${JSON.stringify(description)}`,
        schema: object({ searchTerms: listOf(text), candidateNames: listOf(text), structures: listOf(text) }),
        maxTokens: 512,
        deadlineMs: MATCH_DEADLINE_MS,
    });
    return {
        searchTerms: strings(answer?.searchTerms, 4),
        candidateNames: strings(answer?.candidateNames, 6),
        structures: strings(answer?.structures, 3),
    };
}

/**
 * Finds the best NDA elements for a description. Pass knownTerms when the search
 * phrases are already known, which saves one of the two LLM calls.
 */
export async function runRosettaSearch(
    ctx: LlmContext,
    description: string,
    exclude: string[] = [],
    knownTerms?: string[]
): Promise<RosettaSearchResponse> {
    const targets = knownTerms
        ? { searchTerms: knownTerms, candidateNames: [], structures: [] }
        : await findSearchTargets(ctx, description);
    const { searchTerms, candidateNames } = targets;

    const candidates = await gatherCandidates(
        [{ queries: [description, ...searchTerms], names: candidateNames }],
        targets.structures,
        { perRow: 40, wholeStructureUpTo: 0, exclude: new Set(exclude.map((s) => s.toLowerCase())) }
    );
    if (candidates.elements.length === 0) return { searchTerms, candidateNames, results: [] };

    const answer = await askForJson<{ matches: Choice[] }>(ctx, {
        system: `You match a research variable to the element of the NIMH Data Archive (NDA) data dictionary that stores it. Choose only from the numbered candidates.

${NDA_CONVENTIONS}
${DEFAULT_STRUCTURE_RULE}

${CHOOSING_RULES}

Participant facts: if a candidate in ndar_subject01 records the fact, it is the first match with ndar_subject01 as its structure, even where another element is worded closer.

Return up to 6 matches, best first. For each give the candidate's number as id, the structure from its "in" list that suits this variable best, the fit, and a reason of at most 15 words.`,
        prompt: `Candidates:\n${describeCandidates(candidates)}\n\nVariable description: ${JSON.stringify(description)}`,
        schema: object({ matches: listOf(choiceSchema) }),
        maxTokens: CHOOSE_MAX_TOKENS,
        deadlineMs: MATCH_DEADLINE_MS,
    });
    const results = answer ? (await toResults(answer.matches, candidates)).slice(0, 6) : uncheckedResults(candidates, 6);
    return { searchTerms, candidateNames, results };
}

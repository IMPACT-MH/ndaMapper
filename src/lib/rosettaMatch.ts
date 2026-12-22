import "server-only";
import {
  buildSearch,
  fetchNdaElement,
  fetchNdaStructure,
  getElementIndex,
  mapLimit,
  searchNda,
  type DictionaryElement,
  type DictionaryStructure,
  type ElementIndex,
} from "./elementIndex";
import { createMessage, SONNET, type LlmContext } from "./research/llm";
import { isFatalResearchError } from "./research/responses";

/**
 * The two halves of matching: gather real candidate elements from the dictionary,
 * then let the model choose among them. The model can only pick from the list, so
 * it cannot invent an element.
 */

export type Fit = "exact" | "strong" | "possible";

export interface RosettaResult {
  name: string;
  description: string;
  notes?: string;
  /** Best structure first, then IMPACT-MH ones. Cut to MAX_STRUCTURES_SHOWN. */
  dataStructures: string[];
  structureCount?: number;
  score: number;
  matchedBy: "description" | "term" | "name-guess";
  descriptionOverlap: number;
  /** How well the model judged it to fit. Missing on results saved by older versions. */
  fit?: Fit;
  reason?: string;
}

const MAX_STRUCTURES_SHOWN = 20;
const SUBJECT_STRUCTURE = "ndar_subject01";
const FIT_SCORE: Record<Fit, number> = { exact: 1000, strong: 500, possible: 1 };

export const MATCH_DEADLINE_MS = 60_000;

// --- Asking the model for JSON ------------------------------------------------------------

type Schema = Record<string, unknown>;
export const text: Schema = { type: "string" };
export const integer: Schema = { type: "integer" };
export const listOf = (items: Schema): Schema => ({ type: "array", items });
export const object = (properties: Record<string, Schema>): Schema => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

/** Returns the parsed reply, or null if it was unusable. Budget, access and provider errors are thrown. */
export async function askForJson<T>(
  ctx: LlmContext,
  request: { system: string; prompt: string; schema: Schema; maxTokens: number; deadlineMs: number }
): Promise<Partial<T> | null> {
  try {
    const message = await createMessage(
      ctx,
      {
        model: SONNET,
        max_tokens: request.maxTokens,
        temperature: 0,
        // The instructions repeat on every call, so cache them
        system: [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: request.prompt }],
        output_config: { format: { type: "json_schema", schema: request.schema } },
      },
      request.deadlineMs
    );
    const block = message.content.find((b) => b.type === "text");
    const parsed: unknown = JSON.parse(block?.type === "text" ? block.text : "");
    return typeof parsed === "object" && parsed !== null ? (parsed as Partial<T>) : null;
  } catch (err) {
    if (isFatalResearchError(err)) throw err;
    console.warn("[rosetta] no usable answer:", err instanceof Error ? err.name : "unknown error");
    return null;
  }
}

/** "short_name: title" for every IMPACT-MH structure, for prompts that name structures. */
export function structureList(index: ElementIndex | null): string {
  if (!index) return "(unavailable)";
  return [...index.structures.values()]
    .map((s) => `${s.shortName}: ${s.title}`)
    .sort()
    .join("\n");
}

export const NDA_CONVENTIONS = `NDA conventions:
- Every NDA structure starts with the same core elements: subjectkey (the GUID), src_subject_id (the study's own participant or record ID), interview_date (date of the visit or assessment), interview_age (age, stored in months) and sex (sex at birth). Every structure has them, so a study or record ID, a visit date, an age or a sex always maps to these, not to a similarly named copy.
- General participant facts (race, ethnic_group, phenotype, education, employment, handedness, site, visit, treatment group) belong to ${SUBJECT_STRUCTURE}, "Research Subject".
- Questionnaire items belong to the structure for that questionnaire.`;

/** For choosing a structure. Left out once a structure has been chosen, so it cannot overrule the choice. */
export const DEFAULT_STRUCTURE_RULE = `- ${SUBJECT_STRUCTURE} is the standard home for the core elements and participant facts, so put it first. Use another demographics structure only for a fact it does not have.`;

// --- Candidates -------------------------------------------------------------------------

export interface CandidateRequest {
  /** Texts describing the variable, most trusted first. */
  queries: string[];
  names: string[];
}

export interface Candidates {
  elements: DictionaryElement[];
  structures: DictionaryStructure[];
  index: ElementIndex | null;
  /** Name patterns of the questionnaire versions that answer most rows, plainest first. */
  versions: string[];
}

export async function loadStructures(index: ElementIndex | null, names: string[]): Promise<DictionaryStructure[]> {
  const unique = [...new Set(names.map((n) => n.toLowerCase()).filter((n) => /^[a-z0-9_]{1,64}$/.test(n)))];
  const loaded = await Promise.all(unique.map(async (n) => index?.structures.get(n) ?? (await fetchNdaStructure(n))));
  return loaded.filter((s): s is DictionaryStructure => s !== null);
}

const MAX_VERSION_ITEMS = 30;

/**
 * Large structures often hold several versions of one questionnaire (audit1,
 * baudit1, audit_q1). Returns every item of the versions that answer the most
 * rows, plainest first, so the model can use a single version for the whole set.
 */
function sharedVersions(
  structure: DictionaryStructure,
  search: (text: string, count: number) => DictionaryElement[],
  requests: CandidateRequest[]
): Array<{ name: string; elements: DictionaryElement[] }> {
  const versionOf = (el: DictionaryElement) => /^(.*?[a-z_])\d+[a-z]?$/i.exec(el.name)?.[1].toLowerCase();
  const rowsAnswered = new Map<string, number>();
  for (const { queries } of requests) {
    const hits = queries.flatMap((q) => search(q, 25)).map(versionOf);
    for (const version of new Set(hits)) {
      if (version) rowsAnswered.set(version, (rowsAnswered.get(version) ?? 0) + 1);
    }
  }
  const most = Math.max(0, ...rowsAnswered.values());
  return [...rowsAnswered]
    .filter(([, rows]) => rows > 1 && rows >= most * 0.75)
    // Among versions that cover the rows, the shortest name is the plain one (audit1 before baudit1)
    .sort((a, b) => a[0].length - b[0].length || b[1] - a[1])
    .slice(0, 3)
    .map(([version]) => ({
      name: `${version}1, ${version}2… in ${structure.shortName}`,
      elements: structure.elements.filter((el) => versionOf(el) === version).slice(0, MAX_VERSION_ITEMS),
    }));
}

/**
 * Finds candidates for one or more variables. Lists are merged by rank, because
 * scores from different searches cannot be compared.
 */
export async function gatherCandidates(
  requests: CandidateRequest[],
  structureNames: string[],
  options: { perRow: number; wholeStructureUpTo: number; exclude?: Set<string> }
): Promise<Candidates> {
  const index = await getElementIndex();
  const structures = await loadStructures(index, structureNames);
  // Read from the index when possible: it knows every IMPACT-MH structure holding an element
  const resolve = (el: DictionaryElement) => index?.elements.get(el.name.toLowerCase()) ?? el;
  const keep = new Map<string, DictionaryElement>();
  const add = (el: DictionaryElement) => {
    const key = el.name.toLowerCase();
    if (!options.exclude?.has(key) && !keep.has(key)) keep.set(key, resolve(el));
  };

  const structureSearches = structures.map((s) => {
    if (s.elements.length <= options.wholeStructureUpTo) s.elements.forEach(add);
    return buildSearch(s.elements);
  });
  const versions =
    requests.length > 1 ? structures.flatMap((s, i) => sharedVersions(s, structureSearches[i], requests)) : [];
  versions.forEach((v) => v.elements.forEach(add));

  await mapLimit(requests, 5, async ({ queries, names }) => {
    const [guesses, ndaHits] = await Promise.all([
      Promise.all(names.map(async (n) => index?.elements.get(n.toLowerCase()) ?? (await fetchNdaElement(n)))),
      Promise.all(queries.slice(0, 3).map(async (q) => (await searchNda(q)) ?? [])),
    ]);
    guesses.forEach((el) => el && add(el));
    // The likely structures always get a say, however many copies exist elsewhere
    for (const query of queries) structureSearches.forEach((search) => search(query, 4).forEach(add));

    const scores = new Map<string, { el: DictionaryElement; score: number }>();
    const rank = (list: DictionaryElement[], weight: number) =>
      list.forEach((el, i) => {
        const key = el.name.toLowerCase();
        if (options.exclude?.has(key)) return;
        const entry = scores.get(key) ?? { el, score: 0 };
        entry.score += weight / (10 + i);
        scores.set(key, entry);
      });
    for (const query of queries) {
      structureSearches.forEach((search) => rank(search(query, 10), 1.5));
      if (index) rank(index.search(query, 20), 1.2);
    }
    ndaHits.forEach((list) => rank(list.slice(0, 20), 1));
    [...scores.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, options.perRow)
      .forEach(({ el }) => add(el));
  });

  // NDA's search leaves out most structures an element is in, so look those up
  const elements = await mapLimit([...keep.values()], 10, async (el) =>
    index?.elements.has(el.name.toLowerCase()) ? el : ((await fetchNdaElement(el.name)) ?? el)
  );
  return { elements, structures, index, versions: versions.map((v) => v.name) };
}

/** Structures holding the element, most likely first. */
function orderedStructures(el: DictionaryElement, { structures, index }: Candidates): string[] {
  const likely = structures.map((s) => s.shortName.toLowerCase());
  const place = (name: string) => {
    const key = name.toLowerCase();
    const i = likely.indexOf(key);
    if (i >= 0) return i;
    if (key === SUBJECT_STRUCTURE) return 100;
    return index?.structures.has(key) ? 101 : 102;
  };
  return [...el.structures].sort((a, b) => place(a) - place(b));
}

const clip = (value: string, max: number) => {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/** Numbered lines for the prompt. The model answers with these numbers. */
export function describeCandidates(candidates: Candidates, descriptionChars = 260): string {
  return candidates.elements
    .map((el, i) => {
      const inDb = candidates.index?.elements.get(el.name.toLowerCase())?.structures.length ?? 0;
      const parts = [
        `${i + 1}. ${el.name}`,
        clip(el.description, descriptionChars) || "(no description)",
        el.valueRange && `values: ${clip(el.valueRange, 60)}`,
        el.notes && `notes: ${clip(el.notes, 90)}`,
        `in: ${orderedStructures(el, candidates).slice(0, 4).join(", ") || "unknown"}`,
        inDb ? `IMPACT-MH structures: ${inDb}` : `not in IMPACT-MH; NDA structures: ${el.structures.length}`,
      ];
      return parts.filter(Boolean).join(" | ");
    })
    .join("\n");
}

export const CHOOSING_RULES = `Choosing:
- Match the meaning of the variable, not shared words. Ask what a researcher would store in it.
- A general concept gets the standard element that most structures share, not a study-specific copy of it. A difference in units is fine: "age" is interview_age.
- Never drop or add a qualifier. Whose fact it is (participant, mother, father, sibling), which illness, which event, one item or a total score, and past or present must all agree. "Mother's education" is not the participant's education, and "race: other, specify" is not race.
- When several elements mean the same thing, choose in this order: one in IMPACT-MH, then the most widely used, then the closest wording. A study's own copy with identical wording is not better than the standard element. This only decides between elements that mean the same; being in IMPACT-MH never makes a wrong element right.

Fit:
- "exact": measures the same thing.
- "strong": the same thing with a small difference in wording, time frame or units.
- "possible": related, but a person would have to check it.
If no candidate measures the variable, return no matches. Do not fill the list with weak ones.`;

export interface Choice {
  id: number;
  structure: string;
  fit: string;
  reason: string;
}

export const choiceSchema = object({
  id: integer,
  structure: text,
  fit: { type: "string", enum: ["exact", "strong", "possible"] },
  reason: text,
});

const isFit = (value: unknown): value is Fit => value === "exact" || value === "strong" || value === "possible";

/** Turns the model's picks into results, ignoring anything that is not on the list. */
export async function toResults(choices: Choice[] | undefined, candidates: Candidates): Promise<RosettaResult[]> {
  const seen = new Set<number>();
  const valid = (Array.isArray(choices) ? choices : []).filter((c) => {
    if (!isFit(c?.fit) || !Number.isInteger(c.id) || !candidates.elements[c.id - 1] || seen.has(c.id)) return false;
    seen.add(c.id);
    return true;
  });
  return Promise.all(
    valid.map(async (choice, i) => {
      const el = candidates.elements[choice.id - 1];
      // The index only lists IMPACT-MH structures; NDA has the full list
      const full = await fetchNdaElement(el.name);
      const all = [...new Set([...el.structures, ...(full?.structures ?? [])])];
      const ordered = orderedStructures({ ...el, structures: all }, candidates);
      const chosen = ordered.find((s) => s.toLowerCase() === String(choice.structure).toLowerCase());
      const fit = choice.fit as Fit;
      return {
        name: el.name,
        description: el.description,
        notes: el.notes || undefined,
        dataStructures: (chosen ? [chosen, ...ordered.filter((s) => s !== chosen)] : ordered).slice(0, MAX_STRUCTURES_SHOWN),
        structureCount: all.length,
        score: FIT_SCORE[fit] - i,
        matchedBy: "description" as const,
        descriptionOverlap: 0,
        fit,
        reason: String(choice.reason ?? "").slice(0, 300),
      };
    })
  );
}

/** Used only when the model gives no usable answer: search order, marked as unchecked. */
export function uncheckedResults(candidates: Candidates, count: number): RosettaResult[] {
  return candidates.elements.slice(0, count).map((el, i) => ({
    name: el.name,
    description: el.description,
    notes: el.notes || undefined,
    dataStructures: orderedStructures(el, candidates).slice(0, MAX_STRUCTURES_SHOWN),
    structureCount: el.structures.length,
    score: FIT_SCORE.possible - i / 100,
    matchedBy: "term",
    descriptionOverlap: 0,
    fit: "possible",
    reason: "Found by text search only; not checked by AI.",
  }));
}

import "server-only";
import { getElementIndex, type ElementIndex } from "./elementIndex";
import type { LlmContext } from "./research/llm";
import { ResearchError } from "./research/responses";
import {
  askForJson,
  CHOOSING_RULES,
  choiceSchema,
  DEFAULT_STRUCTURE_RULE,
  describeCandidates,
  gatherCandidates,
  integer,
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

/**
 * Matching a whole CSV. First the full list is read once, to see which rows belong
 * together and which structures they come from. Then each small batch of related
 * rows is matched in one go, so "Tired" next to "Appetite" is read as a PHQ item.
 */

export const MAX_BATCH_ROWS = 10;
const PLAN_DEADLINE_MS = 150_000;

export interface CsvRow {
  row: number;
  description: string;
  /** The study's own variable name and allowed values, if the file has them. */
  name?: string;
  values?: string;
  /** What the overview decided the row means. */
  meaning?: string;
}

export interface CsvBatch {
  label: string;
  structures: string[];
  rows: Array<{ row: number; meaning: string }>;
}

const describeRow = ({ row, description, name, values, meaning }: CsvRow) =>
  JSON.stringify({ row, description, name: name || undefined, values: values || undefined, meaning: meaning || undefined });

const onlyText = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");

/** The row's own variable name. Some files list only names, in the description column. */
function variableName({ name, description }: CsvRow): string | undefined {
  const value = name || description;
  return /^\w{1,64}$/.test(value) ? value : undefined;
}

const MIN_TELLING_NAMES = 3;
const MAX_STRUCTURES_FOR_TELLING_NAME = 20; // "sex" is in every structure, so it says nothing

/**
 * If the variable names are NDA element names, finds the structure they were taken
 * from: the one that holds most of the names that are not found everywhere.
 */
function sourceStructure(index: ElementIndex | null, rows: CsvRow[]): string | null {
  const known = rows.flatMap((r) => index?.elements.get(variableName(r)?.toLowerCase() ?? "") ?? []);
  const telling = known.filter((el) => el.structures.length <= MAX_STRUCTURES_FOR_TELLING_NAME);
  if (telling.length < MIN_TELLING_NAMES || telling.length < rows.length / 4) return null;
  const counts = new Map<string, number>();
  for (const el of telling) for (const s of el.structures) counts.set(s, (counts.get(s) ?? 0) + 1);
  const [best, count] = [...counts].sort((a, b) => b[1] - a[1])[0];
  return count >= telling.length * 0.6 ? best : null;
}

/** Splits groups into batches of related rows. Rows the model left out are matched without a group. */
function toBatches(groups: unknown, rows: CsvRow[], index: ElementIndex | null): CsvBatch[] {
  const waiting = new Set(rows.map((r) => r.row));
  const batches: CsvBatch[] = [];
  const byNumber = new Map(rows.map((r) => [r.row, r]));
  const fileSource = sourceStructure(index, rows);
  const holdsAll = (structure: string, members: CsvRow[]) =>
    members.every((r) => index?.elements.get(variableName(r)?.toLowerCase() ?? "")?.structures.includes(structure));
  const addGroup = (label: string, guessed: string[], members: CsvBatch["rows"]) => {
    const own = members.flatMap(({ row }) => byNumber.get(row) ?? []);
    // Real element names say more about where the rows come from than the model's guess
    const source = sourceStructure(index, own) ?? (fileSource && holdsAll(fileSource, own) ? fileSource : null);
    const structures = source ? [source, ...guessed.filter((s) => s !== source)].slice(0, 3) : guessed;
    for (let i = 0; i < members.length; i += MAX_BATCH_ROWS) {
      batches.push({ label, structures, rows: members.slice(i, i + MAX_BATCH_ROWS) });
    }
  };
  for (const group of Array.isArray(groups) ? (groups as Array<Record<string, unknown> | null>) : []) {
    const members = (Array.isArray(group?.rows) ? group.rows : []).flatMap((item: { row?: unknown; meaning?: unknown }) => {
      const row = item?.row;
      if (typeof row !== "number" || !waiting.delete(row)) return [];
      return [{ row, meaning: onlyText(item.meaning, 300) }];
    });
    const structures = (Array.isArray(group?.structures) ? group.structures : [])
      .filter((s): s is string => typeof s === "string" && /^[A-Za-z0-9_]{1,64}$/.test(s))
      .slice(0, 3);
    addGroup(onlyText(group?.label, 80) || "Other", structures, members);
  }
  addGroup("Other", [], [...waiting].map((row) => ({ row, meaning: "" })));
  return batches;
}

/** Reads the whole list once and groups it. */
export async function planCsv(ctx: LlmContext, rows: CsvRow[]): Promise<{ batches: CsvBatch[] }> {
  const index = await getElementIndex();
  const answer = await askForJson<{ groups: unknown }>(ctx, {
    system: `You know the NIMH Data Archive (NDA) data dictionary and clinical measurement well. You are given every variable of one study file, in order. Read the whole list before deciding anything, then divide it into groups that would be stored in the same NDA structure.

- Use the neighbours. Short items such as "Tired", "Appetite", "Better off dead" in a row are one questionnaire (here PHQ-9), even if it is never named. Item order, item count, variable names and allowed values all help identify it.
- Participant facts (IDs, dates, age, sex, race, education and so on) form one group.
- Keep each questionnaire or task, including its total score, in its own group. A group can be a single row.
- structures: up to 2 structure short names that would hold the whole group, best first. Prefer the IMPACT-MH list below; use another NDA structure only if none there fits. Leave it empty if you do not know.
- meaning: what the row records, worded the way an NDA element description would word it, in at most 20 words. Give the full question for a known questionnaire item. If the row is already clear, or is not something NDA would hold, just repeat it.
- Put every row in exactly one group.

${NDA_CONVENTIONS}
${DEFAULT_STRUCTURE_RULE}

IMPACT-MH structures:
${structureList(index)}`,
    prompt: `Variables:\n${rows.map(describeRow).join("\n")}`,
    schema: object({
      groups: listOf(
        object({
          label: text,
          structures: listOf(text),
          rows: listOf(object({ row: integer, meaning: text })),
        })
      ),
    }),
    maxTokens: Math.min(8192, 600 + rows.length * 75),
    deadlineMs: PLAN_DEADLINE_MS,
  });
  // Carrying on without groups would look like success but give much worse matches
  if (!answer) throw new ResearchError(503, "upstream_error", "Could not read the whole file. Please try again.");
  return { batches: toBatches(answer.groups, rows, index) };
}

/** Matches one batch of related rows together. */
export async function matchBatch(
  ctx: LlmContext,
  label: string,
  structures: string[],
  rows: CsvRow[]
): Promise<{ rows: Array<{ row: number; results: RosettaResult[] }> }> {
  const candidates = await gatherCandidates(
    rows.map((r) => ({
      queries: [...new Set([r.meaning, r.description].filter((q): q is string => !!q))],
      names: variableName(r) ? [variableName(r)!] : [],
    })),
    structures,
    { perRow: 10, wholeStructureUpTo: 45 }
  );
  if (candidates.elements.length === 0) return { rows: rows.map(({ row }) => ({ row, results: [] })) };

  const answer = await askForJson<{ rows: Array<{ row: number; matches: Choice[] }> }>(ctx, {
    system: `You match variables from one study file to the elements of the NIMH Data Archive (NDA) data dictionary that store them. The rows belong together, so match them as a set. Choose only from the numbered candidates.

${NDA_CONVENTIONS}

${CHOOSING_RULES}

Matching a set:
- Rows from one questionnaire should come from one structure and one version of it. A structure can hold several versions, told apart by the start of the element name (audit1, baudit1, audit_q1). Before matching any row, pick one: the first of the "Versions found" below that is really this questionnaire and covers the rows, unless the rows say otherwise (another time frame, a parent's report). Then use it for every row, even where another version is worded slightly closer.
- The likely structures are in order of preference. If a candidate in the first one records what the row describes, it is the first match, with that structure, even where another element is worded closer or is more standard. For a participant fact the first one does not have, use ndar_subject01 if it has it.
- A row that is exactly a candidate's element name is that element.
- Do not force a row into the likely structures. A row that does not belong there gets its own best match, or none.
- Two rows should not share a first match unless they really record the same thing. Items keep the questionnaire's order.

First fill in "version": the structure and element name pattern you will use for the set (for example "audit01, audit1 to audit10"), or "none" if the rows are not one questionnaire. The first match of every row that this version can answer must come from it.

Then for every row return up to 3 matches, best first. For each give the candidate's number as id, the structure from its "in" list that suits the set best, the fit, and a reason of at most 10 words.`,
    prompt: `Candidates:
${describeCandidates(candidates, 200)}

Group: ${JSON.stringify(label)}
Likely structures: ${candidates.structures.map((s) => s.shortName).join(", ") || "unknown"}
Versions found, plainest first: ${candidates.versions.join("; ") || "none"}
Rows:
${rows.map(describeRow).join("\n")}`,
    schema: object({ version: text, rows: listOf(object({ row: integer, matches: listOf(choiceSchema) })) }),
    maxTokens: 500 + rows.length * 260,
    deadlineMs: MATCH_DEADLINE_MS,
  });

  // An element the chosen structure holds is shown there, whichever one the model named
  const chosen = candidates.structures[0]?.shortName;
  const inChosen = (result: RosettaResult): RosettaResult =>
    chosen && candidates.structures[0].elements.some((el) => el.name === result.name)
      ? { ...result, dataStructures: [chosen, ...result.dataStructures.filter((s) => s !== chosen)] }
      : result;
  const byRow = new Map((Array.isArray(answer?.rows) ? answer.rows : []).map((r) => [r.row, r.matches]));
  return {
    rows: await Promise.all(
      rows.map(async (r) => {
        if (answer) return { row: r.row, results: (await toResults(byRow.get(r.row), candidates)).slice(0, 3).map(inChosen) };
        // Shared candidates say nothing about one row, so search again for it alone
        const own = await gatherCandidates([{ queries: [r.meaning || r.description], names: [] }], structures, {
          perRow: 3,
          wholeStructureUpTo: 0,
        });
        return { row: r.row, results: uncheckedResults(own, 3) };
      })
    ),
  };
}

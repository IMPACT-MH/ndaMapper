import "server-only";
import { getElementIndex } from "./elementIndex";
import type { LlmContext } from "./research/llm";
import {
  askForJson,
  CHOOSING_RULES,
  choiceSchema,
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

/** Splits groups into batches of related rows. Rows the model left out are matched without a group. */
function toBatches(groups: unknown, rows: CsvRow[]): CsvBatch[] {
  const waiting = new Set(rows.map((r) => r.row));
  const batches: CsvBatch[] = [];
  const addGroup = (label: string, structures: string[], members: CsvBatch["rows"]) => {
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
  return { batches: toBatches(answer?.groups, rows) };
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
      names: r.name && /^\w{1,64}$/.test(r.name) ? [r.name] : [],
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
- Rows from one questionnaire should come from one structure and one version of it. A structure can hold several versions, told apart by the start of the element name (audit1, baudit1, audit_q1). Before matching any row, pick the version that covers the most rows, preferring the plain adult self-report one (shortest name pattern, such as audit1) unless the rows say otherwise. Then use it for every row, even where another version is worded slightly closer.
- Prefer the group's likely structures, but do not force a row into them. A row that does not belong there gets its own best match, or none.
- Two rows should not share a first match unless they really record the same thing. Items keep the questionnaire's order.

First fill in "version": the structure and element name pattern you will use for the set (for example "audit01, audit1 to audit10"), or "none" if the rows are not one questionnaire. The first match of every row that this version can answer must come from it.

Then for every row return up to 3 matches, best first. For each give the candidate's number as id, the structure from its "in" list that suits the set best, the fit, and a reason of at most 10 words.`,
    prompt: `Candidates:
${describeCandidates(candidates, 200)}

Group: ${JSON.stringify(label)}
Likely structures: ${candidates.structures.map((s) => s.shortName).join(", ") || "unknown"}
Rows:
${rows.map(describeRow).join("\n")}`,
    schema: object({ version: text, rows: listOf(object({ row: integer, matches: listOf(choiceSchema) })) }),
    maxTokens: 500 + rows.length * 260,
    deadlineMs: MATCH_DEADLINE_MS,
  });

  const byRow = new Map((Array.isArray(answer?.rows) ? answer.rows : []).map((r) => [r.row, r.matches]));
  return {
    rows: await Promise.all(
      rows.map(async (r) => {
        if (answer) return { row: r.row, results: (await toResults(byRow.get(r.row), candidates)).slice(0, 3) };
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

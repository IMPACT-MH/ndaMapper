/** Reads the CSV that Rosetta matches: one variable per row. */

export interface RosettaCsvRow {
  description: string;
  /** The study's own variable name. */
  name?: string;
  /** Allowed values or answer choices. */
  values?: string;
}

/** Splits CSV text into cells. Unlike parseCSV, quoted cells may contain line breaks. */
function readCells(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const endCell = () => {
    row.push(cell.trim());
    cell = "";
  };
  const endRow = () => {
    endCell();
    if (row.some(Boolean)) rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char !== '"') cell += char;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (char === '"' && cell.trim() === "") {
      cell = "";
      quoted = true;
    } else if (char === ",") endCell();
    else if (char === "\n") endRow();
    else if (char !== "\r") cell += char;
  }
  endRow();
  return rows;
}

const DESCRIPTION = /^(variable |element |item |field )?(description|label|question|question text)$/;
const NAME = /^(name|variable|column|item|element|field|(variable|column|item|element|field) name|variable \/ field name)$/;
const VALUES = /^(values|value range|allowed values|permissible values|(answer |response )?(options|choices)|coding|choices, calculations.*)$/;

/**
 * Uses the header row to find the description, name and values columns (a REDCap
 * data dictionary works as it is). Without a recognised header, the first column
 * is the description.
 */
export function readRosettaCsv(text: string): RosettaCsvRow[] {
  const rows = readCells(text.replace(/^\uFEFF/, ""));
  if (rows.length === 0) return [];
  const header = rows[0].map((h) => h.toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ").trim());
  const find = (pattern: RegExp) => header.findIndex((h) => pattern.test(h));
  const [description, name, values] = [find(DESCRIPTION), find(NAME), find(VALUES)];
  const hasHeader = description >= 0 || (name >= 0 && header.length > 1);
  const clean = (value: string | undefined) => (value ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

  return (hasHeader ? rows.slice(1) : rows)
    .map((row) => {
      if (!hasHeader) return { description: clean(row[0]) };
      const variable = name >= 0 ? clean(row[name]) : "";
      return {
        description: (description >= 0 ? clean(row[description]) : "") || variable.replace(/_/g, " "),
        name: variable || undefined,
        values: (values >= 0 && clean(row[values])) || undefined,
      };
    })
    .filter((row) => row.description);
}

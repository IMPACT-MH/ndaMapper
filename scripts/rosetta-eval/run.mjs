/**
 * Scores Rosetta's NDA matching on cases with known answers. Uses the real Claude
 * API, so each run costs money; the server logs the exact usage.
 *
 *   node scripts/rosetta-eval/run.mjs <server url> <access code> [single|csv|all] [tuned|fresh] [output.json]
 *
 * Start the server with raised RESEARCH_RATE_ROSETTA_* and RESEARCH_CONCURRENCY_*.
 */
import { writeFileSync } from "node:fs";
import * as cases from "./cases.mjs";

const [base, code, what = "all", set = "tuned", out] = process.argv.slice(2);
const [single, csvs] = set === "fresh" ? [cases.freshSingle, cases.freshCsvs] : [cases.single, cases.csvs];
const api = `${base}/api/v1/research`;
const headers = { "content-type": "application/json", origin: new URL(base).origin };

const login = await fetch(`${api}/session`, { method: "POST", headers, body: JSON.stringify({ code }) });
if (!login.ok) throw new Error(`Sign-in failed: ${login.status}`);
headers.cookie = login.headers.get("set-cookie").split(";")[0];

async function post(path, body) {
  const res = await fetch(`${api}/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${path} ${res.status}: ${await res.text()}`);
  return res.json();
}

async function pool(items, size, fn) {
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }));
  return results;
}

/** Whether a result is presented to the user as a good match. */
const claimed = (r) =>
  r.fit !== undefined ? r.fit === "exact" || r.fit === "strong" : r.descriptionOverlap >= 0.4 || r.score >= 10;

function grade([description, accepted, structures], results) {
  const names = results.map((r) => r.name.toLowerCase());
  if (accepted.length === 0) return { description, none: true, ok: !results.some(claimed), got: names.slice(0, 3) };
  const rank = names.findIndex((n) => accepted.includes(n)) + 1;
  return {
    description, rank, got: names.slice(0, 5), fit: results[0]?.fit,
    structure: structures ? rank === 1 && structures.includes(results[0].dataStructures[0]) : null,
    top: results[0]?.dataStructures[0],
  };
}

function report(label, grades) {
  const known = grades.filter((g) => !g.none);
  const none = grades.filter((g) => g.none);
  const withStructure = known.filter((g) => g.structure !== null);
  const pct = (n, d) => (d ? `${n}/${d} (${Math.round((100 * n) / d)}%)` : "-");
  console.log(
    `${label.padEnd(28)} first ${pct(known.filter((g) => g.rank === 1).length, known.length)}` +
      `  top 5 ${pct(known.filter((g) => g.rank > 0 && g.rank <= 5).length, known.length)}` +
      `  right structure ${pct(withStructure.filter((g) => g.structure).length, withStructure.length)}` +
      `  no-match honesty ${pct(none.filter((g) => g.ok).length, none.length)}`
  );
}

async function matchCsv(rows) {
  const plan = await fetch(`${api}/rosetta/plan`, {
    method: "POST", headers, body: JSON.stringify({ rows: rows.map(([description]) => ({ description })) }),
  });
  // Versions without CSV planning match every row alone
  if (plan.status === 404) return pool(rows, 6, async ([description]) => (await post("rosetta", { description })).results);
  if (!plan.ok) throw new Error(`plan ${plan.status}: ${await plan.text()}`);
  const { batches } = await plan.json();
  const results = rows.map(() => []);
  await pool(batches, 4, async (batch) => {
    const body = { label: batch.label, structures: batch.structures, rows: batch.rows.map((r) => ({ ...r, description: rows[r.row][0] })) };
    for (const m of (await post("rosetta/match", body)).rows) results[m.row] = m.results;
  });
  return results;
}

const all = {};
const started = Date.now();
if (what !== "csv") {
  all.single = await pool(single, 8, async (c) => grade(c, (await post("rosetta", { description: c[0] })).results));
  report("single searches", all.single);
}
if (what !== "single") {
  await Promise.all(Object.entries(csvs).map(async ([name, rows]) => {
    const results = await matchCsv(rows);
    all[name] = rows.map((c, i) => grade(c, results[i]));
  }));
  for (const name of Object.keys(csvs)) report(`CSV: ${name}`, all[name]);
}
console.log(`${Math.round((Date.now() - started) / 1000)} s`);
for (const [name, grades] of Object.entries(all)) {
  for (const g of grades.filter((g) => (g.none ? !g.ok : g.rank !== 1 || g.structure === false))) {
    console.log(`  [${name}] "${g.description}" -> ${g.got.join(", ") || "(nothing)"}${g.structure === false ? ` in ${g.top}` : ""}`);
  }
}
if (out) writeFileSync(out, JSON.stringify(all, null, 1));

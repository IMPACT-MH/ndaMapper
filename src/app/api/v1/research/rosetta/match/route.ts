import { withResearch } from "@/lib/research/guard";
import { researchJson } from "@/lib/research/responses";
import { clippedText, csvRows, list, shortName } from "@/lib/research/validate";
import { matchBatch, MAX_BATCH_ROWS } from "@/lib/rosettaBatch";

/** Matches one batch of related CSV rows. Part of the "rosetta" feature. */
export const POST = withResearch("rosetta", async (ctx, body) => {
  const structures = list(body.structures, "structures", 3).map((s) => shortName(s, "structures"));
  const rows = csvRows(body.rows, MAX_BATCH_ROWS);
  return researchJson(await matchBatch(ctx, clippedText(body.label, "label", 80), structures, rows));
});

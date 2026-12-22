import { withResearch } from "@/lib/research/guard";
import { researchJson } from "@/lib/research/responses";
import { getElementIndex } from "@/lib/elementIndex";
import { badRequest, clippedText, csvRows, list, shortName } from "@/lib/research/validate";
import { matchBatch, MAX_BATCH_ROWS } from "@/lib/rosettaBatch";
import { loadStructures } from "@/lib/rosettaMatch";

/** Matches one batch of related CSV rows. Part of the "rosetta" feature. */
export const POST = withResearch("rosetta", async (ctx, body) => {
  const structures = list(body.structures, "structures", 3).map((s) => shortName(s, "structures"));
  const rows = csvRows(body.rows, MAX_BATCH_ROWS);
  // A guessed structure may not exist, but one the user typed must
  if (body.structureRequired === true && (await loadStructures(await getElementIndex(), structures)).length === 0) {
    throw badRequest(`Structure ${structures.join(", ")} could not be found in NDA. Check the name and try again.`);
  }
  return researchJson(await matchBatch(ctx, clippedText(body.label, "label", 80), structures, rows));
});

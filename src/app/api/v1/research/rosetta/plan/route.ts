import { withResearch } from "@/lib/research/guard";
import { researchJson } from "@/lib/research/responses";
import { csvRows } from "@/lib/research/validate";
import { planCsv } from "@/lib/rosettaBatch";

export type { CsvBatch } from "@/lib/rosettaBatch";

/** Groups the rows of a CSV before they are matched. Part of the "rosetta" feature. */
export const POST = withResearch("rosetta", async (ctx, body) =>
  researchJson(await planCsv(ctx, csvRows(body.rows, 100)))
);

import { loadMissionContext, loadSitesContext } from "@/lib/researchContext";
import { limit } from "@/lib/research/config";
import { withResearch, type JsonObject } from "@/lib/research/guard";
import { SONNET, streamText } from "@/lib/research/llm";
import { NO_STORE } from "@/lib/research/responses";
import {
  clippedText,
  conversationHistory,
  list,
  objectList,
  requiredText,
  shortName,
  textList,
} from "@/lib/research/validate";

const DEADLINE_MS = 90_000;
const MAX_FIELDS = 20;
const MAX_SAMPLE_VALUES = 8;

function asObject(value: unknown): JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : {};
}

/** Everything here is caller-supplied text, so each part is validated and clipped. */
function describeDataset(dataset: JsonObject): string {
  const name = shortName(asObject(dataset.structure).shortName);
  const schema = objectList(dataset.schema, "mockDatasets schema", 5000);
  const rows = list(dataset.rows, "mockDatasets rows", 5000);
  const fields = schema.slice(0, MAX_FIELDS).map((e) => clippedText(e.name, "schema name", 64));
  const sampleRow = asObject(rows[0]);
  const sample = Object.fromEntries(
    fields.slice(0, MAX_SAMPLE_VALUES).map((f) => [f, String(sampleRow[f] ?? "").slice(0, 100)])
  );
  return `### ${name} (${rows.length} rows)
Fields: ${fields.join(", ")}${schema.length > MAX_FIELDS ? ` ... (${schema.length - MAX_FIELDS} more)` : ""}
Sample row: ${JSON.stringify(sample)}`;
}

export const POST = withResearch("analyze", async (ctx, body) => {
  const maxStructures = limit("RESEARCH_MAX_STRUCTURES");
  const question = requiredText(body, "question", limit("RESEARCH_MAX_QUESTION_CHARS"));
  const history = conversationHistory(body.conversationHistory);
  const structures = objectList(body.selectedStructures, "selectedStructures", maxStructures).map((s) => ({
    shortName: shortName(s.shortName),
    title: clippedText(s.title, "title", 200),
    sites: textList(s.submittedByProjects, "submittedByProjects", 100),
  }));
  const datasetSummary = objectList(body.mockDatasets, "mockDatasets", maxStructures)
    .map(describeDataset)
    .join("\n\n");

  const allSites = new Set(structures.flatMap((s) => s.sites));
  const [missionContext, sitesContext] = await Promise.all([
    loadMissionContext(),
    loadSitesContext([...allSites].slice(0, 5)),
  ]);

  const siteContextStr =
    Object.keys(sitesContext).length > 0
      ? "\n## Site Context\n" +
        Object.entries(sitesContext)
          .map(([site, ctx]) => `### ${site}\n${ctx}`)
          .join("\n\n")
      : "";

  const instrumentList = structures.map((s) => `- **${s.shortName}**: ${s.title}`).join("\n");

  const systemPrompt = `You are a biostatistics and mental health research consultant helping researchers plan analyses using the IMPACT-MH database.

${missionContext}${siteContextStr}

## IMPORTANT: Data Context
You are analyzing SYNTHETIC mock data generated from NDA schema definitions. This data is for research planning and proof-of-concept purposes only. Real findings will require access to actual participant data.

## Selected Instruments
${instrumentList}

## Mock Dataset Summary
${datasetSummary}

## Your Role
1. Interpret the researcher's question in the context of the selected instruments and mock data
2. Describe what patterns you observe in the synthetic data (while clearly noting it's mock data)
3. Suggest what real findings might look like and what statistical approaches would be appropriate
4. Note any limitations or considerations for the analysis plan
5. After your main response, end with a <charts> block containing JSON chart configurations

## Chart Format
End your response with exactly this format (do not include it mid-response):
<charts>[
  {
    "id": "unique-id",
    "type": "bar" | "histogram" | "scatter",
    "title": "Chart title",
    "xField": "field_name",
    "yField": "field_name (required for bar and scatter only)",
    "groupByField": "optional_group_field"
  }
]</charts>

Chart type rules — follow these strictly:
- Use **"histogram"** for any continuous numeric field (age, reaction time, scale total scores, counts, durations). A histogram bins values into ranges; it does NOT need a yField.
- Use **"bar"** only for categorical fields (sex, site, diagnosis, yes/no columns). Bar charts require a yField (usually the same field, used for counting).
- Use **"scatter"** when the researcher asks about the relationship between two numeric variables (e.g. age vs. score). Requires both xField and yField.

When the researcher explicitly requests a histogram, ALWAYS use type "histogram".
Suggest 1–3 charts that are most informative given the question and available fields.`;

  // Resolves after the first event, so provider errors still get a proper status
  const text = await streamText(
    ctx,
    {
      model: SONNET,
      max_tokens: 2048,
      system: systemPrompt,
      messages: [...history, { role: "user", content: question }],
    },
    DEADLINE_MS
  );

  const encoder = new TextEncoder();
  const releaseSlot = ctx.holdSlot();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await text.next();
        if (done) {
          releaseSlot();
          controller.close();
        } else {
          controller.enqueue(encoder.encode(value));
        }
      } catch (err) {
        releaseSlot();
        controller.error(err);
      }
    },
    async cancel() {
      releaseSlot();
      await text.return();
    },
  });

  return new Response(stream, {
    headers: {
      ...NO_STORE,
      "Content-Type": "text/plain; charset=utf-8",
      "X-Accel-Buffering": "no",
    },
  });
});

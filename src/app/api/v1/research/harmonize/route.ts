import type Anthropic from "@anthropic-ai/sdk";
import { limit } from "@/lib/research/config";
import { withResearch } from "@/lib/research/guard";
import { createMessage, SONNET } from "@/lib/research/llm";
import { ResearchError, researchJson } from "@/lib/research/responses";
import { badRequest, clippedText, objectList, requiredText, shortName, textList } from "@/lib/research/validate";
import { generateHarmonizedDataset } from "@/lib/mockDataGenerator";
import type { HarmonizeResponse, ConstructGroup, DataElement } from "@/types";

import { NDAR_SUBJECT01_FIELDS } from "@/utils/ndaConstants";

export const POST = withResearch("harmonize", async (ctx, body) => {
  const question = requiredText(body, "question", limit("RESEARCH_MAX_QUESTION_CHARS"));
  const structures = objectList(body.structures, "structures", limit("RESEARCH_MAX_STRUCTURES")).map((s) => ({
    shortName: shortName(s.shortName),
    title: clippedText(s.title, "title", 200),
    sites: textList(s.sites, "sites", 100),
    dataElements: objectList(s.dataElements, "dataElements", 5000).map((el): DataElement => ({
      name: shortName(el.name, "element name"),
      type: clippedText(el.type, "element type", 64),
      description: clippedText(el.description, "element description", 300),
      valueRange: clippedText(el.valueRange, "element valueRange", 300),
    })),
  }));
  if (structures.length < 2) throw badRequest("At least two structures are required for harmonization.");

  // Build {shortName}_{elementName} → DataElement map for value generation
  const elementsByKey = new Map<string, DataElement>();
  for (const s of structures) {
    for (const el of s.dataElements ?? []) {
      elementsByKey.set(`${s.shortName}_${el.name}`, el);
    }
  }

  // Compact instrument summary for LLM (cap at 80 elements each)
  const instrumentSummary = structures.map((s) => ({
    shortName: s.shortName,
    title: s.title,
    sites: s.sites?.slice(0, 5),
    elements: (s.dataElements ?? []).filter((el) => !NDAR_SUBJECT01_FIELDS.has(el.name.toLowerCase())).slice(0, 80).map((el) => ({
      name: el.name,
      description: el.description,
      type: el.type,
      valueRange: el.valueRange,
    })),
    totalElements: s.dataElements?.length ?? 0,
  }));

  const buildCrosswalkTool: Anthropic.Tool = {
    name: "build_crosswalk",
    description: "Identify shared constructs across instruments and map specific elements to each",
    input_schema: {
      type: "object" as const,
      properties: {
        constructs: {
          type: "array",
          items: {
            type: "object",
            properties: {
              constructName: { type: "string" },
              domain: { type: "string" },
              mappings: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    shortName: { type: "string" },
                    elementName: { type: "string" },
                    description: { type: "string" },
                    mappingConfidence: { type: "string", enum: ["direct", "partial", "proxy"] },
                  },
                  required: ["shortName", "elementName", "mappingConfidence"],
                },
              },
            },
            required: ["constructName", "domain", "mappings"],
          },
        },
        summary: { type: "string" },
        reasoning: { type: "string" },
      },
      required: ["constructs", "summary", "reasoning"],
    },
  };

  let constructs: ConstructGroup[] = [];
  let summary = "";
  let reasoning = "";

  try {
    const message = await createMessage(ctx, {
      model: SONNET,
      max_tokens: 4096,
      tools: [buildCrosswalkTool],
      tool_choice: { type: "tool", name: "build_crosswalk" },
      messages: [{
        role: "user" as const,
        content: `Research question: "${question}"

Harmonize data elements across ${structures.length} instruments. For each construct:
- Only include an instrument mapping if it has an element that genuinely measures that construct
- Only include constructs where at least 2 different instruments have a relevant element
- Prefer direct and partial mappings over proxy
- Do NOT include universal administrative fields (subjectkey, src_subject_id, interview_age, interview_date, sex) — these appear in every NDA structure and are not meaningful cross-instrument constructs

Instruments and elements:
${JSON.stringify(instrumentSummary)}`,
      }],
    }, 90_000);

    const toolBlock = message.content.find((b) => b.type === "tool_use");
    if (!toolBlock || toolBlock.type !== "tool_use") throw new Error("No tool_use block in response");

    const parsed = toolBlock.input as { constructs: ConstructGroup[]; summary: string; reasoning: string };
    constructs = parsed.constructs ?? [];
    summary = parsed.summary ?? "";
    reasoning = parsed.reasoning ?? "";

    // Validate: only keep mappings where shortName and elementName actually exist in input
    const validShortNames = new Set(structures.map((s) => s.shortName.toLowerCase()));
    const elementSetByStructure = new Map<string, Set<string>>();
    for (const s of structures) {
      elementSetByStructure.set(
        s.shortName.toLowerCase(),
        new Set((s.dataElements ?? []).map((el) => el.name.toLowerCase()))
      );
    }

    constructs = constructs
      .map((c) => ({
        ...c,
        mappings: c.mappings.filter((m) => {
          const snLow = m.shortName.toLowerCase();
          return !NDAR_SUBJECT01_FIELDS.has(m.elementName.toLowerCase()) &&
            validShortNames.has(snLow) &&
            elementSetByStructure.get(snLow)?.has(m.elementName.toLowerCase());
        }),
      }))
      .filter((c) => new Set(c.mappings.map((m) => m.shortName)).size >= 2);

  } catch (err) {
    if (err instanceof ResearchError) throw err;
    console.error("LLM harmonize error:", err);
    throw new ResearchError(502, "upstream_error", "Failed to build crosswalk. Please try again.");
  }

  const harmonizedDataset = generateHarmonizedDataset(constructs, elementsByKey, 50);

  const responseBody: HarmonizeResponse = { constructs, summary, reasoning, harmonizedDataset };
  return researchJson(responseBody);
});

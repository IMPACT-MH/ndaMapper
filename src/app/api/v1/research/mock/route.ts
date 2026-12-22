import { generateMockDataset, generateSubjectPool } from "@/lib/mockDataGenerator";
import { limit } from "@/lib/research/config";
import { withResearch } from "@/lib/research/guard";
import { researchJson } from "@/lib/research/responses";
import { badRequest, list, shortName as validShortName } from "@/lib/research/validate";
import type { DataElement, DataStructure, MockDataset } from "@/types";

const ROWS_PER_STRUCTURE = 50;

async function fetchDataElements(shortName: string): Promise<DataElement[]> {
  try {
    const response = await fetch(
      `https://nda.nih.gov/api/datadictionary/datastructure/${encodeURIComponent(shortName)}`,
      { signal: AbortSignal.timeout(10000) }
    );
    if (!response.ok) return [];
    const data = await response.json() as { dataElements?: DataElement[] };
    return data.dataElements ?? [];
  } catch {
    return [];
  }
}

export const POST = withResearch("mock", async (_ctx, body) => {
  const selectedStructures = list(
    body.selectedStructures,
    "selectedStructures",
    limit("RESEARCH_MAX_STRUCTURES")
  ).map((name) => validShortName(name, "selectedStructures"));
  if (selectedStructures.length === 0) throw badRequest("Select at least one structure.");

  // Generate a shared subject pool so all datasets have the same subjects
  const subjectPool = generateSubjectPool(ROWS_PER_STRUCTURE);

  const datasets = await Promise.all(
    selectedStructures.map(async (shortName): Promise<MockDataset | null> => {
      const dataElements = await fetchDataElements(shortName);
      if (dataElements.length === 0) return null;

      const structure: DataStructure = {
        shortName,
        title: shortName,
        dataElements,
      };

      return generateMockDataset(structure, ROWS_PER_STRUCTURE, subjectPool);
    })
  );

  const validDatasets = datasets.filter((d): d is MockDataset => d !== null);

  return researchJson(validDatasets);
});

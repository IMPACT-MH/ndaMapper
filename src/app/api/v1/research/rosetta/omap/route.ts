import { limit } from "@/lib/research/config";
import { withResearch } from "@/lib/research/guard";
import { researchJson } from "@/lib/research/responses";
import { integerList, requiredText } from "@/lib/research/validate";
import { runOmapSearch } from "@/lib/omapSearch";

export type { OmapResult } from "@/lib/omapSearch";

export const POST = withResearch("rosetta/omap", async (ctx, body) => {
    const description = requiredText(body, "description", limit("RESEARCH_MAX_DESCRIPTION_CHARS"));
    const exclude = integerList(body.exclude, "exclude", 200);
    return researchJson(await runOmapSearch(ctx, description, exclude));
});

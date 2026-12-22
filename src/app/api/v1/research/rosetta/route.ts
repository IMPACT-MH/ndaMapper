import { limit } from "@/lib/research/config";
import { withResearch } from "@/lib/research/guard";
import { researchJson } from "@/lib/research/responses";
import { textList, requiredText } from "@/lib/research/validate";
import { runRosettaSearch } from "@/lib/rosettaSearch";

export type { RosettaResult } from "@/lib/rosettaSearch";

export const POST = withResearch("rosetta", async (ctx, body) => {
    const description = requiredText(body, "description", limit("RESEARCH_MAX_DESCRIPTION_CHARS"));
    const exclude = textList(body.exclude, "exclude", 200);
    return researchJson(await runRosettaSearch(ctx, description, exclude));
});

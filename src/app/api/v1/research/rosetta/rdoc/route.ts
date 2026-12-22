import { limit } from "@/lib/research/config";
import { withResearch } from "@/lib/research/guard";
import { researchJson } from "@/lib/research/responses";
import { textList, requiredText } from "@/lib/research/validate";
import { runRdocSearch } from "@/lib/rdocSearch";

export type { RdocResult } from "@/lib/rdocSearch";

export const POST = withResearch("rosetta/rdoc", async (ctx, body) => {
    const description = requiredText(body, "description", limit("RESEARCH_MAX_DESCRIPTION_CHARS"));
    const exclude = textList(body.exclude, "exclude", 200);
    return researchJson(await runRdocSearch(ctx, description, exclude));
});

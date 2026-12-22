import type { NextRequest } from "next/server";
import { requireSecrets } from "@/lib/research/config";
import { readHistory } from "@/lib/research/editHistory";
import { assertSameOrigin } from "@/lib/research/guard";
import { ResearchError, researchErrorResponse, researchJson } from "@/lib/research/responses";
import { readSession } from "@/lib/research/session";
import { badRequest } from "@/lib/research/validate";

export const dynamic = "force-dynamic";

/** The history of changes to tags and titles, newest first. Needs the access code, like editing. */
export async function GET(request: NextRequest): Promise<Response> {
  try {
    const secrets = requireSecrets();
    assertSameOrigin(request, secrets);
    if (!readSession(request, secrets)) {
      throw new ResearchError(401, "auth_required", "Enter the access code to see the history.");
    }
    const param = (name: string, pattern: RegExp) => {
      const value = request.nextUrl.searchParams.get(name);
      if (!value) return undefined;
      if (!pattern.test(value)) throw badRequest(`${name} is not valid.`);
      return value;
    };
    const before = param("before", /^\d{1,15}$/);
    return researchJson(
      readHistory({
        structure: param("structure", /^\w{1,64}$/),
        tagType: param("tagType", /^(Category|Data Type)$/),
        action: param("action", /^[a-z]{1,10}$/),
        before: before ? Number(before) : undefined,
      })
    );
  } catch (err) {
    if (!(err instanceof ResearchError)) console.error("[research] reading the edit history failed:", err);
    return researchErrorResponse(err);
  }
}

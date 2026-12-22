import { NextResponse } from "next/server";
import { ResearchError, researchErrorResponse } from "@/lib/research/responses";
import { NDA_DATA_STRUCTURES } from "@/const";
import { cache, cacheTimestamp, CACHE_DURATION, setCache } from "./cache";

function publicJson(data: unknown, headers: Record<string, string>): NextResponse {
  return NextResponse.json(data, { headers });
}

// Server-side cached proxy for NDA's public bulk data dictionary.
// Fetching this directly from the browser (one request per open tab) was
// triggering 429s from nda.nih.gov; routing every client through this single
// cached endpoint keeps real upstream request volume low.
// Lives under /research because in production nginx only routes
// /api/v1/research/* to this Next app; other /api/* paths go to the
// IMPACT-MH backend and would 404. Public on purpose (the data dictionary loads
// it without a session); it takes no input and never calls the LLM.
export async function GET(): Promise<NextResponse> {
  try {
    const now = Date.now();
    if (cache && now - cacheTimestamp < CACHE_DURATION) {
      return publicJson(cache, {
        "Cache-Control": "public, s-maxage=600, stale-while-revalidate=1200",
        "X-Cache": "HIT",
      });
    }

    const response = await fetch(NDA_DATA_STRUCTURES, {
      headers: { Accept: "application/json" },
    });

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const data = await response.json();
    setCache(data);

    return publicJson(data, {
      "Cache-Control": "public, s-maxage=600, stale-while-revalidate=1200",
      "X-Cache": "MISS",
    });
  } catch (error) {
    console.error("Error fetching NDA data structures:", error);
    return researchErrorResponse(
      new ResearchError(502, "upstream_error", "Failed to fetch NDA data structures")
    );
  }
}

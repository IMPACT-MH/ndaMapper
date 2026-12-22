import "server-only";
import { NextResponse } from "next/server";
import type { ResearchErrorCode } from "@/types";

/** An error whose message is safe to show to the caller. */
export class ResearchError extends Error {
  constructor(
    readonly status: number,
    readonly code: ResearchErrorCode,
    message: string,
    readonly retryAfter?: number // seconds
  ) {
    super(message);
    this.name = "ResearchError";
  }
}

/**
 * Errors that must not be replaced by a lower-quality fallback result.
 * Transient upstream failures and unparseable model output still may be.
 */
export function isFatalResearchError(err: unknown): boolean {
  return (
    err instanceof ResearchError &&
    err.code !== "upstream_error" &&
    err.code !== "upstream_timeout"
  );
}

// These routes are same-origin only, so they deliberately send no CORS headers.
export const NO_STORE = { "Cache-Control": "no-store" };

export function researchJson(data: unknown, init: ResponseInit = {}): NextResponse {
  return NextResponse.json(data, {
    ...init,
    headers: { ...NO_STORE, ...(init.headers as Record<string, string> | undefined) },
  });
}

export function researchErrorResponse(err: unknown): NextResponse {
  const known =
    err instanceof ResearchError
      ? err
      : new ResearchError(500, "server_error", "Something went wrong. Please try again.");
  return researchJson(
    {
      error: known.message,
      code: known.code,
      ...(known.retryAfter !== undefined && { retryAfter: known.retryAfter }),
    },
    {
      status: known.status,
      headers: known.retryAfter !== undefined ? { "Retry-After": String(known.retryAfter) } : {},
    }
  );
}

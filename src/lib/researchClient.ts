import type { ResearchErrorCode } from "@/types";

/** Fired when the server says the session is missing or expired. */
export const AUTH_REQUIRED_EVENT = "research-auth-required";

export class ResearchApiError extends Error {
  constructor(
    message: string,
    readonly code: ResearchErrorCode | "unknown",
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = "ResearchApiError";
  }
}

export async function toApiError(res: Response): Promise<ResearchApiError> {
  let body: { error?: string; code?: ResearchErrorCode; retryAfter?: number } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    /* for example an HTML error page from the proxy */
  }
  const seconds = body.retryAfter ?? Number(res.headers.get("retry-after"));
  return new ResearchApiError(
    body.error ?? (res.status === 429 ? "Too many requests." : `The request failed (${res.status}).`),
    body.code ?? (res.status === 429 ? "rate_limited" : "unknown"),
    seconds > 0 ? seconds * 1000 : undefined
  );
}

/** POSTs to /api/v1/research/{path} and throws a ResearchApiError on any failure status. */
export async function researchFetch(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  const res = await fetch(`/api/v1/research/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (res.ok) return res;
  const error = await toApiError(res);
  if (error.code === "auth_required") window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
  throw error;
}

export function describeError(err: unknown): string {
  if (err instanceof ResearchApiError && err.code === "rate_limited" && err.retryAfterMs) {
    return `${err.message} (Try again in ${Math.ceil(err.retryAfterMs / 1000)} seconds.)`;
  }
  return err instanceof Error ? err.message : String(err);
}

/** Resolves after ms, or as soon as the signal aborts. */
export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish);
  });
}

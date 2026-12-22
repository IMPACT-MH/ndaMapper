import { AUTH_REQUIRED_EVENT, toApiError } from "@/lib/researchClient";
import type { ResearchSessionStatus } from "@/types";

/** Thrown when the user closes the access code dialog instead of entering a code. */
export class EditCancelledError extends Error {
  constructor() {
    super("The change was not saved. Enter the access code to make changes.");
    this.name = "EditCancelledError";
  }
}

type AccessPrompt = () => Promise<boolean>;
let showPrompt: AccessPrompt | null = null;
let openPrompt: Promise<boolean> | null = null;

/** Called by the dialog when it mounts. Returns the cleanup function. */
export function registerAccessPrompt(prompt: AccessPrompt): () => void {
  showPrompt = prompt;
  return () => {
    if (showPrompt === prompt) showPrompt = null;
  };
}

/** Requests that fail together share one dialog. */
function askForCode(): Promise<boolean> {
  if (!showPrompt) return Promise.resolve(false);
  window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
  openPrompt ??= showPrompt().finally(() => {
    openPrompt = null;
  });
  return openPrompt;
}

/** Call before showing edit controls. Resolves to false if the user cancels. */
export async function ensureEditAccess(): Promise<boolean> {
  try {
    const res = await fetch("/api/v1/research/session");
    if (res.ok && ((await res.json()) as ResearchSessionStatus).authenticated) return true;
  } catch {
    /* the dialog reports connection problems */
  }
  return askForCode();
}

/**
 * Sends a change to shared data and returns the parsed reply. Throws on any
 * failure. If the session has expired, asks for the code and tries once more.
 */
export async function sendEdit(method: "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`/api/v1/research/edits${path}`, {
      method,
      ...(body !== undefined && {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
    if (res.ok) return (await res.json()) as unknown;
    const error = await toApiError(res);
    if (error.code !== "auth_required" || attempt > 0) throw error;
    if (!(await askForCode())) throw new EditCancelledError();
  }
}

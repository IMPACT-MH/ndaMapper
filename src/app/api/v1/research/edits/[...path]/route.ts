import type { NextRequest } from "next/server";
import { clearCache } from "@/app/api/v1/data-structures/cache";
import { makeHttpsRequest } from "@/lib/api-client";
import { backendApiUrl, limit, requireSecrets } from "@/lib/research/config";
import { describeEdit, finishRecord, startRecord } from "@/lib/research/editHistory";
import { assertSameOrigin, clientIp, readJsonObject } from "@/lib/research/guard";
import { ResearchError, researchErrorResponse, researchJson } from "@/lib/research/responses";
import { readSession } from "@/lib/research/session";
import { consumeRate } from "@/lib/research/usageStore";

/**
 * Changes to shared data: tags (categories and data types) and structure titles.
 * They live under /research because nginx sends every other /api path straight to
 * the backend, which has no access check. nginx must refuse these same edits on
 * the public backend paths, or this check can be skipped.
 */

const ID = "[A-Za-z0-9_-]{1,64}";
const ALLOWED: Record<string, RegExp> = {
  POST: /^tags(\/assign|\/remove)?$/,
  PUT: new RegExp(`^(tags/${ID}|data-structures/${ID}/title)$`),
  DELETE: new RegExp(`^tags/${ID}$`),
};
const MAX_BODY_BYTES = 8192;
const TIMEOUT_MS = 15_000;

interface RouteContext {
  params: Promise<{ path: string[] }>;
}

async function handleEdit(request: NextRequest, context: RouteContext): Promise<Response> {
  try {
    const secrets = requireSecrets();
    assertSameOrigin(request, secrets);
    const session = readSession(request, secrets);
    if (!session) throw new ResearchError(401, "auth_required", "Enter the access code to make changes.");

    const { method } = request;
    const path = (await context.params).path.join("/");
    if (!ALLOWED[method]?.test(path)) throw new ResearchError(404, "invalid_request", "Unknown edit.");

    const ip = clientIp(request);
    const windowMs = 60_000;
    consumeRate(
      [
        { key: `EDITS:sid:${session.sid}`, windowMs, max: limit("RESEARCH_RATE_EDITS_PER_MIN_SESSION") },
        { key: `EDITS:ip:${ip}`, windowMs, max: limit("RESEARCH_RATE_EDITS_PER_MIN_IP") },
      ],
      "Too many changes. Please wait a moment and try again."
    );

    const body = method === "DELETE" ? undefined : await readJsonObject(request, MAX_BODY_BYTES);
    const log = (status: number | string) =>
      console.log(
        JSON.stringify({ event: "shared_edit", time: new Date().toISOString(), sid: session.sid, ip, method, path, body, status })
      );
    const edit = await describeEdit(method, path, body);
    const record = edit && startRecord(session.sid, edit);
    return await forward(method, path, body, log, (outcome, tagId) => {
      if (record) finishRecord(record, outcome, tagId);
    });
  } catch (err) {
    if (!(err instanceof ResearchError)) console.error("[research] edit failed:", err);
    return researchErrorResponse(err);
  }
}

async function forward(
  method: string,
  path: string,
  body: Record<string, unknown> | undefined,
  log: (status: number | string) => void,
  finish: (outcome: "saved" | "refused", tagId?: string) => void
): Promise<Response> {
  const payload = body && JSON.stringify(body);
  let status: number;
  let text: string;
  try {
    const res = await makeHttpsRequest(`${backendApiUrl()}/${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(payload && { "Content-Length": String(Buffer.byteLength(payload)) }),
      },
      body: payload,
      timeout: TIMEOUT_MS,
    });
    status = res.status ?? 502;
    text = await res.text();
  } catch (err) {
    // The backend may still have applied the change
    log("no_response");
    console.error("[research] backend did not answer an edit:", err);
    throw new ResearchError(502, "upstream_error", "The IMPACT-MH backend did not respond. Reload to check whether the change was saved.");
  }
  log(status);

  let data: unknown = null;
  try {
    data = text.trim() ? JSON.parse(text) : null;
  } catch {
    /* some replies are plain text */
  }
  if (status < 200 || status >= 300) {
    // After a 5xx the change may or may not have been made, so its record stays unconfirmed
    if (status < 500) finish("refused");
    const detail = (data as { error?: unknown } | null)?.error;
    const message = typeof detail === "string" ? detail.slice(0, 300) : `The IMPACT-MH backend refused the change (${status}).`;
    // 401 and 403 are kept for this app's own session check
    const passThrough = status >= 400 && status < 500 && status !== 401 && status !== 403;
    throw new ResearchError(passThrough ? status : 502, "upstream_error", message);
  }
  const id = (data as { id?: unknown } | null)?.id;
  finish("saved", path === "tags" && typeof id === "string" ? id : undefined);
  if (path.startsWith("data-structures/")) clearCache();
  return researchJson(data);
}

export { handleEdit as POST, handleEdit as PUT, handleEdit as DELETE };

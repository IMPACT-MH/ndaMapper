import "server-only";
import { isIP } from "net";
import type { NextRequest } from "next/server";
import { enabledRoutes, limit, requireSecrets, type GatedRoute, type ResearchSecrets } from "./config";
import { readSession } from "./session";
import { acquireSlot, consumeRate } from "./usageStore";
import { ResearchError, researchErrorResponse } from "./responses";

export interface ResearchContext {
  route: string;
  sid: string;
  ip: string;
  /** Aborts when the caller disconnects. */
  signal: AbortSignal;
}

export type JsonObject = Record<string, unknown>;

interface HandlerContext extends ResearchContext {
  /** For streaming handlers: keep the concurrency slot until the returned function is called. */
  holdSlot: () => () => void;
}

let warnedAboutIp = false;

/**
 * The caller's address as set by nginx in X-Real-IP. X-Forwarded-For is never
 * read because callers can forge it. Without X-Real-IP everyone shares one bucket.
 */
export function clientIp(request: NextRequest): string {
  const raw = (request.headers.get("x-real-ip") ?? "").trim().replace(/^::ffff:(?=\d+\.)/i, "");
  const version = isIP(raw);
  if (version === 4) return raw;
  if (version === 6) return ipv6Prefix(raw);
  if (process.env.NODE_ENV === "production" && !warnedAboutIp) {
    warnedAboutIp = true;
    console.warn("[research] X-Real-IP is missing; all callers share one per-IP limit. Check nginx.");
  }
  return "unknown";
}

// One IPv6 customer usually controls a whole /64, so limit by that prefix
function ipv6Prefix(ip: string): string {
  const [head, tail] = ip.toLowerCase().split("%")[0].split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups =
    tail === undefined
      ? left
      : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

export function assertSameOrigin(request: NextRequest, secrets: ResearchSecrets): void {
  const origin = request.headers.get("origin");
  // Browsers always send Origin on cross-site POSTs; non-browser clients may omit it
  if ((origin && origin !== secrets.appOrigin) || request.headers.get("sec-fetch-site") === "cross-site") {
    throw new ResearchError(403, "forbidden_origin", "Requests from this origin are not allowed.");
  }
}

/** Reads a JSON object body, stopping as soon as it exceeds maxBytes. */
export async function readJsonObject(request: NextRequest, maxBytes: number): Promise<JsonObject> {
  const tooLarge = () => new ResearchError(413, "body_too_large", "The request is too large.");
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) throw tooLarge();

  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw tooLarge();
      chunks.push(value);
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ResearchError(400, "invalid_request", "The request body must be valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ResearchError(400, "invalid_request", "The request body must be a JSON object.");
  }
  return parsed as JsonObject;
}

/**
 * Wraps a route handler with every access check. Nothing in the handler runs,
 * and no LLM call is made, unless all of them pass.
 */
export function withResearch(
  route: GatedRoute,
  handler: (ctx: HandlerContext, body: JsonObject) => Promise<Response>
): (request: NextRequest) => Promise<Response> {
  return async (request) => {
    let release: (() => void) | undefined;
    let held = false;
    try {
      const secrets = requireSecrets();
      assertSameOrigin(request, secrets);
      const session = readSession(request, secrets);
      if (!session) {
        throw new ResearchError(401, "auth_required", "Enter the access code to use AI features.");
      }
      if (!enabledRoutes().includes(route)) {
        throw new ResearchError(404, "route_disabled", "This feature is turned off.");
      }

      const ip = clientIp(request);
      const group = route.startsWith("rosetta") ? "ROSETTA" : "HEAVY";
      const windowMs = 60_000;
      consumeRate(
        [
          { key: `${group}:sid:${session.sid}`, windowMs, max: limit(`RESEARCH_RATE_${group}_PER_MIN_SESSION`) },
          { key: `${group}:ip:${ip}`, windowMs, max: limit(`RESEARCH_RATE_${group}_PER_MIN_IP`) },
        ],
        "Too many requests. Please wait a moment and try again."
      );

      const body = await readJsonObject(request, limit("RESEARCH_MAX_BODY_BYTES"));
      const releaseSlot = acquireSlot(session.sid, ip);
      release = releaseSlot;

      return await handler(
        {
          route,
          sid: session.sid,
          ip,
          signal: request.signal,
          holdSlot: () => {
            held = true;
            return releaseSlot;
          },
        },
        body
      );
    } catch (err) {
      held = false;
      if (!(err instanceof ResearchError)) console.error(`[research] ${route} failed:`, err);
      return researchErrorResponse(err);
    } finally {
      if (!held) release?.();
    }
  };
}

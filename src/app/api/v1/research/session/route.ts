import type { NextRequest } from "next/server";
import { enabledRoutes, limit, loadSecrets, requireSecrets } from "@/lib/research/config";
import { assertSameOrigin, clientIp, readJsonObject } from "@/lib/research/guard";
import { ResearchError, researchErrorResponse, researchJson } from "@/lib/research/responses";
import { endSession, isCorrectCode, readSession, startSession } from "@/lib/research/session";
import { consumeRate, releaseRate } from "@/lib/research/usageStore";
import { requiredText } from "@/lib/research/validate";
import type { ResearchSessionStatus } from "@/types";

function status(configured: boolean, authenticated: boolean): ResearchSessionStatus {
  return {
    configured,
    authenticated,
    enabledRoutes: enabledRoutes(),
    maxQuestionChars: limit("RESEARCH_MAX_QUESTION_CHARS"),
    maxDescriptionChars: limit("RESEARCH_MAX_DESCRIPTION_CHARS"),
  };
}

export async function GET(request: NextRequest): Promise<Response> {
  const secrets = loadSecrets();
  return researchJson(status(secrets !== null, secrets !== null && readSession(request, secrets) !== null));
}

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const secrets = requireSecrets();
    assertSameOrigin(request, secrets);
    const code = requiredText(await readJsonObject(request, 1024), "code", 256);
    const ip = clientIp(request);

    // Count the attempt before checking it, so parallel guesses cannot slip past
    // the limit. A correct code gives the attempt back.
    const windowMs = 15 * 60_000;
    const attempt = consumeRate(
      [
        { key: `login-fail:ip:${ip}`, windowMs, max: limit("RESEARCH_LOGIN_FAILS_PER_15MIN_IP") },
        { key: "login-fail:global", windowMs, max: limit("RESEARCH_LOGIN_FAILS_PER_15MIN_GLOBAL") },
      ],
      "Too many incorrect codes. Please wait before trying again."
    );
    if (!isCorrectCode(code, secrets)) {
      console.warn(JSON.stringify({ event: "research_login_failed", time: new Date().toISOString(), ip }));
      throw new ResearchError(401, "invalid_code", "That access code is not correct.");
    }
    releaseRate(attempt);
    consumeRate(
      [{ key: `login:ip:${ip}`, windowMs: 86_400_000, max: limit("RESEARCH_LOGINS_PER_DAY_IP") }],
      "Too many sign-ins from this network today."
    );

    const response = researchJson(status(true, true));
    startSession(response, secrets);
    return response;
  } catch (err) {
    if (!(err instanceof ResearchError)) console.error("[research] session failed:", err);
    return researchErrorResponse(err);
  }
}

export async function DELETE(request: NextRequest): Promise<Response> {
  try {
    const secrets = requireSecrets();
    assertSameOrigin(request, secrets);
    const response = researchJson(status(true, false));
    endSession(response, secrets);
    return response;
  } catch (err) {
    return researchErrorResponse(err);
  }
}

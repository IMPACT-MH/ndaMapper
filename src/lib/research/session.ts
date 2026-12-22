import "server-only";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "crypto";
import type { NextRequest, NextResponse } from "next/server";
import { limit, type ResearchSecrets } from "./config";

const COOKIE_NAME = "research_session";
const COOKIE_PATH = "/api/v1/research";

export interface ResearchSession {
  sid: string;
  iat: number; // seconds
  exp: number; // seconds
  codeHash: string;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest();

function safeEqual(a: string, b: string): boolean {
  // Hash first so inputs of different lengths compare in constant time
  return timingSafeEqual(sha256(a), sha256(b));
}

function sign(payload: string, secrets: ResearchSecrets): string {
  return createHmac("sha256", secrets.sessionSecret).update(payload).digest("base64url");
}

// Keyed, so the readable cookie payload gives nothing to guess the code against
function codeFingerprint(secrets: ResearchSecrets): string {
  return sign(`code:${secrets.accessCode}`, secrets).slice(0, 16);
}

export function isCorrectCode(code: string, secrets: ResearchSecrets): boolean {
  return safeEqual(code.trim(), secrets.accessCode);
}

function verify(token: string | undefined, secrets: ResearchSecrets): ResearchSession | null {
  if (!token) return null;
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  if (!safeEqual(signature, sign(payload, secrets))) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as ResearchSession;
    if (typeof session.sid !== "string" || typeof session.exp !== "number") return null;
    if (session.exp * 1000 <= Date.now()) return null;
    // Changing the access code ends every session issued under the old one
    if (session.codeHash !== codeFingerprint(secrets)) return null;
    return session;
  } catch {
    return null;
  }
}

export function readSession(request: NextRequest, secrets: ResearchSecrets): ResearchSession | null {
  return verify(request.cookies.get(COOKIE_NAME)?.value, secrets);
}

function cookieOptions(secrets: ResearchSecrets) {
  return {
    httpOnly: true,
    secure: secrets.appOrigin.startsWith("https://"),
    sameSite: "strict" as const,
    path: COOKIE_PATH,
  };
}

export function startSession(response: NextResponse, secrets: ResearchSecrets): void {
  const maxAge = limit("RESEARCH_SESSION_TTL_HOURS") * 3600;
  const iat = Math.floor(Date.now() / 1000);
  const session: ResearchSession = {
    sid: randomUUID(),
    iat,
    exp: iat + maxAge,
    codeHash: codeFingerprint(secrets),
  };
  const payload = Buffer.from(JSON.stringify(session)).toString("base64url");
  response.cookies.set(COOKIE_NAME, `${payload}.${sign(payload, secrets)}`, {
    ...cookieOptions(secrets),
    maxAge,
  });
}

export function endSession(response: NextResponse, secrets: ResearchSecrets): void {
  response.cookies.set(COOKIE_NAME, "", { ...cookieOptions(secrets), maxAge: 0 });
}

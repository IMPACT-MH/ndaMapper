import "server-only";
import { ResearchError } from "./responses";

/**
 * All limits for the /api/v1/research routes come from the environment
 * (documented in .env.example). A missing or invalid number falls back to the
 * default below, never to "unlimited". Missing secrets make the routes return 503.
 */

export const ALL_GATED_ROUTES = [
  "suggest",
  "element-harmonize",
  "rosetta",
  "rosetta/omap",
  "rosetta/rdoc",
  "analyze",
  "harmonize",
  "mock",
] as const;

export type GatedRoute = (typeof ALL_GATED_ROUTES)[number];

// analyze, harmonize and mock have no reachable control in the current UI.
const DEFAULT_ENABLED = "suggest,element-harmonize,rosetta,rosetta/omap,rosetta/rdoc";

const NUMBER_DEFAULTS = {
  RESEARCH_SESSION_TTL_HOURS: 12,
  RESEARCH_LOGIN_FAILS_PER_15MIN_IP: 5,
  RESEARCH_LOGIN_FAILS_PER_15MIN_GLOBAL: 50,
  RESEARCH_LOGINS_PER_DAY_IP: 30,
  RESEARCH_RATE_HEAVY_PER_MIN_SESSION: 6,
  RESEARCH_RATE_HEAVY_PER_MIN_IP: 20,
  RESEARCH_RATE_ROSETTA_PER_MIN_SESSION: 30,
  RESEARCH_RATE_ROSETTA_PER_MIN_IP: 60,
  RESEARCH_RATE_PUBMED_PER_MIN_IP: 30,
  RESEARCH_RATE_EDITS_PER_MIN_SESSION: 120,
  RESEARCH_RATE_EDITS_PER_MIN_IP: 240,
  RESEARCH_CONCURRENCY_SESSION: 2,
  RESEARCH_CONCURRENCY_IP: 4,
  RESEARCH_CONCURRENCY_GLOBAL: 8,
  RESEARCH_DAILY_TOKEN_UNITS_SESSION: 2_000_000,
  RESEARCH_DAILY_TOKEN_UNITS_IP: 4_000_000,
  RESEARCH_DAILY_TOKEN_UNITS_GLOBAL: 10_000_000,
  RESEARCH_MAX_OUTPUT_TOKENS: 8192,
  RESEARCH_MAX_QUESTION_CHARS: 2000,
  RESEARCH_MAX_DESCRIPTION_CHARS: 1000,
  RESEARCH_MAX_HISTORY_MESSAGES: 12,
  RESEARCH_MAX_HISTORY_CHARS: 24_000,
  RESEARCH_MAX_STRUCTURES: 8,
  RESEARCH_MAX_ELEMENTS_PER_STRUCTURE: 150,
  RESEARCH_MAX_ELEMENTS_TOTAL: 600,
  RESEARCH_MAX_BODY_BYTES: 65_536,
} as const;

type LimitName = keyof typeof NUMBER_DEFAULTS;

const warned = new Set<string>();
function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`[research] ${message}`);
}

/** A positive integer limit from the environment, or its safe default. */
export function limit(name: LimitName): number {
  const raw = process.env[name]?.trim();
  if (!raw) return NUMBER_DEFAULTS[name];
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    warnOnce(`${name} is not a positive whole number; using ${NUMBER_DEFAULTS[name]}`);
    return NUMBER_DEFAULTS[name];
  }
  return value;
}

export function enabledRoutes(): GatedRoute[] {
  const names = (process.env.RESEARCH_ENABLED_ROUTES ?? DEFAULT_ENABLED)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const name of names) {
    if (!(ALL_GATED_ROUTES as readonly string[]).includes(name)) {
      warnOnce(`RESEARCH_ENABLED_ROUTES contains an unknown route: ${name}`);
    }
  }
  return ALL_GATED_ROUTES.filter((r) => names.includes(r));
}

/** Where edits are sent. Must not be the public site address, which refuses them. */
export function backendApiUrl(): string {
  return (process.env.BACKEND_API_URL?.trim() || "http://localhost:8080/v1").replace(/\/+$/, "");
}

export interface ResearchSecrets {
  accessCode: string;
  sessionSecret: string;
  appOrigin: string;
  usageDbPath: string;
}

/** Returns the required settings, or null (with a server-side warning) if any is unusable. */
export function loadSecrets(): ResearchSecrets | null {
  const accessCode = process.env.RESEARCH_ACCESS_CODE?.trim() ?? "";
  const sessionSecret = process.env.RESEARCH_SESSION_SECRET?.trim() ?? "";
  const usageDbPath = process.env.RESEARCH_USAGE_DB_PATH?.trim() ?? "";
  let appOrigin = "";
  try {
    appOrigin = new URL(process.env.APP_ORIGIN?.trim() ?? "").origin;
  } catch {
    /* reported below */
  }

  const problems: string[] = [];
  if (accessCode.length < 16) problems.push("RESEARCH_ACCESS_CODE (at least 16 characters)");
  if (sessionSecret.length < 32) problems.push("RESEARCH_SESSION_SECRET (at least 32 characters)");
  if (!/^https?:\/\//.test(appOrigin)) problems.push("APP_ORIGIN (for example https://host)");
  if (!usageDbPath) problems.push("RESEARCH_USAGE_DB_PATH");
  if (problems.length > 0) {
    warnOnce(`AI features and editing are disabled. Missing or invalid: ${problems.join(", ")}`);
    return null;
  }
  return { accessCode, sessionSecret, appOrigin, usageDbPath };
}

export function requireSecrets(): ResearchSecrets {
  const secrets = loadSecrets();
  if (!secrets) {
    throw new ResearchError(503, "not_configured", "Access codes are not set up on this server.");
  }
  return secrets;
}

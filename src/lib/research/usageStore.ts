import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { limit, requireSecrets } from "./config";
import { ResearchError } from "./responses";

/**
 * Rate windows and daily budgets live in one SQLite file, so they survive
 * restarts and are shared by every process on this host. They are not shared
 * between hosts: with several load-balancer targets each host has its own limits.
 */

export interface RateRule {
  key: string;
  windowMs: number;
  max: number;
}

export interface Reservation {
  day: string;
  keys: string[];
  units: number;
}

interface GlobalState {
  db?: { path: string; handle: DatabaseSync };
  active: Map<string, number>;
}

// On globalThis so separately bundled route handlers share one instance
const STATE_KEY = Symbol.for("nda.research.state");
const globals = globalThis as unknown as Record<symbol, GlobalState | undefined>;
const state: GlobalState = (globals[STATE_KEY] ??= { active: new Map() });

const DAY_MS = 86_400_000;

function openDb(): DatabaseSync {
  const { usageDbPath } = requireSecrets();
  if (state.db?.path === usageDbPath) return state.db.handle;
  try {
    // getBuiltinModule keeps the bundler from trying to resolve node:sqlite
    const fs = process.getBuiltinModule("node:fs");
    const sqlite = process.getBuiltinModule("node:sqlite");
    fs.closeSync(fs.openSync(usageDbPath, "a", 0o600));
    const handle = new sqlite.DatabaseSync(usageDbPath);
    handle.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS hits (id INTEGER PRIMARY KEY, key TEXT NOT NULL, ts INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS hits_key_ts ON hits (key, ts);
      CREATE TABLE IF NOT EXISTS budget (
        day TEXT NOT NULL, key TEXT NOT NULL, units INTEGER NOT NULL, PRIMARY KEY (day, key)
      );
    `);
    state.db = { path: usageDbPath, handle };
    return handle;
  } catch (err) {
    console.error("[research] cannot open the usage database:", err);
    throw new ResearchError(503, "not_configured", "AI features are temporarily unavailable.");
  }
}

function transaction<T>(fn: (db: DatabaseSync) => T): T {
  const db = openDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Counts one request against every rule, or against none if any rule is full.
 * Returns the ids of the recorded hits so they can be released again.
 */
export function consumeRate(rules: RateRule[], message: string): number[] {
  const now = Date.now();
  return transaction((db) => {
    db.prepare("DELETE FROM hits WHERE ts <= ?").run(now - DAY_MS);
    for (const { key, windowMs, max } of rules) {
      const row = db
        .prepare("SELECT COUNT(*) AS n, MIN(ts) AS oldest FROM hits WHERE key = ? AND ts > ?")
        .get(key, now - windowMs) as { n: number; oldest: number | null };
      if (row.n >= max) {
        const waitMs = (row.oldest ?? now) + windowMs - now;
        throw new ResearchError(429, "rate_limited", message, Math.max(1, Math.ceil(waitMs / 1000)));
      }
    }
    const insert = db.prepare("INSERT INTO hits (key, ts) VALUES (?, ?)");
    return rules.map(({ key }) => Number(insert.run(key, now).lastInsertRowid));
  });
}

export function releaseRate(ids: number[]): void {
  transaction((db) => {
    const del = db.prepare("DELETE FROM hits WHERE id = ?");
    for (const id of ids) del.run(id);
  });
}

/** Reserves budget units for the session, IP and global totals, or throws 429. */
export function reserveBudget(sid: string, ip: string, units: number): Reservation {
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10); // budgets reset at 00:00 UTC
  const caps: Array<[string, number]> = [
    [`sid:${sid}`, limit("RESEARCH_DAILY_TOKEN_UNITS_SESSION")],
    [`ip:${ip}`, limit("RESEARCH_DAILY_TOKEN_UNITS_IP")],
    ["global", limit("RESEARCH_DAILY_TOKEN_UNITS_GLOBAL")],
  ];
  return transaction((db) => {
    for (const [key, max] of caps) {
      const row = db.prepare("SELECT units FROM budget WHERE day = ? AND key = ?").get(day, key) as
        | { units: number }
        | undefined;
      if ((row?.units ?? 0) + units > max) {
        console.warn(JSON.stringify({ event: "research_budget_exhausted", scope: key.split(":")[0], day }));
        throw new ResearchError(
          429,
          "budget_exhausted",
          "The daily AI usage limit has been reached. It resets at midnight UTC.",
          Math.ceil((DAY_MS - (now % DAY_MS)) / 1000)
        );
      }
    }
    for (const [key] of caps) addUnits(db, day, key, units);
    db.prepare("DELETE FROM budget WHERE day < ?").run(
      new Date(now - 90 * DAY_MS).toISOString().slice(0, 10)
    );
    return { day, keys: caps.map(([key]) => key), units };
  });
}

/**
 * Adjusts an earlier reservation by `delta` units (negative gives units back).
 * Never throws: it runs during cleanup and after paid replies, and if it fails
 * the higher reservation simply stays in place.
 */
export function adjustBudget(reservation: Reservation, delta: number): void {
  if (delta === 0) return;
  try {
    transaction((db) => {
      for (const key of reservation.keys) addUnits(db, reservation.day, key, delta);
    });
  } catch (err) {
    console.error("[research] could not adjust the usage budget:", err);
  }
}

function addUnits(db: DatabaseSync, day: string, key: string, units: number): void {
  db.prepare(
    `INSERT INTO budget (day, key, units) VALUES (?, ?, ?)
     ON CONFLICT (day, key) DO UPDATE SET units = units + excluded.units`
  ).run(day, key, units);
}

/** Takes one concurrency slot per scope (per process). Returns a release function. */
export function acquireSlot(sid: string, ip: string): () => void {
  const scopes: Array<[string, number]> = [
    [`sid:${sid}`, limit("RESEARCH_CONCURRENCY_SESSION")],
    [`ip:${ip}`, limit("RESEARCH_CONCURRENCY_IP")],
    ["global", limit("RESEARCH_CONCURRENCY_GLOBAL")],
  ];
  const { active } = state;
  if (scopes.some(([key, max]) => (active.get(key) ?? 0) >= max)) {
    throw new ResearchError(429, "rate_limited", "Too many AI requests are running. Please wait a moment.", 5);
  }
  for (const [key] of scopes) active.set(key, (active.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const [key] of scopes) {
      const next = (active.get(key) ?? 1) - 1;
      if (next > 0) active.set(key, next);
      else active.delete(key);
    }
  };
}

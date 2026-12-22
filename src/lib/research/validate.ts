import "server-only";
import { limit } from "./config";
import type { CsvRow } from "../rosettaBatch";
import type { JsonObject } from "./guard";
import { ResearchError } from "./responses";

const SHORT_NAME = /^[A-Za-z0-9_]{1,64}$/;

export function badRequest(message: string): ResearchError {
  return new ResearchError(400, "invalid_request", message);
}

export function requiredText(body: JsonObject, key: string, maxChars: number): string {
  const value = body[key];
  if (typeof value !== "string" || !value.trim()) throw badRequest(`${key} is required and must be text.`);
  const text = value.trim();
  if (text.length > maxChars) throw badRequest(`${key} must be ${maxChars} characters or fewer.`);
  return text;
}

/** Text used only as context: wrong types are rejected, long values are cut. */
export function clippedText(value: unknown, label: string, maxChars: number): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw badRequest(`${label} must be text.`);
  return value.slice(0, maxChars);
}

export function shortName(value: unknown, label = "shortName"): string {
  if (typeof value !== "string" || !SHORT_NAME.test(value)) {
    throw badRequest(`${label} must contain only letters, numbers and underscores.`);
  }
  return value;
}

export function list(value: unknown, label: string, maxItems: number): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw badRequest(`${label} must be a list.`);
  if (value.length > maxItems) throw badRequest(`${label} must have ${maxItems} items or fewer.`);
  return value;
}

export function textList(value: unknown, label: string, maxItems: number, maxChars = 128): string[] {
  return list(value, label, maxItems).map((item) => {
    if (typeof item !== "string" || item.length > maxChars) {
      throw badRequest(`${label} must contain only short text values.`);
    }
    return item;
  });
}

export function integerList(value: unknown, label: string, maxItems: number): number[] {
  return list(value, label, maxItems).map((item) => {
    if (!Number.isSafeInteger(item)) throw badRequest(`${label} must contain only whole numbers.`);
    return item as number;
  });
}

export function objectList(value: unknown, label: string, maxItems: number): JsonObject[] {
  return list(value, label, maxItems).map((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw badRequest(`${label} must contain only objects.`);
    }
    return item as JsonObject;
  });
}

export interface HistoryMessage {
  role: "user" | "assistant";
  content: string;
}

/**
 * Rejects anything other than user/assistant text, then keeps the most recent
 * messages that fit the limits, starting on a user turn.
 */
export function conversationHistory(value: unknown): HistoryMessage[] {
  const messages = objectList(value, "conversationHistory", 1000).map(({ role, content }): HistoryMessage => {
    if (role !== "user" && role !== "assistant") {
      throw badRequest('conversationHistory roles must be "user" or "assistant".');
    }
    if (typeof content !== "string") throw badRequest("conversationHistory content must be text.");
    return { role, content };
  });

  const kept: HistoryMessage[] = [];
  let remaining = limit("RESEARCH_MAX_HISTORY_CHARS");
  for (const message of messages.reverse()) {
    if (kept.length >= limit("RESEARCH_MAX_HISTORY_MESSAGES")) break;
    if (!message.content.trim()) continue; // the provider rejects empty turns
    if (message.content.length > remaining) break;
    remaining -= message.content.length;
    kept.unshift(message);
  }
  while (kept.length > 0 && kept[0].role !== "user") kept.shift();
  return kept;
}

/** Rows of a Rosetta CSV. Without a row number, the position in the list is used. */
export function csvRows(value: unknown, maxRows: number): CsvRow[] {
  const maxChars = limit("RESEARCH_MAX_DESCRIPTION_CHARS");
  const seen = new Set<number>();
  const rows = objectList(value, "rows", maxRows).map((item, i): CsvRow => {
    const row = item.row ?? i;
    if (typeof row !== "number" || !Number.isSafeInteger(row) || row < 0 || seen.has(row)) {
      throw badRequest("Each row needs its own whole number.");
    }
    seen.add(row);
    return {
      row,
      description: requiredText(item, "description", maxChars),
      name: clippedText(item.name, "name", 100),
      values: clippedText(item.values, "values", 200),
      meaning: clippedText(item.meaning, "meaning", 300),
    };
  });
  if (rows.length === 0) throw badRequest("rows must have at least one row.");
  return rows;
}

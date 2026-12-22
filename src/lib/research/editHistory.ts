import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { cache, cacheTimestamp, CACHE_DURATION, setCache } from "@/app/api/v1/data-structures/cache";
import { makeHttpsRequest } from "@/lib/api-client";
import type { EditAction, EditHistoryEntry, EditHistoryPage } from "@/types";
import { backendApiUrl, requireSecrets } from "./config";
import { ResearchError } from "./responses";

/**
 * A permanent record of every change to tags and structure titles, with the old
 * value. It has its own SQLite file next to the usage database, so clearing the
 * usage limits does not clear the history.
 */

const FILE_NAME = "edit-history.db";
const LOOKUP_TIMEOUT_MS = 5_000;
const STRUCTURES_TIMEOUT_MS = 15_000;
const PAGE_SIZE = 100;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** What an edit changes, worked out before it is sent. */
export interface EditDescription {
  action: EditAction;
  tagId?: string;
  tagName?: string;
  tagType?: string;
  structure?: string;
  /** Structures the tag was on when it was renamed or deleted. */
  linked?: string[];
  oldValue?: string;
  newValue?: string;
}

// --- Storage -----------------------------------------------------------------

let open: { path: string; handle: DatabaseSync } | null = null;

function openDb(): DatabaseSync {
  const { usageDbPath } = requireSecrets();
  const path = process.getBuiltinModule("node:path").join(
    process.getBuiltinModule("node:path").dirname(usageDbPath),
    FILE_NAME
  );
  if (open?.path === path) return open.handle;
  try {
    const fs = process.getBuiltinModule("node:fs");
    const sqlite = process.getBuiltinModule("node:sqlite");
    fs.closeSync(fs.openSync(path, "a", 0o600));
    const handle = new sqlite.DatabaseSync(path);
    handle.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS edits (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, sid TEXT NOT NULL, action TEXT NOT NULL,
        tag_id TEXT, tag_name TEXT, tag_type TEXT, structure TEXT, linked TEXT NOT NULL,
        old_value TEXT, new_value TEXT, confirmed INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS edits_structure ON edits (structure);
    `);
    open = { path, handle };
    return handle;
  } catch (err) {
    console.error("[research] cannot open the edit history:", err);
    throw new ResearchError(503, "not_configured", "Changes cannot be saved right now because the edit history is unavailable.");
  }
}

/** Saves the edit as unconfirmed, before it is sent. Throws if it cannot, so no edit goes unrecorded. */
export function startRecord(sid: string, edit: EditDescription): number {
  const result = openDb()
    .prepare(
      `INSERT INTO edits (ts, sid, action, tag_id, tag_name, tag_type, structure, linked, old_value, new_value)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      Date.now(), sid, edit.action, edit.tagId ?? null, edit.tagName ?? null, edit.tagType ?? null,
      edit.structure ?? null, JSON.stringify(edit.linked ?? []), edit.oldValue ?? null, edit.newValue ?? null
    );
  return Number(result.lastInsertRowid);
}

/** Never throws: by now the edit has been made. */
export function finishRecord(id: number, outcome: "saved" | "refused", tagId?: string): void {
  try {
    if (outcome === "refused") openDb().prepare("DELETE FROM edits WHERE id = ?").run(id);
    else openDb().prepare("UPDATE edits SET confirmed = 1, tag_id = COALESCE(tag_id, ?) WHERE id = ?").run(tagId ?? null, id);
  } catch (err) {
    console.error("[research] could not update the edit history:", err);
  }
}

export function readHistory(filter: {
  structure?: string;
  tagType?: string;
  action?: string;
  before?: number;
}): EditHistoryPage {
  const db = openDb();
  const where = ["1 = 1"];
  const values: Array<string | number> = [];
  if (filter.structure) {
    where.push("(structure = ? OR EXISTS (SELECT 1 FROM json_each(edits.linked) WHERE value = ?))");
    values.push(filter.structure, filter.structure);
  }
  if (filter.tagType) {
    // Titles belong to neither type, so both lists show them
    where.push("(tag_type = ? OR tag_type IS NULL)");
    values.push(filter.tagType);
  }
  if (filter.action) {
    where.push("action = ?");
    values.push(filter.action);
  }
  if (filter.before) {
    where.push("id < ?");
    values.push(filter.before);
  }
  const rows = db
    .prepare(`SELECT * FROM edits WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ${PAGE_SIZE + 1}`)
    .all(...values) as Array<Record<string, string | number | null>>;
  const first = db.prepare("SELECT MIN(ts) AS ts FROM edits").get() as { ts: number | null };
  return {
    startedAt: first.ts === null ? null : new Date(first.ts).toISOString(),
    hasMore: rows.length > PAGE_SIZE,
    entries: rows.slice(0, PAGE_SIZE).map(
      (r): EditHistoryEntry => ({
        id: Number(r.id),
        time: new Date(Number(r.ts)).toISOString(),
        session: String(r.sid).slice(0, 6),
        action: r.action as EditAction,
        tagName: r.tag_name as string | null,
        tagType: r.tag_type as string | null,
        structure: r.structure as string | null,
        linked: JSON.parse(String(r.linked)) as string[],
        oldValue: r.old_value as string | null,
        newValue: r.new_value as string | null,
        confirmed: r.confirmed === 1,
      })
    ),
  };
}

// --- Describing an edit --------------------------------------------------------

/** GETs from the backend. Returns null on any failure: a missing old value must not block an edit. */
async function lookUp<T>(path: string, timeout: number): Promise<T | null> {
  try {
    const res = await makeHttpsRequest(`${backendApiUrl()}/${path}`, { timeout });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

interface BackendTag {
  tag?: { name?: string; tagType?: string } | null;
  dataStructures?: Array<{ shortName?: string }> | null;
}
interface BackendStructure {
  shortName?: string;
  title?: string;
  id?: string | number;
  dataStructureId?: string | number;
}

async function findStructure(id: string): Promise<BackendStructure | null> {
  let data = Date.now() - cacheTimestamp < CACHE_DURATION ? cache : null;
  if (!data) {
    data = await lookUp<unknown>("data-structures", STRUCTURES_TIMEOUT_MS);
    if (data) setCache(data);
  }
  const all = Object.values((data as { dataStructures?: Record<string, BackendStructure> } | null)?.dataStructures ?? {});
  return all.find((s) => String(s.dataStructureId) === id) ?? all.find((s) => String(s.id) === id) ?? null;
}

const asText = (value: unknown) =>
  typeof value === "string" || typeof value === "number" ? String(value).slice(0, 500) : undefined;

/** Hidden NDA categories and data types are stored as tags with these names. */
function parseMarker(name: string | undefined): Pick<EditDescription, "structure" | "tagName" | "tagType"> | null {
  const category = /^REMOVED_CATEGORY:([^:]+):([\s\S]+)$/.exec(name ?? "");
  if (category) return { structure: category[1], tagName: category[2], tagType: "Category" };
  const dataType = /^REMOVED_DATATYPE:([^:]+)/.exec(name ?? "");
  return dataType ? { structure: dataType[1], tagName: "NDA data type", tagType: "Data Type" } : null;
}

/** Says what an allowed edit will change, or null if it changes nothing worth recording. */
export async function describeEdit(
  method: string,
  path: string,
  body: Record<string, unknown> | undefined
): Promise<EditDescription | null> {
  if (path.startsWith("data-structures/")) {
    const structure = await findStructure(path.split("/")[1]);
    return {
      action: "title",
      structure: structure?.shortName ?? path.split("/")[1],
      oldValue: structure?.title,
      newValue: asText(body?.title),
    };
  }

  if (path === "tags") {
    const name = asText(body?.name);
    const marker = parseMarker(name);
    if (marker) return { action: "hide", ...marker };
    return { action: "create", tagName: name, tagType: asText(body?.tagType) || "Category", newValue: name };
  }

  const linking = path === "tags/assign" || path === "tags/remove";
  const tagId = linking ? asText(body?.tagId) : path.split("/")[1];
  const found = tagId && ID.test(tagId) ? await lookUp<BackendTag>(`tags/${tagId}/dataStructures`, LOOKUP_TIMEOUT_MS) : null;
  const tagName = found?.tag?.name;
  const tag = { tagId, tagName, tagType: found?.tag ? found.tag.tagType || "Category" : undefined };
  const linked = (found?.dataStructures ?? []).flatMap((s) => s.shortName ?? []);
  const marker = parseMarker(tagName);

  if (linking) {
    if (marker) return null; // recorded when the item is hidden or restored
    const structureId = asText(body?.DataStructureID) ?? "";
    const structure = (await findStructure(structureId))?.shortName ?? structureId;
    const adding = path === "tags/assign";
    if (found && linked.includes(structure) === adding) return null; // already so
    return { action: adding ? "assign" : "remove", ...tag, structure };
  }
  if (method === "DELETE") {
    return marker ? { action: "restore", tagId, ...marker } : { action: "delete", ...tag, linked, oldValue: tagName };
  }
  return { action: "rename", ...tag, linked, oldValue: tagName, newValue: asText(body?.name) };
}

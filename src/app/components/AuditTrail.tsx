"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Clock, Database, Filter, Tag } from "lucide-react";
import { ensureEditAccess } from "@/lib/editClient";
import { describeError, toApiError } from "@/lib/researchClient";
import type { CustomTag, EditAction, EditHistoryEntry, EditHistoryPage } from "@/types";
import { fetchTags } from "@/utils/api";

interface AuditTrailProps {
  structureShortName?: string;
  tagTypeFilter: "Category" | "Data Type";
  apiBaseUrl?: string;
}

const ACTIONS: Record<EditAction, { label: string; color: string }> = {
  create: { label: "Created", color: "bg-green-100 text-green-800" },
  rename: { label: "Renamed", color: "bg-blue-100 text-blue-800" },
  delete: { label: "Deleted", color: "bg-red-100 text-red-800" },
  assign: { label: "Added", color: "bg-purple-100 text-purple-800" },
  remove: { label: "Removed", color: "bg-orange-100 text-orange-800" },
  hide: { label: "Hidden", color: "bg-gray-200 text-gray-800" },
  restore: { label: "Restored", color: "bg-teal-100 text-teal-800" },
  title: { label: "Title changed", color: "bg-yellow-100 text-yellow-800" },
};

/** Something still in place that was done before the history began. */
interface EarlierItem {
  id: string;
  time: string;
  action: "create" | "hide";
  name: string;
  structure?: string;
}

async function getHistory(params: Record<string, string | undefined>): Promise<EditHistoryPage> {
  const query = new URLSearchParams(Object.entries(params).filter((p): p is [string, string] => !!p[1]));
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`/api/v1/research/edit-history?${query}`);
    if (res.ok) return (await res.json()) as EditHistoryPage;
    const error = await toApiError(res);
    if (error.code !== "auth_required" || attempt > 0 || !(await ensureEditAccess())) throw error;
  }
}

function findEarlier(tags: CustomTag[], tagType: string, structure: string | undefined, startedAt: string | null): EarlierItem[] {
  const items: EarlierItem[] = [];
  for (const tag of tags as Array<CustomTag & { createdAt?: string }>) {
    if (!tag.createdAt || (startedAt && tag.createdAt >= startedAt)) continue;
    const base = { id: tag.id, time: tag.createdAt };
    const category = /^REMOVED_CATEGORY:([^:]+):(.+)$/.exec(tag.name);
    const dataType = /^REMOVED_DATATYPE:([^:]+)/.exec(tag.name);
    if (category || dataType) {
      const hiddenOn = (category ?? dataType)![1];
      if ((category ? "Category" : "Data Type") !== tagType || (structure && hiddenOn !== structure)) continue;
      items.push({ ...base, action: "hide", name: category ? category[2] : "NDA data type", structure: hiddenOn });
    } else if (!structure && (tag.tagType || "Category") === tagType) {
      items.push({ ...base, action: "create", name: tag.name });
    }
  }
  return items.sort((a, b) => b.time.localeCompare(a.time));
}

const formatTime = (time: string) => new Date(time).toLocaleString();

const Badge = ({ action }: { action: EditAction }) => (
  <span className={`px-2 py-1 rounded text-xs font-medium ${ACTIONS[action].color}`}>{ACTIONS[action].label}</span>
);

const Name = ({ name, structure }: { name?: string | null; structure?: string | null }) => (
  <>
    {name && (
      <div className="flex items-center gap-2 text-sm">
        <Tag className="w-4 h-4 text-gray-400" />
        <span className="font-medium">{name}</span>
      </div>
    )}
    {structure && (
      <div className="flex items-center gap-2 text-sm text-gray-700">
        <Database className="w-4 h-4 text-gray-400" />
        {structure}
      </div>
    )}
  </>
);

const AuditTrail = ({ structureShortName, tagTypeFilter, apiBaseUrl = "/api/v1" }: AuditTrailProps) => {
  const [entries, setEntries] = useState<EditHistoryEntry[]>([]);
  const [earlier, setEarlier] = useState<EarlierItem[]>([]);
  const [startedAt, setStartedAt] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<EditAction | "">("");
  const [everywhere, setEverywhere] = useState(false);
  const latest = useRef(0);

  const structure = everywhere ? undefined : structureShortName;

  const load = useCallback(
    async (before?: number) => {
      const request = ++latest.current;
      setLoading(true);
      setError(null);
      try {
        const page = await getHistory({ structure, tagType: tagTypeFilter, action, before: before?.toString() });
        const tags = before ? null : await fetchTags(apiBaseUrl).catch(() => []);
        if (request !== latest.current) return;
        setEntries((prev) => (before ? [...prev, ...page.entries] : page.entries));
        setHasMore(page.hasMore);
        setStartedAt(page.startedAt);
        if (tags) setEarlier(findEarlier(tags, tagTypeFilter, structure, page.startedAt));
      } catch (err) {
        if (request === latest.current) setError(describeError(err));
      } finally {
        if (request === latest.current) setLoading(false);
      }
    },
    [structure, tagTypeFilter, action, apiBaseUrl]
  );

  useEffect(() => {
    setEntries([]);
    setEarlier([]);
    void load();
  }, [load]);

  const shownEarlier = hasMore ? [] : earlier.filter((item) => !action || item.action === action);

  return (
    <div className="bg-white rounded-lg shadow-lg p-6 max-h-[600px] overflow-y-auto">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
        <h3 className="text-lg font-semibold flex items-center gap-2">
          <Clock className="w-5 h-5" />
          Audit Trail
        </h3>
        <div className="flex items-center gap-2">
          {structureShortName && (
            <select
              aria-label="Which structures"
              value={everywhere ? "all" : "one"}
              onChange={(e) => setEverywhere(e.target.value === "all")}
              className="px-3 py-1 border rounded-lg text-sm"
            >
              <option value="one">{structureShortName}</option>
              <option value="all">All structures</option>
            </select>
          )}
          <Filter className="w-4 h-4 text-gray-500" />
          <select
            aria-label="Which changes"
            value={action}
            onChange={(e) => setAction(e.target.value as EditAction | "")}
            className="px-3 py-1 border rounded-lg text-sm"
          >
            <option value="">All changes</option>
            {Object.entries(ACTIONS).map(([value, { label }]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {error && (
        <div role="alert" className="text-center py-4 text-red-600">
          {error}
        </div>
      )}
      {!loading && !error && entries.length === 0 && (
        <div className="text-center py-6 text-gray-500">No changes recorded yet</div>
      )}

      <div className="space-y-3">
        {entries.map((entry) => (
          <div key={entry.id} className="border rounded-lg p-4 space-y-1">
            <div className="flex flex-wrap items-center gap-2 mb-2">
              <Badge action={entry.action} />
              <span className="text-sm text-gray-600">{formatTime(entry.time)}</span>
              <span className="text-xs text-gray-400" title="Everyone shares one access code, so names are not known">
                Session {entry.session}
              </span>
              {!entry.confirmed && (
                <span className="text-xs text-amber-700">The server did not confirm this change</span>
              )}
            </div>
            <Name
              name={entry.action === "title" ? null : (entry.tagName ?? "Unknown name")}
              structure={entry.structure}
            />
            {(entry.action === "rename" || entry.action === "title") && (
              <div className="text-sm">
                <span className="line-through text-red-500">{entry.oldValue ?? "(old value unknown)"}</span>
                {" → "}
                <span className="text-green-700 font-medium">{entry.newValue}</span>
              </div>
            )}
            {entry.linked.length > 0 && (
              <div className="text-xs text-gray-500">
                {entry.action === "delete" ? "Was on" : "On"}: {entry.linked.join(", ")}
              </div>
            )}
          </div>
        ))}
      </div>

      {loading && <div className="text-center py-6 text-gray-500">Loading audit trail...</div>}
      {hasMore && !loading && (
        <button
          onClick={() => void load(entries[entries.length - 1]?.id)}
          className="mt-3 w-full py-2 text-sm border rounded-lg hover:bg-gray-50"
        >
          Show older changes
        </button>
      )}

      {!loading && !error && !hasMore && (
        <div className="mt-6 pt-4 border-t space-y-2">
          <p className="text-xs text-gray-500">
            {startedAt ? `Changes made before ${formatTime(startedAt)} were not recorded.` : "Recording starts with the next change."}
            {shownEarlier.length > 0 && " These earlier ones are still in place:"}
          </p>
          {shownEarlier.map((item) => (
            <div key={item.id} className="border border-dashed rounded-lg p-3 space-y-1">
              <div className="flex items-center gap-2">
                <Badge action={item.action} />
                <span className="text-sm text-gray-600">{formatTime(item.time)}</span>
              </div>
              <Name name={item.name} structure={item.structure} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default AuditTrail;

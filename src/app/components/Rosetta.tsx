"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import Image from "next/image";
import {
    Search,
    Upload,
    X,
    ChevronDown,
    ChevronRight,
    Database,
    Loader2,
    Download,
    Trash2,
} from "lucide-react";
import { readRosettaCsv, type RosettaCsvRow } from "@/utils/rosettaCsv";
import { abortableDelay, describeError, ResearchApiError, researchFetch } from "@/lib/researchClient";
import type { ResearchSessionState } from "@/hooks/useResearchSession";
import AccessCodePanel from "./AccessCodePanel";
import type { RosettaResult } from "@/app/api/v1/research/rosetta/route";
import type { CsvBatch } from "@/app/api/v1/research/rosetta/plan/route";
import type { OmapResult } from "@/app/api/v1/research/rosetta/omap/route";
import type { RdocResult } from "@/app/api/v1/research/rosetta/rdoc/route";

const MAX_RATE_LIMIT_WAITS = 5;
const MAX_CSV_ROWS = 100;
const PARALLEL_BATCHES = 2; // the server allows two AI requests at a time per person
const PLAN_TEXT_CHARS = 40_000; // keeps the overview request under the size limit
const PLAN_MAX_BYTES = 60_000; // the server accepts 64 KB

// These would fail every remaining row, so the batch stops instead
const BATCH_STOP_CODES = new Set<string>([
    "auth_required",
    "budget_exhausted",
    "not_configured",
    "provider_unavailable",
    "route_disabled",
    "rate_limited",
]);

const SOURCES = [
    { id: "nda", route: "rosetta" },
    { id: "omap", route: "rosetta/omap" },
    { id: "rdoc", route: "rosetta/rdoc" },
] as const;

interface RosettaProps {
    session: ResearchSessionState;
    databaseStructures: string[];
    databaseElementNames: Set<string>;
    loadingDatabaseStructures: boolean;
    databaseConnectionError: string | null;
    onElementSearch?: (elementName: string) => void;
    onStructureSearch?: (shortName: string) => void;
}

interface RowState {
    status: "idle" | "loading" | "done" | "error";
    rawResults?: RosettaResult[];
    omapResults?: OmapResult[];
    rdocResults?: RdocResult[];
    searchTerms?: string[];
    error?: string;
}

// ---------------------------------------------------------------------------
// Session persistence
// ---------------------------------------------------------------------------

const STORAGE_KEY = "rosetta-session-v1";
const SOURCE_MODE_KEY = "rosetta-source-mode";

interface StoredRosettaSession {
    mode: "search" | "csv";
    query: string;
    singleResult: { rawResults: RosettaResult[]; searchTerms: string[] } | null;
    singleOmapResult: { results: OmapResult[]; searchTerms: string[] } | null;
    singleRdocResult: { results: RdocResult[]; searchTerms: string[] } | null;
    csvRows: string[];
    csvDetails?: RosettaCsvRow[];
    csvBatches?: CsvBatch[];
    ndaBatchState: Record<string, RowState>;
    omapBatchState: Record<string, RowState>;
    rdocBatchState: Record<string, RowState>;
    selections: Record<string, RosettaResult>;
    omapSelections: Record<string, OmapResult>;
    rdocSelections: Record<string, RdocResult>;
}

function loadRosettaSession(): StoredRosettaSession | null {
    try {
        if (typeof window === "undefined") return null;
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return null;
        return JSON.parse(raw) as StoredRosettaSession;
    } catch {
        return null;
    }
}

// Strip units.elements (never displayed) and trim ndaElements to 3 before persisting.
// RdocConstruct.units[].elements arrays are 50+ strings each — they dominate storage.
function trimRdocResult(r: RdocResult): RdocResult {
    return {
        ...r,
        construct: {
            ...r.construct,
            units: r.construct.units.map((u) => ({ name: u.name, elements: [] })),
        },
        ndaElements: r.ndaElements.slice(0, 3),
    };
}

function trimRdocBatchState(bs: Record<string, RowState>): Record<string, RowState> {
    return Object.fromEntries(
        Object.entries(bs).map(([k, v]) => [
            k,
            v.rdocResults ? { ...v, rdocResults: v.rdocResults.map(trimRdocResult) } : v,
        ])
    );
}

function saveRosettaSession(session: StoredRosettaSession) {
    const trimmed: StoredRosettaSession = {
        ...session,
        singleRdocResult: session.singleRdocResult
            ? { ...session.singleRdocResult, results: session.singleRdocResult.results.map(trimRdocResult) }
            : null,
        ndaBatchState: session.ndaBatchState,
        omapBatchState: session.omapBatchState,
        rdocBatchState: trimRdocBatchState(session.rdocBatchState),
        rdocSelections: Object.fromEntries(
            Object.entries(session.rdocSelections).map(([k, v]) => [k, trimRdocResult(v)])
        ),
    };
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
    } catch { /* quota */ }
}

function confidenceLabel(
    score: number,
    matchedBy: RosettaResult["matchedBy"],
    descriptionOverlap: number,
): { label: string; color: string } {
    if (descriptionOverlap >= 0.85)
        return { label: "Exact", color: "text-indigo-600 bg-indigo-100" };
    if (score >= 10 || descriptionOverlap >= 0.4)
        return { label: "High", color: "text-green-700 bg-green-50" };
    if (score >= 3)
        return { label: "Medium", color: "text-yellow-700 bg-yellow-50" };
    return { label: "Low", color: "text-gray-500 bg-gray-50" };
}

function ndaConfidence(result: RosettaResult): { label: string; color: string } {
    if (result.fit === "exact") return { label: "Exact", color: "text-indigo-600 bg-indigo-100" };
    if (result.fit === "strong") return { label: "Strong", color: "text-green-700 bg-green-50" };
    if (result.fit === "possible") return { label: "Check this", color: "text-yellow-700 bg-yellow-50" };
    // Results saved in the browser by an older version
    return confidenceLabel(result.score, result.matchedBy, result.descriptionOverlap);
}

const MAX_STRUCTURES_ON_CARD = 6;

/** Quotes a cell. Text that a spreadsheet would run as a formula gets a leading apostrophe. */
const csvCell = (value: string) => {
    const isFormula = /^[=+\-@\t\r]/.test(value) && !/^[+-]?[\d.]+$/.test(value);
    return `"${isFormula ? "'" : ""}${value.replace(/"/g, '""')}"`;
};

const groupKeyOf = (batch: CsvBatch) => `${batch.label}|${batch.structures.join(",")}`;

const isGoodFit = (result: RosettaResult | undefined): result is RosettaResult =>
    result?.fit === "exact" || result?.fit === "strong";

function ResultCard({
    result,
    databaseFilterEnabled,
    databaseStructures,
    databaseElementNames,
    onElementSearch,
    onStructureSearch,
    selectable,
    selected,
    onSelect,
}: {
    result: RosettaResult;
    databaseFilterEnabled: boolean;
    databaseStructures: string[];
    databaseElementNames: Set<string>;
    onElementSearch?: (name: string) => void;
    onStructureSearch?: (name: string) => void;
    selectable?: boolean;
    selected?: boolean;
    onSelect?: () => void;
}) {
    const conf = ndaConfidence(result);
    const dbStructures = databaseFilterEnabled
        ? result.dataStructures.filter((s) =>
              databaseStructures
                  .map((d) => d.toLowerCase())
                  .includes(s.toLowerCase()),
          )
        : result.dataStructures;
    const inDatabase = databaseElementNames.has(result.name.toLowerCase());
    const displayStructures = databaseFilterEnabled
        ? dbStructures
        : result.dataStructures;

    const structureTotal = databaseFilterEnabled
        ? displayStructures.length
        : Math.max(result.structureCount ?? 0, displayStructures.length);

    return (
        <div
            className={`border rounded-lg p-3 transition-colors ${
                selectable ? "cursor-pointer" : ""
            } ${
                selected
                    ? "border-indigo-400 bg-indigo-50"
                    : "border-gray-200 bg-white hover:border-gray-300"
            }`}
            onClick={() => selectable && onSelect?.()}
        >
            <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2 flex-wrap min-w-0">
                    {selectable && (
                        <span
                            className={`shrink-0 text-base leading-none ${selected ? "text-indigo-600" : "text-gray-300"}`}
                        >
                            {selected ? "●" : "○"}
                        </span>
                    )}
                    {onElementSearch ? (
                        <button
                            className="font-mono font-semibold text-blue-700 hover:underline text-sm"
                            onClick={(e) => {
                                e.stopPropagation();
                                onElementSearch(result.name);
                            }}
                            title="Search for this element in Data Elements tab"
                        >
                            {result.name}
                        </button>
                    ) : (
                        <span className="font-mono font-semibold text-blue-700 text-sm">
                            {result.name}
                        </span>
                    )}
                    {inDatabase && (
                        <Database className="w-3.5 h-3.5 text-blue-500" />
                    )}
                </div>
                <span
                    className={`shrink-0 text-xs font-medium px-2 py-0.5 rounded ${conf.color}`}
                >
                    {conf.label}
                </span>
            </div>

            {displayStructures.length > 0 && (
                <div className="flex flex-wrap gap-1 mt-1.5">
                    {/* The best structure comes first, so keep the order */}
                    {displayStructures.slice(0, MAX_STRUCTURES_ON_CARD).map((s) => {
                        const sInDb = databaseStructures
                            .map((d) => d.toLowerCase())
                            .includes(s.toLowerCase());
                        return onStructureSearch ? (
                            <button
                                key={s}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onStructureSearch(s);
                                }}
                                className="inline-flex items-center gap-1 text-xs px-1.5 py-0.5 bg-gray-100 text-gray-600 rounded hover:bg-gray-200 hover:text-gray-800 font-mono"
                                title="Open this structure in Data Structures tab"
                            >
                                {s}
                                {sInDb && <Database className="w-3 h-3 text-blue-500" />}
                            </button>
                        ) : (
                            <span
                                key={s}
                                className="inline-flex items-center gap-1 text-xs px-1.5 py-0.5 bg-gray-100 text-gray-600 rounded font-mono"
                            >
                                {s}
                                {sInDb && <Database className="w-3 h-3 text-blue-500" />}
                            </span>
                        );
                    })}
                    {structureTotal > MAX_STRUCTURES_ON_CARD && (
                        <span className="text-xs text-gray-400 self-center">
                            +{(structureTotal - MAX_STRUCTURES_ON_CARD).toLocaleString()} more
                        </span>
                    )}
                </div>
            )}

            {result.description && (
                <p className="text-sm text-gray-600 mt-1.5 italic leading-snug">
                    &ldquo;{result.description}&rdquo;
                </p>
            )}
            {result.reason && <p className="text-xs text-gray-500 mt-1">{result.reason}</p>}
            {!result.description && (
                <p className="text-xs text-gray-400 mt-1.5 italic">
                    No description available
                </p>
            )}
        </div>
    );
}

function OmapResultCard({
    result,
    selectable,
    selected,
    onSelect,
}: {
    result: OmapResult;
    selectable?: boolean;
    selected?: boolean;
    onSelect?: () => void;
}) {
    const conf = confidenceLabel(result.score, result.matchedBy, result.descriptionOverlap);
    return (
        <div
            className={`border rounded-lg p-3 transition-colors ${
                selectable ? "cursor-pointer" : ""
            } ${
                selected
                    ? "border-indigo-400 bg-indigo-50"
                    : "border-gray-200 bg-white hover:border-gray-300"
            }`}
            onClick={() => selectable && onSelect?.()}
        >
            <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2 flex-wrap min-w-0">
                    {selectable && (
                        <span className={`shrink-0 text-base leading-none ${selected ? "text-indigo-600" : "text-gray-300"}`}>
                            {selected ? "●" : "○"}
                        </span>
                    )}
                    <span className="font-medium text-gray-900 text-sm">{result.conceptName}</span>
                    <span className="font-mono text-xs text-gray-400">{result.conceptId}</span>
                </div>
                <span className={`shrink-0 text-xs font-medium px-2 py-0.5 rounded ${conf.color}`}>
                    {conf.label}
                </span>
            </div>
            <div className="flex flex-wrap gap-1 mt-1.5">
                <span className="text-xs px-1.5 py-0.5 bg-blue-50 text-blue-700 rounded border border-blue-100">
                    {result.domainId}
                </span>
                <span className="text-xs px-1.5 py-0.5 bg-gray-100 text-gray-600 rounded font-mono">
                    {result.vocabularyId}
                </span>
                {result.standardConcept === "S" && (
                    <span className="text-xs px-1.5 py-0.5 bg-green-50 text-green-700 rounded border border-green-100">
                        Standard
                    </span>
                )}
                <span className="text-xs px-1.5 py-0.5 bg-gray-50 text-gray-500 rounded font-mono">
                    {result.conceptCode}
                </span>
            </div>
            {result.conceptClassId && (
                <p className="text-xs text-gray-400 mt-1 italic">{result.conceptClassId}</p>
            )}
        </div>
    );
}

const DOMAIN_COLORS: Record<string, { bg: string; text: string; border: string }> = {
    "Negative Valence Systems":     { bg: "bg-red-50",    text: "text-red-700",    border: "border-red-200" },
    "Positive Valence Systems":     { bg: "bg-emerald-50", text: "text-emerald-700", border: "border-emerald-200" },
    "Cognitive Systems":            { bg: "bg-blue-50",   text: "text-blue-700",   border: "border-blue-200" },
    "Social Processes":             { bg: "bg-purple-50", text: "text-purple-700", border: "border-purple-200" },
    "Arousal and Regulatory Systems": { bg: "bg-amber-50", text: "text-amber-700", border: "border-amber-200" },
    "Sensorimotor Systems":         { bg: "bg-teal-50",   text: "text-teal-700",   border: "border-teal-200" },
};

function RdocResultCard({
    result,
    selectable,
    selected,
    onSelect,
    expanded: defaultExpanded = false,
}: {
    result: RdocResult;
    selectable?: boolean;
    selected?: boolean;
    onSelect?: () => void;
    expanded?: boolean;
}) {
    const [showNda, setShowNda] = useState(defaultExpanded);
    const colors = DOMAIN_COLORS[result.construct.domain] ?? { bg: "bg-gray-50", text: "text-gray-700", border: "border-gray-200" };
    const unitNames = result.construct.units.map((u) => u.name).filter(Boolean);

    return (
        <div
            className={`border rounded-lg p-3 transition-colors ${selectable ? "cursor-pointer" : ""} ${
                selected
                    ? "border-indigo-400 bg-indigo-50"
                    : "border-gray-200 bg-white hover:border-gray-300"
            }`}
            onClick={() => selectable && onSelect?.()}
        >
            <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2 flex-wrap min-w-0">
                    {selectable && (
                        <span className={`shrink-0 text-base leading-none ${selected ? "text-indigo-600" : "text-gray-300"}`}>
                            {selected ? "●" : "○"}
                        </span>
                    )}
                    <span className="font-medium text-gray-900 text-sm">{result.construct.construct}</span>
                </div>
                <span className={`shrink-0 text-xs font-medium px-2 py-0.5 rounded border ${colors.bg} ${colors.text} ${colors.border}`}>
                    {result.construct.domain.replace(" Systems", "").replace(" Processes", "")}
                </span>
            </div>

            {unitNames.length > 0 && (
                <div className="flex flex-wrap gap-1 mt-1.5">
                    {unitNames.map((u) => (
                        <span key={u} className="text-xs px-1.5 py-0.5 bg-gray-100 text-gray-500 rounded">
                            {u}
                        </span>
                    ))}
                </div>
            )}

            {result.matchReason && (
                <p className="text-xs text-gray-500 mt-1.5 italic leading-snug">{result.matchReason}</p>
            )}

            {result.ndaElements.length > 0 && (
                <div className="mt-2 border-t border-gray-100 pt-2">
                    <button
                        className="text-xs text-indigo-500 hover:text-indigo-700 flex items-center gap-1"
                        onClick={(e) => { e.stopPropagation(); setShowNda((v) => !v); }}
                    >
                        {showNda ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                        {result.ndaElements.length} linked NDA element{result.ndaElements.length !== 1 ? "s" : ""}
                    </button>
                    {showNda && (
                        <div className="mt-1.5 space-y-1.5 pl-3 border-l-2 border-indigo-100">
                            {result.ndaElements.map((el) => (
                                <div key={el.name} className="text-xs">
                                    <span className="font-mono text-blue-700 font-medium">{el.name}</span>
                                    {el.description && (
                                        <span className="text-gray-400 ml-1 italic">{el.description.slice(0, 80)}{el.description.length > 80 ? "…" : ""}</span>
                                    )}
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}

export default function Rosetta({
    session,
    databaseStructures,
    databaseElementNames,
    loadingDatabaseStructures,
    databaseConnectionError,
    onElementSearch,
    onStructureSearch,
}: RosettaProps) {
    const [sourceMode, setSourceMode] = useState<"nda" | "omap" | "rdoc">("nda");
    const [databaseFilterEnabled, setDatabaseFilterEnabled] = useState(false);
    const [mode, setMode] = useState<"search" | "csv">("search");

    // Single search state
    const [query, setQuery] = useState("");
    const [isSearching, setIsSearching] = useState(false);
    const [singleResult, setSingleResult] = useState<{
        rawResults: RosettaResult[];
        searchTerms: string[];
    } | null>(null);
    const [singleError, setSingleError] = useState<string | null>(null);
    const [singleOmapResult, setSingleOmapResult] = useState<{ results: OmapResult[]; searchTerms: string[] } | null>(null);
    const [singleRdocResult, setSingleRdocResult] = useState<{ results: RdocResult[]; searchTerms: string[] } | null>(null);

    // CSV batch state — one per source mode for clean separation
    const [csvRows, setCsvRows] = useState<string[]>([]);
    const [csvDetails, setCsvDetails] = useState<RosettaCsvRow[]>([]);
    const [csvBatches, setCsvBatches] = useState<CsvBatch[]>([]); // NDA only: related rows, matched together
    const [structureDrafts, setStructureDrafts] = useState<Record<string, string>>({});
    const [ndaBatchState, setNdaBatchState] = useState<Record<number, RowState>>({});
    const [omapBatchState, setOmapBatchState] = useState<Record<number, RowState>>({});
    const [rdocBatchState, setRdocBatchState] = useState<Record<number, RowState>>({});
    const [expandedRows, setExpandedRows] = useState<Set<number>>(new Set());
    const [batchProcessing, setBatchProcessing] = useState(false);
    const [batchMessage, setBatchMessage] = useState<string | null>(null);
    const batchAbortRef = useRef<AbortController | null>(null);
    const rowAbortRef = useRef(new AbortController()); // single-row searches
    const maxDescriptionChars = session.status?.maxDescriptionChars ?? 1000;
    const [selections, setSelections] = useState<Record<number, RosettaResult>>({});
    const [omapSelections, setOmapSelections] = useState<Record<number, OmapResult>>({});
    const [rdocSelections, setRdocSelections] = useState<Record<number, RdocResult>>({});
    const fileInputRef = useRef<HTMLInputElement>(null);

    const [mounted, setMounted] = useState(false);
    const [showClearModal, setShowClearModal] = useState(false);

    // Derived: active batch state and its setter for the current source mode
    const activeBatchState = sourceMode === "nda" ? ndaBatchState : sourceMode === "omap" ? omapBatchState : rdocBatchState;
    const setActiveBatchState = sourceMode === "nda" ? setNdaBatchState : sourceMode === "omap" ? setOmapBatchState : setRdocBatchState;

    const unfinishedRows = csvRows.map((_, i) => i)
        .filter((i) => activeBatchState[i]?.status !== "done" && csvRows[i].length <= maxDescriptionChars);
    const tooLongCount = csvRows.filter((row) => row.length > maxDescriptionChars).length;

    const hasDoneRows = csvRows.some((_, i) => activeBatchState[i]?.status === "done");
    const canContinue = hasDoneRows && unfinishedRows.length > 0;

    const showGroups = sourceMode === "nda" && csvBatches.length > 0;
    const groupByRow = new Map(csvBatches.flatMap((b) => b.rows.map((r) => [r.row, b] as const)));
    // Related rows are shown together; rows without a group keep their place at the end
    const rowOrder = showGroups
        ? [...new Set([...groupByRow.keys(), ...csvRows.keys()])].filter((i) => i < csvRows.length)
        : [...csvRows.keys()];

    const allResultsOf = (i: number) => filterNdaResults(ndaBatchState[i]?.rawResults ?? []);
    /** Rows with a good top match that the user has not decided on yet. */
    const acceptable = sourceMode === "nda"
        ? rowOrder.filter((i) => !selections[i] && ndaBatchState[i]?.status === "done" && isGoodFit(allResultsOf(i)[0]))
        : [];

    /** Rows whose chosen (or top) element is also used by another row. */
    const usedBy = new Map<string, number[]>();
    if (sourceMode === "nda") {
        for (const i of rowOrder) {
            const used = selections[i] ?? allResultsOf(i)[0];
            if (used && (selections[i] || isGoodFit(used))) usedBy.set(used.name, [...(usedBy.get(used.name) ?? []), i]);
        }
    }

    /** Stops every CSV search and disowns it, so it cannot write into cleared state. */
    const discardBatch = useCallback(() => {
        rowAbortRef.current.abort();
        rowAbortRef.current = new AbortController();
        const running = batchAbortRef.current;
        batchAbortRef.current = null;
        running?.abort();
        setBatchMessage(null);
    }, []);

    useEffect(() => () => discardBatch(), [discardBatch]);

    // Leave a source that has been switched off on the server
    const { status: sessionStatus } = session;
    useEffect(() => {
        if (!sessionStatus || batchProcessing) return;
        const enabled = SOURCES.filter((s) => sessionStatus.enabledRoutes.includes(s.route));
        if (enabled.length > 0 && !enabled.some((s) => s.id === sourceMode)) setSourceMode(enabled[0].id);
    }, [sessionStatus, batchProcessing, sourceMode]);

    const clearAll = useCallback(() => {
        discardBatch();
        setQuery("");
        setSingleResult(null);
        setSingleOmapResult(null);
        setSingleRdocResult(null);
        setSingleError(null);
        setCsvRows([]);
        setCsvDetails([]);
        setCsvBatches([]);
        setStructureDrafts({});
        setNdaBatchState({});
        setOmapBatchState({});
        setRdocBatchState({});
        setExpandedRows(new Set());
        setSelections({});
        setOmapSelections({});
        setRdocSelections({});
        setMode("search");
        setShowClearModal(false);
        if (fileInputRef.current) fileInputRef.current.value = "";
        try { localStorage.removeItem(STORAGE_KEY); } catch { /* SSR */ }
        // SOURCE_MODE_KEY is intentionally preserved
    }, [discardBatch]);

    // Restore from localStorage after first client render
    useEffect(() => {
        setMounted(true);
        try {
            const saved = localStorage.getItem(SOURCE_MODE_KEY);
            if (saved === "nda" || saved === "omap" || saved === "rdoc") setSourceMode(saved);
        } catch { /* SSR */ }
        const session = loadRosettaSession();
        if (!session) return;
        if (session.mode) setMode(session.mode);
        if (session.query) setQuery(session.query);
        if (session.singleResult) setSingleResult(session.singleResult);
        if (session.singleOmapResult) setSingleOmapResult(session.singleOmapResult);
        if (session.singleRdocResult) setSingleRdocResult(session.singleRdocResult);
        if (session.csvRows?.length > 0) setCsvRows(session.csvRows);
        if (session.csvDetails) setCsvDetails(session.csvDetails);
        if (session.csvBatches) setCsvBatches(session.csvBatches);
        if (session.ndaBatchState && Object.keys(session.ndaBatchState).length > 0)
            setNdaBatchState(session.ndaBatchState as Record<number, RowState>);
        if (session.omapBatchState && Object.keys(session.omapBatchState).length > 0)
            setOmapBatchState(session.omapBatchState as Record<number, RowState>);
        if (session.rdocBatchState && Object.keys(session.rdocBatchState).length > 0)
            setRdocBatchState(session.rdocBatchState as Record<number, RowState>);
        if (session.selections && Object.keys(session.selections).length > 0) {
            setSelections(session.selections as Record<number, RosettaResult>);
        }
        if (session.omapSelections && Object.keys(session.omapSelections).length > 0) {
            setOmapSelections(session.omapSelections as Record<number, OmapResult>);
        }
        if (session.rdocSelections && Object.keys(session.rdocSelections).length > 0) {
            setRdocSelections(session.rdocSelections as Record<number, RdocResult>);
        }
    }, []); // eslint-disable-line react-hooks/exhaustive-deps

    // Persist sourceMode separately so it survives session clears
    useEffect(() => {
        if (!mounted) return;
        try { localStorage.setItem(SOURCE_MODE_KEY, sourceMode); } catch { /* quota */ }
    }, [mounted, sourceMode]);

    // Persist session to localStorage on relevant state changes
    useEffect(() => {
        if (!mounted) return;
        const cleanBS = (bs: Record<number, RowState>) =>
            Object.fromEntries(Object.entries(bs).filter(([, v]) => v.status === "done" || v.status === "error"));
        saveRosettaSession({
            mode, query, singleResult, singleOmapResult, singleRdocResult, csvRows, csvDetails, csvBatches,
            ndaBatchState: cleanBS(ndaBatchState),
            omapBatchState: cleanBS(omapBatchState),
            rdocBatchState: cleanBS(rdocBatchState),
            selections: selections as Record<string, RosettaResult>,
            omapSelections: omapSelections as Record<string, OmapResult>,
            rdocSelections: rdocSelections as Record<string, RdocResult>,
        });
    }, [mounted, mode, query, singleResult, singleOmapResult, singleRdocResult, csvRows, csvDetails, csvBatches, ndaBatchState, omapBatchState, rdocBatchState, selections, omapSelections, rdocSelections]);

    function filterNdaResults(results: RosettaResult[]): RosettaResult[] {
        const dbSet = new Set(databaseStructures.map((s) => s.toLowerCase()));
        const isInDb = (r: RosettaResult) =>
            r.dataStructures.some((s) => dbSet.has(s.toLowerCase()));

        // Keep the order: it is the ranking
        return databaseFilterEnabled && databaseStructures.length > 0 ? results.filter(isInDb) : results;
    }

    const runNdaSearch = async (description: string, exclude: string[] = [], signal?: AbortSignal) => {
        const res = await researchFetch("rosetta", { description, exclude: exclude.slice(-200) }, signal);
        return res.json() as Promise<{
            results: RosettaResult[];
            searchTerms: string[];
            candidateNames: string[];
        }>;
    };

    const runOmapSearchClient = async (description: string, excludeIds: number[] = [], signal?: AbortSignal) => {
        const res = await researchFetch("rosetta/omap", { description, exclude: excludeIds.slice(-200) }, signal);
        return res.json() as Promise<{
            results: OmapResult[];
            searchTerms: string[];
        }>;
    };

    const runRdocSearchClient = async (description: string, excludeIds: string[] = [], signal?: AbortSignal) => {
        const res = await researchFetch("rosetta/rdoc", { description, exclude: excludeIds.slice(-200) }, signal);
        return res.json() as Promise<{
            results: RdocResult[];
            searchTerms: string[];
        }>;
    };

    const handleSearch = async () => {
        const trimmed = query.trim();
        if (!trimmed || session.locked) return;
        setIsSearching(true);
        setSingleError(null);
        if (sourceMode === "omap") setSingleOmapResult(null);
        else if (sourceMode === "rdoc") setSingleRdocResult(null);
        else setSingleResult(null);
        try {
            if (sourceMode === "omap") {
                const data = await runOmapSearchClient(trimmed);
                setSingleOmapResult({ results: data.results, searchTerms: data.searchTerms });
            } else if (sourceMode === "rdoc") {
                const data = await runRdocSearchClient(trimmed);
                setSingleRdocResult({ results: data.results, searchTerms: data.searchTerms });
            } else {
                const data = await runNdaSearch(trimmed);
                setSingleResult({ rawResults: data.results, searchTerms: data.searchTerms });
            }
        } catch (err) {
            setSingleError(describeError(err));
        } finally {
            setIsSearching(false);
        }
    };

    const handleFileUpload = (file: File) => {
        const reader = new FileReader();
        reader.onload = (e) => {
            discardBatch();
            const text = e.target?.result as string;
            const rows = readRosettaCsv(text);
            const kept = rows.slice(0, MAX_CSV_ROWS);
            setCsvRows(kept.map((r) => r.description));
            setCsvDetails(kept);
            setCsvBatches([]);
            setStructureDrafts({});
            setSelections({});
            setOmapSelections({});
            setRdocSelections({});
            if (rows.length > MAX_CSV_ROWS)
                setBatchMessage(`Only the first ${MAX_CSV_ROWS} of ${rows.length} rows were loaded.`);
            setNdaBatchState({});
            setOmapBatchState({});
            setRdocBatchState({});
            setExpandedRows(new Set());
        };
        reader.readAsText(file);
    };

    const downloadFile = (filename: string, content: string, type: string) => {
        const blob = new Blob([content], { type });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
    };

    const exportCSV = () => {
        if (sourceMode === "rdoc") {
            const header = ["input_description", "domain", "construct", "units", "match_reason"];
            const rows = csvRows.map((row, i) => {
                const sel = rdocSelections[i];
                if (!sel) return [row, "", "", "", ""];
                return [
                    row,
                    sel.construct.domain,
                    sel.construct.construct,
                    sel.construct.units.map((u) => u.name).join("|"),
                    sel.matchReason,
                ];
            });
            downloadFile("rosetta-rdoc-mapping.csv", [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\n"), "text/csv");
            return;
        }
        if (sourceMode === "omap") {
            const header = ["input_description", "concept_id", "concept_name", "domain", "vocabulary", "concept_code", "standard_concept", "confidence"];
            const rows = csvRows.map((row, i) => {
                const sel = omapSelections[i];
                if (!sel) return [row, "", "", "", "", "", "", ""];
                return [
                    row,
                    String(sel.conceptId),
                    sel.conceptName,
                    sel.domainId,
                    sel.vocabularyId,
                    sel.conceptCode,
                    sel.standardConcept ?? "",
                    confidenceLabel(sel.score, sel.matchedBy, sel.descriptionOverlap).label,
                ];
            });
            downloadFile("rosetta-omap-mapping.csv", [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\n"), "text/csv");
            return;
        }
        const header = ["input_description", "element_name", "data_structures", "nda_description", "confidence", "best_structure", "variable_name", "reason"];
        const rows = csvRows.map((row, i) => {
            const sel = selections[i];
            if (!sel) return [row, "", "", "", "", "", csvDetails[i]?.name ?? "", ""];
            return [
                row,
                sel.name,
                sel.dataStructures.join("|"),
                sel.description,
                ndaConfidence(sel).label,
                sel.dataStructures[0] ?? "",
                csvDetails[i]?.name ?? "",
                sel.reason ?? "",
            ];
        });
        downloadFile("rosetta-mapping.csv", [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\n"), "text/csv");
    };

    const exportJSON = () => {
        if (sourceMode === "rdoc") {
            const data = csvRows.map((row, i) => {
                const sel = rdocSelections[i];
                if (!sel) return { inputDescription: row, domain: null, construct: null, units: null, matchReason: null };
                return {
                    inputDescription: row,
                    domain: sel.construct.domain,
                    construct: sel.construct.construct,
                    units: sel.construct.units.map((u) => u.name),
                    matchReason: sel.matchReason,
                    ndaElements: sel.ndaElements.map((e) => ({ name: e.name, description: e.description })),
                };
            });
            downloadFile("rosetta-rdoc-mapping.json", JSON.stringify(data, null, 2), "application/json");
            return;
        }
        if (sourceMode === "omap") {
            const data = csvRows.map((row, i) => {
                const sel = omapSelections[i];
                if (!sel) return { inputDescription: row, conceptId: null, conceptName: null, domain: null, vocabulary: null, confidence: null };
                return {
                    inputDescription: row,
                    conceptId: sel.conceptId,
                    conceptName: sel.conceptName,
                    conceptCode: sel.conceptCode,
                    domain: sel.domainId,
                    vocabulary: sel.vocabularyId,
                    standardConcept: sel.standardConcept,
                    confidence: confidenceLabel(sel.score, sel.matchedBy, sel.descriptionOverlap).label,
                };
            });
            downloadFile("rosetta-omap-mapping.json", JSON.stringify(data, null, 2), "application/json");
            return;
        }
        const data = csvRows.map((row, i) => {
            const sel = selections[i];
            if (!sel)
                return { inputDescription: row, elementName: null, dataStructures: [], ndaDescription: null, confidence: null };
            return {
                inputDescription: row,
                elementName: sel.name,
                dataStructures: sel.dataStructures,
                ndaDescription: sel.description,
                notes: sel.notes ?? null,
                confidence: ndaConfidence(sel).label,
                bestStructure: sel.dataStructures[0] ?? null,
                variableName: csvDetails[i]?.name ?? null,
                reason: sel.reason ?? null,
            };
        });
        downloadFile("rosetta-mapping.json", JSON.stringify(data, null, 2), "application/json");
    };

    const planRows = async (rows: number[], signal?: AbortSignal): Promise<CsvBatch[]> => {
        const build = (maxChars: number) => ({
            rows: rows.map((i) => ({
                row: i,
                description: csvRows[i].slice(0, maxChars),
                name: csvDetails[i]?.name?.slice(0, 100),
                values: csvDetails[i]?.values?.slice(0, 80),
            })),
        });
        let maxChars = Math.min(maxDescriptionChars, Math.floor(PLAN_TEXT_CHARS / rows.length));
        let body = build(maxChars);
        // The server limits bytes, and most non-English letters take two or three
        while (maxChars > 20 && new TextEncoder().encode(JSON.stringify(body)).length > PLAN_MAX_BYTES) {
            maxChars = Math.floor(maxChars * 0.8);
            body = build(maxChars);
        }
        const res = await researchFetch("rosetta/plan", body, signal);
        return ((await res.json()) as { batches: CsvBatch[] }).batches;
    };

    const matchRows = async (
        batch: CsvBatch,
        signal?: AbortSignal,
        structureRequired = false,
    ): Promise<Record<number, RowState>> => {
        const body = {
            structureRequired,
            label: batch.label,
            structures: batch.structures,
            rows: batch.rows.map(({ row, meaning }) => ({
                row,
                meaning,
                description: csvRows[row],
                name: csvDetails[row]?.name?.slice(0, 100),
                values: csvDetails[row]?.values?.slice(0, 200),
            })),
        };
        const res = await researchFetch("rosetta/match", body, signal);
        const data = (await res.json()) as { rows: Array<{ row: number; results: RosettaResult[] }> };
        return Object.fromEntries(data.rows.map((r) => [r.row, { status: "done" as const, rawResults: r.results }]));
    };

    /** Matches a whole group again, using the structure the user chose. */
    const rematchGroup = async (key: string, structure: string) => {
        if (batchProcessing || session.locked) return;
        const isMember = (b: CsvBatch) => groupKeyOf(b) === key;
        const members = csvBatches.filter(isMember).map((b) => ({ ...b, structures: [structure] }));
        const rows = members.flatMap((b) => b.rows.map((r) => r.row));
        const before = ndaBatchState;
        if (rows.some((i) => before[i]?.status === "loading")) return;
        const abort = new AbortController();
        const { signal } = abort;
        batchAbortRef.current = abort;
        setBatchMessage(null);
        setNdaBatchState((prev) => ({ ...prev, ...Object.fromEntries(rows.map((i) => [i, { status: "loading" as const }])) }));
        const restore = (indexes: number[]) =>
            setNdaBatchState((prev) => {
                const next = { ...prev };
                for (const i of indexes) {
                    if (before[i]) next[i] = before[i];
                    else delete next[i];
                }
                return next;
            });
        setBatchProcessing(true);
        const done = new Set<number>();
        try {
            for (const batch of members) {
                const result = await matchRows(batch, signal, true);
                if (signal.aborted) break;
                setNdaBatchState((prev) => ({ ...prev, ...result }));
                setSelections((prev) => Object.fromEntries(Object.entries(prev).filter(([i]) => !(i in result))));
                batch.rows.forEach((r) => done.add(r.row));
                setCsvBatches((prev) =>
                    prev.map((b) => (b.rows[0]?.row === batch.rows[0].row ? { ...b, structures: [structure] } : b)),
                );
            }
        } catch (err) {
            if (!signal.aborted) setBatchMessage(describeError(err));
        } finally {
            // After Clear or a new upload the rows are no longer ours to restore
            if (batchAbortRef.current === abort) {
                batchAbortRef.current = null;
                restore(rows.filter((i) => !done.has(i)));
                if (signal.aborted) setBatchMessage("Cancelled. Rows that were not matched again kept their results.");
            }
            setBatchProcessing(false);
        }
    };

    /** What the row means, for searches that look at it alone. */
    const rowSearchText = (i: number) => {
        const meaning = csvBatches.flatMap((b) => b.rows).find((r) => r.row === i)?.meaning;
        const full = meaning && meaning !== csvRows[i] ? `${csvRows[i]} (${meaning})` : csvRows[i];
        return full.length <= maxDescriptionChars ? full : csvRows[i];
    };

    /** Runs one description through the given source and returns its row state. */
    const searchRow = async (
        source: typeof sourceMode,
        row: string,
        signal?: AbortSignal,
    ): Promise<RowState> => {
        if (source === "omap") {
            const data = await runOmapSearchClient(row, [], signal);
            return { status: "done", omapResults: data.results, searchTerms: data.searchTerms };
        }
        if (source === "rdoc") {
            const data = await runRdocSearchClient(row, [], signal);
            return { status: "done", rdocResults: data.results, searchTerms: data.searchTerms };
        }
        const data = await runNdaSearch(row, [], signal);
        return { status: "done", rawResults: data.results, searchTerms: data.searchTerms };
    };

    const handleBatchProcess = async () => {
        if (csvRows.length === 0 || batchProcessing || session.locked) return;
        // Capture mode at start — navigation is locked during processing
        const source = sourceMode;
        const setBS = setActiveBatchState;
        const abort = new AbortController();
        batchAbortRef.current = abort;
        setBatchProcessing(true);
        setBatchMessage(null);

        // Continue an unfinished batch; otherwise start over
        const rowsToRun = canContinue
            ? unfinishedRows
            : csvRows.map((_, i) => i).filter((i) => csvRows[i].length <= maxDescriptionChars);
        if (!canContinue) {
            if (source === "omap") setOmapSelections({});
            else if (source === "rdoc") setRdocSelections({});
            else {
                setSelections({});
                setCsvBatches([]);
                setStructureDrafts({});
            }
            setExpandedRows(new Set());
        }
        setBS((prev) => ({
            ...prev,
            ...Object.fromEntries(
                csvRows.flatMap((row, i): Array<[number, RowState]> =>
                    row.length > maxDescriptionChars
                        ? [[i, { status: "error", error: "Description is too long" }]]
                        : [],
                ),
            ),
            ...Object.fromEntries(rowsToRun.map((i) => [i, { status: "loading" as const }])),
        }));

        let stopped = false;
        /** Runs one request, waiting out rate limits. Returns null if it failed or the batch should stop. */
        const attempt = async <T,>(work: () => Promise<T>, onError: (message: string) => void): Promise<T | null> => {
            for (let tries = 0; !stopped && !abort.signal.aborted; tries++) {
                try {
                    return await work();
                } catch (err) {
                    if (abort.signal.aborted) return null;
                    const code = err instanceof ResearchApiError ? err.code : "unknown";
                    if (code === "rate_limited" && tries < MAX_RATE_LIMIT_WAITS) {
                        const waitMs = (err as ResearchApiError).retryAfterMs ?? 15_000;
                        setBatchMessage(`Paused for the rate limit. Resuming in about ${Math.ceil(waitMs / 1000)} seconds…`);
                        await abortableDelay(waitMs, abort.signal);
                        if (!abort.signal.aborted && !stopped) setBatchMessage(null);
                        continue;
                    }
                    if (BATCH_STOP_CODES.has(code)) {
                        stopped = true;
                        setBatchMessage(`Batch stopped: ${describeError(err)}`);
                    } else {
                        onError(describeError(err));
                    }
                    return null;
                }
            }
            return null;
        };
        const failRows = (rows: number[]) => (error: string) =>
            setBS((prev) => ({ ...prev, ...Object.fromEntries(rows.map((i) => [i, { status: "error" as const, error }])) }));

        /** NDA: read the whole file first, then match related rows together. */
        const matchTogether = async () => {
            let batches = canContinue ? csvBatches : [];
            if (batches.length === 0) {
                setBatchMessage("Reading the whole file to see which rows belong together…");
                const plan = await attempt(() => planRows(rowsToRun, abort.signal), (error) => {
                    failRows(rowsToRun)(error);
                    setBatchMessage(error);
                });
                if (!plan) return;
                setBatchMessage(null);
                batches = plan;
                setCsvBatches(plan);
            }
            const wanted = new Set(rowsToRun);
            const queue = batches
                .map((batch) => ({ ...batch, rows: batch.rows.filter((r) => wanted.has(r.row)) }))
                .filter((batch) => batch.rows.length > 0);
            const worker = async () => {
                for (let batch = queue.shift(); batch && !stopped && !abort.signal.aborted; batch = queue.shift()) {
                    const current = batch;
                    const done = await attempt(
                        () => matchRows(current, abort.signal),
                        failRows(current.rows.map((r) => r.row)),
                    );
                    if (done) setBS((prev) => ({ ...prev, ...done }));
                }
            };
            await Promise.all(Array.from({ length: PARALLEL_BATCHES }, worker));
        };

        try {
            if (source === "nda") {
                await matchTogether();
            } else {
                for (const i of rowsToRun) {
                    const result = await attempt(() => searchRow(source, csvRows[i], abort.signal), failRows([i]));
                    if (stopped || abort.signal.aborted) break;
                    if (!result) continue;
                    setBS((prev) => ({ ...prev, [i]: result }));
                    if (i === 0 && (result.omapResults ?? result.rdocResults ?? []).length > 0)
                        setExpandedRows((prev) => new Set([...prev, i]));
                }
            }
        } finally {
            // Rows that were never reached go back to idle. After Clear or a new
            // upload a different batch may own the state, so leave it alone.
            if (batchAbortRef.current === abort) {
                batchAbortRef.current = null;
                setBS((prev) =>
                    Object.fromEntries(Object.entries(prev).filter(([, v]) => v.status !== "loading")),
                );
                if (abort.signal.aborted) setBatchMessage("Batch cancelled. Finished rows were kept.");
            }
            setBatchProcessing(false);
        }
    };

    const toggleRow = (i: number) => {
        setExpandedRows((prev) => {
            const next = new Set(prev);
            if (next.has(i)) next.delete(i);
            else next.add(i);
            return next;
        });
    };

    const loadMoreRow = async (i: number) => {
        const row = csvRows[i];
        if (!row) return;
        const mode = sourceMode;
        const { signal } = rowAbortRef.current;
        setBatchMessage(null);
        const setBS = mode === "nda" ? setNdaBatchState : mode === "omap" ? setOmapBatchState : setRdocBatchState;
        const currentBS = mode === "nda" ? ndaBatchState : mode === "omap" ? omapBatchState : rdocBatchState;
        setBS((prev) => ({ ...prev, [i]: { ...prev[i], status: "loading" } }));
        if (mode === "rdoc") {
            const existing = currentBS[i]?.rdocResults ?? [];
            const excludeIds = existing.map((r) => r.construct.id);
            try {
                const data = await runRdocSearchClient(row, excludeIds, signal);
                setBS((prev) => ({
                    ...prev,
                    [i]: { status: "done", rdocResults: [...existing, ...data.results], searchTerms: prev[i]?.searchTerms ?? data.searchTerms },
                }));
            } catch (err) {
                if (signal.aborted) return;
                setBatchMessage(describeError(err));
                setBS((prev) => ({
                    ...prev,
                    [i]: { status: "done", rdocResults: existing, searchTerms: prev[i]?.searchTerms },
                }));
            }
            return;
        }
        if (mode === "omap") {
            const existing = currentBS[i]?.omapResults ?? [];
            const excludeIds = existing.map((r) => r.conceptId);
            try {
                const data = await runOmapSearchClient(row, excludeIds, signal);
                setBS((prev) => ({
                    ...prev,
                    [i]: { status: "done", omapResults: [...existing, ...data.results], searchTerms: prev[i]?.searchTerms ?? data.searchTerms },
                }));
            } catch (err) {
                if (signal.aborted) return;
                setBatchMessage(describeError(err));
                setBS((prev) => ({
                    ...prev,
                    [i]: { status: "done", omapResults: existing, searchTerms: prev[i]?.searchTerms },
                }));
            }
            return;
        }
        const existing = currentBS[i]?.rawResults ?? [];
        const exclude = existing.map((r) => r.name);
        try {
            const data = await runNdaSearch(rowSearchText(i), exclude, signal);
            setBS((prev) => ({
                ...prev,
                [i]: { status: "done", rawResults: [...existing, ...data.results], searchTerms: prev[i]?.searchTerms ?? data.searchTerms },
            }));
        } catch (err) {
            if (signal.aborted) return;
            setBatchMessage(describeError(err));
            setBS((prev) => ({
                ...prev,
                [i]: { status: "done", rawResults: existing, searchTerms: prev[i]?.searchTerms },
            }));
        }
    };

    const reSearchRow = async (i: number) => {
        const row = csvRows[i];
        if (!row) return;
        const mode = sourceMode;
        const setBS = mode === "nda" ? setNdaBatchState : mode === "omap" ? setOmapBatchState : setRdocBatchState;
        const { signal } = rowAbortRef.current;
        setBatchMessage(null);
        setBS((prev) => ({ ...prev, [i]: { status: "loading" } }));
        setExpandedRows((prev) => new Set([...prev, i]));
        try {
            const result = await searchRow(mode, mode === "nda" ? rowSearchText(i) : row, signal);
            setBS((prev) => ({ ...prev, [i]: result }));
        } catch (err) {
            if (signal.aborted) return;
            setBS((prev) => ({
                ...prev,
                [i]: { status: "error", error: describeError(err) },
            }));
            setBatchMessage(describeError(err));
        }
    };

    return (
        <div className="space-y-4">
            {/* Header + Database Filter Checkbox */}
            <div className="mb-8">
                <div className="flex items-center justify-between gap-3 mb-4">
                    <h1 className="text-3xl font-bold">
                        Rosetta Mapper
                        <span className="ml-1 px-2 py-0.5 text-sm font-semibold bg-indigo-100 text-indigo-600 rounded-full align-middle">
                            beta
                        </span>
                    </h1>
                    {(query || singleResult || csvRows.length > 0) && (
                        <button
                            onClick={() => setShowClearModal(true)}
                            className="flex items-center gap-1.5 px-3 py-1.5 text-sm text-gray-500 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors border border-transparent hover:border-red-200"
                            title="Clear all results"
                        >
                            <Trash2 className="w-4 h-4" />
                            Clear
                        </button>
                    )}
                </div>
                <p className="text-gray-600">
                    Describe a data element in plain language and Rosetta will
                    find the best matching{" "}
                    {sourceMode === "omap" ? "OMOP vocabulary concepts" : sourceMode === "rdoc" ? "RDoC constructs with linked NDA elements" : "NDA data elements"}{" "}
                    using AI.
                </p>
                {/* NDA / OMOP / RDoC source toggle */}
                <div className="flex items-start gap-3 mt-3">
                    {SOURCES.filter((s) => session.isRouteEnabled(s.route)).map(({ id: m }) => {
                        const labels: Record<typeof m, { short: string; sub: string }> = {
                            nda:  { short: "NDA",  sub: "NIMH Data Archive elements" },
                            omap: { short: "OMOP", sub: "OHDSI standard vocabulary (SNOMED, LOINC)" },
                            rdoc: { short: "RDoC", sub: "NIMH Research Domain Criteria" },
                        };
                        return (
                            <button
                                key={m}
                                onClick={() => setSourceMode(m)}
                                disabled={batchProcessing}
                                title={batchProcessing ? "Cannot switch source while batch is running" : undefined}
                                className={`flex flex-col items-start px-3 py-2 rounded-lg border text-left transition-colors ${
                                    batchProcessing
                                        ? "opacity-50 cursor-not-allowed"
                                        : ""
                                } ${
                                    sourceMode === m
                                        ? "border-indigo-400 bg-indigo-50 text-indigo-700"
                                        : "border-gray-200 bg-white text-gray-500 hover:border-gray-300 hover:bg-gray-50"
                                }`}
                            >
                                <span className="text-xs font-semibold">{labels[m].short}</span>
                                <span className="text-xs text-gray-400 mt-0.5 font-normal">{labels[m].sub}</span>
                            </button>
                        );
                    })}
                </div>
                {/* <div className="-mb-8">
                    <label className="flex items-center space-x-3 cursor-pointer">
                        <input
                            type="checkbox"
                            checked={databaseFilterEnabled}
                            onChange={(e) =>
                                setDatabaseFilterEnabled(e.target.checked)
                            }
                            className="w-4 h-4 text-blue-600 bg-gray-100 border-gray-300 rounded focus:ring-blue-500 focus:ring-2 flex-shrink-0 self-center"
                        />
                        <div className="flex items-center space-x-2">
                            <div className="w-32 h-32 relative flex items-center justify-center self-center">
                                <Image
                                    src="/impact.png"
                                    alt="IMPACT Logo"
                                    width={128}
                                    height={128}
                                    className="object-contain"
                                />
                            </div>
                            {databaseConnectionError && (
                                <p className="text-sm text-red-600 ml-2">
                                    {databaseConnectionError}
                                </p>
                            )}
                            {loadingDatabaseStructures && (
                                <div className="animate-spin rounded-full h-3 w-3 border-b-2 border-blue-500"></div>
                            )}
                        </div>
                        {databaseFilterEnabled &&
                            databaseStructures.length > 0 && (
                                <p className="text-xs text-gray-500 ml-2">
                                    Filtering by {databaseStructures.length}{" "}
                                    available structures
                                </p>
                            )}
                    </label>
                </div> */}
            </div>

            <AccessCodePanel session={session} />

            {/* Mode toggle */}
            <div className="flex gap-2 border-b border-gray-200 pb-0">
                <button
                    onClick={() => setMode("search")}
                    disabled={batchProcessing}
                    title={batchProcessing ? "Cannot switch mode while batch is running" : undefined}
                    className={`pb-3 px-1 border-b-2 font-medium text-sm transition-colors ${
                        batchProcessing ? "opacity-50 cursor-not-allowed" : ""
                    } ${
                        mode === "search"
                            ? "border-indigo-500 text-indigo-600"
                            : "border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300"
                    }`}
                >
                    <span className="flex items-center gap-1.5">
                        <Search className="w-4 h-4" />
                        Search
                    </span>
                </button>
                <button
                    onClick={() => setMode("csv")}
                    disabled={batchProcessing}
                    title={batchProcessing ? "Cannot switch mode while batch is running" : undefined}
                    className={`pb-3 px-1 border-b-2 font-medium text-sm transition-colors ${
                        batchProcessing ? "opacity-50 cursor-not-allowed" : ""
                    } ${
                        mode === "csv"
                            ? "border-indigo-500 text-indigo-600"
                            : "border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300"
                    }`}
                >
                    <span className="flex items-center gap-1.5">
                        <Upload className="w-4 h-4" />
                        Batch via CSV
                    </span>
                </button>
            </div>

            {/* Search mode */}
            {mode === "search" && (
                <div className="space-y-4">
                    <div className="flex gap-2">
                        <input
                            type="text"
                            className="flex-1 border border-gray-300 rounded-lg px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-400"
                            placeholder="e.g. self-reported depression severity over the past two weeks"
                            value={query}
                            maxLength={maxDescriptionChars}
                            onChange={(e) => setQuery(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === "Enter") void handleSearch();
                            }}
                        />
                        <button
                            onClick={() => void handleSearch()}
                            disabled={isSearching || session.locked || !query.trim()}
                            className="px-5 py-2.5 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
                        >
                            {isSearching ? (
                                <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                                <Search className="w-4 h-4" />
                            )}
                            Find Elements
                        </button>
                    </div>

                    {isSearching && (
                        <div className="flex items-center gap-2 text-gray-500 text-sm">
                            <Loader2 className="w-4 h-4 animate-spin" />
                            {sourceMode === "omap" ? "Searching OMOP vocabulary…" : sourceMode === "rdoc" ? "Classifying RDoC constructs…" : "Searching NDA data elements…"}
                        </div>
                    )}

                    {singleError && (
                        <div className="text-red-600 text-sm bg-red-50 border border-red-200 rounded-lg px-4 py-3">
                            {singleError}
                        </div>
                    )}

                    {/* NDA single results */}
                    {sourceMode === "nda" && singleResult && (
                        <div className="space-y-3">
                            {singleResult.searchTerms.length > 0 && (
                                <div className="text-xs text-gray-500 flex flex-wrap gap-1 items-center">
                                    <span className="font-medium text-gray-400">Terms used:</span>
                                    {singleResult.searchTerms.map((t) => (
                                        <span key={t} className="px-2 py-0.5 bg-gray-100 rounded font-mono">{t}</span>
                                    ))}
                                </div>
                            )}
                            {filterNdaResults(singleResult.rawResults).length === 0 ? (
                                <div className="text-center py-10 text-gray-500">
                                    <Search className="w-10 h-10 mx-auto mb-3 text-gray-300" />
                                    <p className="font-medium">No matching elements found</p>
                                    <p className="text-sm mt-1">Try rephrasing with more clinical or technical terms.</p>
                                    {databaseFilterEnabled && (
                                        <p className="text-xs mt-2 text-gray-400">DB filter is on — results are limited to IMPACT-MH structures.</p>
                                    )}
                                </div>
                            ) : (
                                <div className="space-y-2">
                                    <p className="text-xs text-gray-500">
                                        {filterNdaResults(singleResult.rawResults).length} match{filterNdaResults(singleResult.rawResults).length !== 1 ? "es" : ""}
                                        {databaseFilterEnabled ? " (IMPACT-MH only)" : ""}
                                    </p>
                                    {filterNdaResults(singleResult.rawResults).map((r) => (
                                        <ResultCard
                                            key={r.name}
                                            result={r}
                                            databaseFilterEnabled={databaseFilterEnabled}
                                            databaseStructures={databaseStructures}
                                            databaseElementNames={databaseElementNames}
                                            onElementSearch={onElementSearch}
                                            onStructureSearch={onStructureSearch}
                                        />
                                    ))}
                                </div>
                            )}
                        </div>
                    )}

                    {/* OMOP single results */}
                    {sourceMode === "omap" && singleOmapResult && (
                        <div className="space-y-3">
                            {singleOmapResult.searchTerms.length > 0 && (
                                <div className="text-xs text-gray-500 flex flex-wrap gap-1 items-center">
                                    <span className="font-medium text-gray-400">Terms used:</span>
                                    {singleOmapResult.searchTerms.map((t) => (
                                        <span key={t} className="px-2 py-0.5 bg-gray-100 rounded font-mono">{t}</span>
                                    ))}
                                </div>
                            )}
                            {singleOmapResult.results.length === 0 ? (
                                <div className="text-center py-10 text-gray-500">
                                    <Search className="w-10 h-10 mx-auto mb-3 text-gray-300" />
                                    <p className="font-medium">No matching OMOP concepts found</p>
                                    <p className="text-sm mt-1">Try a shorter clinical term, e.g. &ldquo;depressive disorder&rdquo; or &ldquo;PHQ-9&rdquo;.</p>
                                </div>
                            ) : (
                                <div className="space-y-2">
                                    <p className="text-xs text-gray-500">
                                        {singleOmapResult.results.length} match{singleOmapResult.results.length !== 1 ? "es" : ""}
                                    </p>
                                    {singleOmapResult.results.map((r) => (
                                        <OmapResultCard key={r.conceptId} result={r} />
                                    ))}
                                </div>
                            )}
                        </div>
                    )}

                    {/* RDoC single results */}
                    {sourceMode === "rdoc" && singleRdocResult && (
                        <div className="space-y-3">
                            {singleRdocResult.searchTerms.length > 0 && (
                                <div className="text-xs text-gray-500 flex flex-wrap gap-1 items-center">
                                    <span className="font-medium text-gray-400">NDA terms used:</span>
                                    {singleRdocResult.searchTerms.map((t) => (
                                        <span key={t} className="px-2 py-0.5 bg-gray-100 rounded font-mono">{t}</span>
                                    ))}
                                </div>
                            )}
                            {singleRdocResult.results.length === 0 ? (
                                <div className="text-center py-10 text-gray-500">
                                    <Search className="w-10 h-10 mx-auto mb-3 text-gray-300" />
                                    <p className="font-medium">No matching RDoC constructs found</p>
                                    <p className="text-sm mt-1">The RDoC matrix may still be loading — try again in a moment.</p>
                                </div>
                            ) : (
                                <div className="space-y-2">
                                    <p className="text-xs text-gray-500">
                                        Top {singleRdocResult.results.length} RDoC construct{singleRdocResult.results.length !== 1 ? "s" : ""}
                                    </p>
                                    {singleRdocResult.results.map((r) => (
                                        <RdocResultCard key={r.construct.id} result={r} expanded={false} />
                                    ))}
                                </div>
                            )}
                        </div>
                    )}
                </div>
            )}

            {/* CSV batch mode */}
            {mode === "csv" && (
                <div className="space-y-4">
                    {csvRows.length === 0 ? (
                        <div
                            className="border-2 border-dashed border-gray-300 rounded-xl p-12 text-center cursor-pointer hover:border-indigo-400 hover:bg-indigo-50 transition-colors"
                            onClick={() => fileInputRef.current?.click()}
                            onDragOver={(e) => e.preventDefault()}
                            onDrop={(e) => {
                                e.preventDefault();
                                const file = e.dataTransfer.files[0];
                                if (file) handleFileUpload(file);
                            }}
                        >
                            <Upload className="w-10 h-10 mx-auto mb-3 text-gray-400" />
                            <p className="font-medium text-gray-700">
                                Drop a CSV file here or click to upload
                            </p>
                            <p className="text-sm text-gray-500 mt-1">
                                One variable per row, up to 100 rows. A single column of descriptions
                                works. For better matches, add a header row with description,
                                name and values columns, or use a REDCap data dictionary.
                            </p>
                            <input
                                ref={fileInputRef}
                                type="file"
                                accept=".csv"
                                className="hidden"
                                onChange={(e) => {
                                    const file = e.target.files?.[0];
                                    if (file) handleFileUpload(file);
                                }}
                            />
                        </div>
                    ) : (
                        <div className="space-y-3">
                            <div className="flex items-center justify-between">
                                <p className="text-sm text-gray-600">
                                    <span className="font-medium">
                                        {csvRows.length}
                                    </span>{" "}
                                    description{csvRows.length !== 1 ? "s" : ""}{" "}
                                    loaded
                                    {databaseFilterEnabled && (
                                        <span className="ml-1 text-gray-400">
                                            (results filtered to IMPACT-MH)
                                        </span>
                                    )}
                                </p>
                                <div className="flex gap-2">
                                    <button
                                        onClick={() => {
                                            discardBatch();
                                            setCsvRows([]);
        setCsvDetails([]);
        setCsvBatches([]);
        setStructureDrafts({});
                                            setNdaBatchState({});
                                            setOmapBatchState({});
                                            setRdocBatchState({});
                                            setExpandedRows(new Set());
                                            setSelections({});
                                            setOmapSelections({});
                                            setRdocSelections({});
                                            if (fileInputRef.current)
                                                fileInputRef.current.value = "";
                                        }}
                                        className="text-sm text-gray-500 hover:text-gray-700 flex items-center gap-1"
                                    >
                                        <X className="w-4 h-4" />
                                        Clear
                                    </button>
                                    {batchProcessing && (
                                        <button
                                            onClick={() => batchAbortRef.current?.abort()}
                                            className="px-3 py-1.5 text-sm border border-gray-300 rounded-lg hover:bg-gray-50"
                                        >
                                            Cancel
                                        </button>
                                    )}
                                    <button
                                        onClick={() =>
                                            void handleBatchProcess()
                                        }
                                        disabled={batchProcessing || session.locked}
                                        className="px-4 py-1.5 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 disabled:opacity-50 flex items-center gap-2"
                                    >
                                        {batchProcessing ? (
                                            <>
                                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                                Searching…
                                            </>
                                        ) : (
                                            <>
                                                <Search className="w-3.5 h-3.5" />
                                                {canContinue
                                                    ? `Continue (${unfinishedRows.length} left)`
                                                    : "Find Elements"}
                                            </>
                                        )}
                                    </button>
                                </div>
                            </div>

                            {tooLongCount > 0 && (
                                <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                                    {tooLongCount} row{tooLongCount !== 1 ? "s are" : " is"} over the{" "}
                                    {maxDescriptionChars.toLocaleString()}-character limit and will be skipped.
                                </p>
                            )}
                            {batchMessage && (
                                <p
                                    role="status"
                                    className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2"
                                >
                                    {batchMessage}
                                </p>
                            )}

                            <datalist id="rosetta-structures">
                                {databaseStructures.map((name) => (
                                    <option key={name} value={name} />
                                ))}
                            </datalist>

                            {/* Accordion rows */}
                            <div className="border border-gray-200 rounded-lg overflow-hidden">
                                {(() => {
                                    const nodes: React.ReactNode[] = [];
                                    let lastGroupKey: string | undefined;
                                    rowOrder.forEach((i) => {
                                        const row = csvRows[i];
                                        const sel = sourceMode === "nda" ? selections[i] : undefined;
                                        const omapSel = sourceMode === "omap" ? omapSelections[i] : undefined;
                                        const rdocSel = sourceMode === "rdoc" ? rdocSelections[i] : undefined;
                                        const groupKey = sourceMode === "nda"
                                            ? sel?.dataStructures[0]
                                            : sourceMode === "omap"
                                            ? omapSel?.domainId
                                            : rdocSel?.construct.domain;
                                        const groupLabel = groupKey ?? "Other";
                                        const group = showGroups ? groupByRow.get(i) : undefined;
                                        if (group && groupKeyOf(group) !== lastGroupKey) {
                                            const key = groupKeyOf(group);
                                            const count = csvBatches
                                                .filter((b) => groupKeyOf(b) === key)
                                                .reduce((total, b) => total + b.rows.length, 0);
                                            const draft = (structureDrafts[key] ?? "").trim();
                                            const groupBusy = csvBatches.some(
                                                (b) =>
                                                    groupKeyOf(b) === key &&
                                                    b.rows.some((r) => ndaBatchState[r.row]?.status === "loading"),
                                            );
                                            nodes.push(
                                                <form
                                                    key={`group-${key}-${i}`}
                                                    className="px-4 py-2 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center gap-2"
                                                    onSubmit={(e) => {
                                                        e.preventDefault();
                                                        if (/^\w{1,64}$/.test(draft)) void rematchGroup(key, draft);
                                                    }}
                                                >
                                                    <span className="text-sm font-medium text-slate-700">{group.label}</span>
                                                    {group.structures.map((name) => (
                                                        <span
                                                            key={name}
                                                            className="text-xs font-mono px-2 py-0.5 bg-white text-slate-600 rounded border border-slate-200"
                                                        >
                                                            {name}
                                                        </span>
                                                    ))}
                                                    <span className="text-xs text-gray-400">
                                                        {count} row{count !== 1 ? "s" : ""}
                                                    </span>
                                                    <span className="ml-auto flex items-center gap-1.5">
                                                        <input
                                                            list="rosetta-structures"
                                                            value={structureDrafts[key] ?? ""}
                                                            onChange={(e) =>
                                                                setStructureDrafts((prev) => ({ ...prev, [key]: e.target.value }))
                                                            }
                                                            placeholder="Use another structure"
                                                            aria-label={`Structure for ${group.label}`}
                                                            className="w-44 text-xs font-mono px-2 py-1 border border-gray-300 rounded"
                                                        />
                                                        <button
                                                            type="submit"
                                                            disabled={batchProcessing || groupBusy || session.locked || !/^\w{1,64}$/.test(draft)}
                                                            className="text-xs px-2 py-1 border border-gray-300 rounded bg-white hover:bg-gray-50 disabled:opacity-40"
                                                        >
                                                            Match again
                                                        </button>
                                                    </span>
                                                </form>,
                                            );
                                        }
                                        const hasSelection = sourceMode === "nda" ? !!sel : sourceMode === "omap" ? !!omapSel : !!rdocSel;
                                        // Insert a group header when a new group starts
                                        if (!showGroups && hasSelection && groupKey !== lastGroupKey) {
                                            const countInGroup = csvRows.filter((_, j) =>
                                                sourceMode === "nda"
                                                    ? selections[j]?.dataStructures[0] === groupKey
                                                    : sourceMode === "omap"
                                                    ? omapSelections[j]?.domainId === groupKey
                                                    : rdocSelections[j]?.construct.domain === groupKey
                                            ).length;
                                            nodes.push(
                                                <div
                                                    key={`group-header-${groupLabel}-${i}`}
                                                    className="px-4 py-2 bg-slate-50 border-t border-slate-200 flex items-center gap-2"
                                                >
                                                    <span className="text-xs font-mono font-medium px-2 py-0.5 bg-white text-slate-600 rounded border border-slate-200">
                                                        {groupLabel}
                                                    </span>
                                                    <span className="text-xs text-gray-400">
                                                        {countInGroup} element{countInGroup !== 1 ? "s" : ""}
                                                    </span>
                                                </div>,
                                            );
                                        }
                                        lastGroupKey = group ? groupKeyOf(group) : hasSelection && !showGroups ? groupKey : undefined;
                                        const suggested = sourceMode === "nda" && !sel ? (allResultsOf(i)[0] as RosettaResult | undefined) : undefined;
                                        const sharedElement = sel?.name ?? (isGoodFit(suggested) ? suggested.name : undefined);
                                        const sharedWith = (sharedElement ? (usedBy.get(sharedElement) ?? []) : []).filter((j) => j !== i);
                                        const state = activeBatchState[i];
                                        const isExpanded = expandedRows.has(i);
                                        const allResults = sourceMode === "nda"
                                            ? filterNdaResults(state?.rawResults ?? [])
                                            : sourceMode === "omap"
                                            ? (state?.omapResults ?? [])
                                            : (state?.rdocResults ?? []);
                                        const resultCount = allResults.length;
                                        const selDisplayName = sourceMode === "nda"
                                            ? sel?.name
                                            : sourceMode === "omap"
                                            ? omapSel?.conceptName
                                            : rdocSel?.construct.construct;
                                        const rowNode = (
                                            <div
                                                key={i}
                                                className="bg-white border-t border-gray-100 first:border-t-0"
                                            >
                                                <button
                                                    className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-gray-50 transition-colors"
                                                    onClick={() => {
                                                        if (
                                                            state?.status ===
                                                            "done"
                                                        )
                                                            toggleRow(i);
                                                    }}
                                                >
                                                    <span className="shrink-0 text-gray-400">
                                                        {state?.status ===
                                                        "loading" ? (
                                                            <Loader2 className="w-4 h-4 animate-spin" />
                                                        ) : state?.status ===
                                                          "done" ? (
                                                            isExpanded ? (
                                                                <ChevronDown className="w-4 h-4 text-gray-500" />
                                                            ) : (
                                                                <ChevronRight className="w-4 h-4 text-gray-500" />
                                                            )
                                                        ) : state?.status ===
                                                          "error" ? (
                                                            <X className="w-4 h-4 text-red-400" />
                                                        ) : (
                                                            <ChevronRight className="w-4 h-4 text-gray-300" />
                                                        )}
                                                    </span>
                                                    <span className="flex-1 text-sm text-gray-800 truncate">
                                                        {row}
                                                    </span>
                                                    {state?.status ===
                                                        "done" && (
                                                        <span className="shrink-0 flex items-center gap-1.5">
                                                            {sharedWith.length > 0 && (
                                                                <span
                                                                    className="text-xs px-2 py-0.5 rounded-full bg-amber-100 text-amber-800"
                                                                    title={`Also matched to: ${sharedWith.map((j) => csvRows[j]).join("; ")}`}
                                                                >
                                                                    same as another row
                                                                </span>
                                                            )}
                                                            {suggested && (
                                                                <span
                                                                    className={`text-xs font-mono px-2 py-0.5 rounded-full ${ndaConfidence(suggested).color}`}
                                                                    title={`Suggested: ${ndaConfidence(suggested).label}. Not selected yet.`}
                                                                >
                                                                    {suggested.name}
                                                                </span>
                                                            )}
                                                            {selDisplayName && (
                                                                <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-green-100 text-green-700">
                                                                    ✓{" "}
                                                                    {selDisplayName}
                                                                </span>
                                                            )}
                                                            <span
                                                                className={`text-xs font-medium px-2 py-0.5 rounded-full ${resultCount > 0 ? "bg-indigo-100 text-indigo-700" : "bg-gray-100 text-gray-500"}`}
                                                            >
                                                                {resultCount}{" "}
                                                                match
                                                                {resultCount !==
                                                                1
                                                                    ? "es"
                                                                    : ""}
                                                            </span>
                                                            <button
                                                                onClick={(
                                                                    e,
                                                                ) => {
                                                                    e.stopPropagation();
                                                                    void loadMoreRow(
                                                                        i,
                                                                    );
                                                                    setExpandedRows(
                                                                        (
                                                                            prev,
                                                                        ) =>
                                                                            new Set(
                                                                                [
                                                                                    ...prev,
                                                                                    i,
                                                                                ],
                                                                            ),
                                                                    );
                                                                }}
                                                                className="text-xs text-indigo-500 hover:text-indigo-700"
                                                            >
                                                                search more
                                                            </button>
                                                        </span>
                                                    )}
                                                    {state?.status ===
                                                        "error" && (
                                                        <button
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                void reSearchRow(
                                                                    i,
                                                                );
                                                            }}
                                                            className="shrink-0 text-xs text-red-500 hover:text-indigo-600 flex items-center gap-1"
                                                        >
                                                            <Search className="w-3 h-3" />
                                                            Retry
                                                        </button>
                                                    )}
                                                </button>

                                                {isExpanded &&
                                                    state?.status ===
                                                        "done" && (
                                                        <div className="px-4 pb-4 space-y-2 bg-gray-50 border-t border-gray-100">
                                                            {state.searchTerms &&
                                                                state
                                                                    .searchTerms
                                                                    .length >
                                                                    0 && (
                                                                    <div className="text-xs text-gray-400 flex flex-wrap gap-1 items-center pt-3">
                                                                        <span className="font-medium">
                                                                            Terms:
                                                                        </span>
                                                                        {state.searchTerms.map(
                                                                            (
                                                                                t,
                                                                            ) => (
                                                                                <span
                                                                                    key={
                                                                                        t
                                                                                    }
                                                                                    className="px-1.5 py-0.5 bg-white rounded border font-mono"
                                                                                >
                                                                                    {
                                                                                        t
                                                                                    }
                                                                                </span>
                                                                            ),
                                                                        )}
                                                                    </div>
                                                                )}
                                                            {allResults.length === 0 ? (
                                                                <p className="text-sm text-gray-400 italic pt-3">
                                                                    No matching{" "}
                                                                    {sourceMode === "omap" ? "OMOP concepts" : sourceMode === "rdoc" ? "RDoC constructs" : "NDA elements"}{" "}
                                                                    found. Try a shorter clinical term.
                                                                </p>
                                                            ) : sourceMode === "rdoc" ? (
                                                                <div className="space-y-2 pt-2">
                                                                    {(allResults as RdocResult[]).map((r) => (
                                                                        <RdocResultCard
                                                                            key={r.construct.id}
                                                                            result={r}
                                                                            selectable
                                                                            selected={rdocSelections[i]?.construct.id === r.construct.id}
                                                                            onSelect={() => {
                                                                                setRdocSelections((prev) => ({ ...prev, [i]: r }));
                                                                                setExpandedRows((prev) => {
                                                                                    const next = new Set(prev);
                                                                                    next.delete(i);
                                                                                    const nextIdx = rowOrder[rowOrder.indexOf(i) + 1];
                                                                                    if (nextIdx !== undefined && activeBatchState[nextIdx]?.status === "done")
                                                                                        next.add(nextIdx);
                                                                                    return next;
                                                                                });
                                                                            }}
                                                                        />
                                                                    ))}
                                                                </div>
                                                            ) : sourceMode === "omap" ? (
                                                                // OMAP: flat list of OmapResultCards
                                                                <div className="space-y-2 pt-2">
                                                                    {(allResults as OmapResult[]).map((r) => (
                                                                        <OmapResultCard
                                                                            key={r.conceptId}
                                                                            result={r}
                                                                            selectable
                                                                            selected={omapSelections[i]?.conceptId === r.conceptId}
                                                                            onSelect={() => {
                                                                                setOmapSelections((prev) => ({ ...prev, [i]: r }));
                                                                                setExpandedRows((prev) => {
                                                                                    const next = new Set(prev);
                                                                                    next.delete(i);
                                                                                    const nextIdx = rowOrder[rowOrder.indexOf(i) + 1];
                                                                                    if (nextIdx !== undefined && activeBatchState[nextIdx]?.status === "done")
                                                                                        next.add(nextIdx);
                                                                                    return next;
                                                                                });
                                                                            }}
                                                                        />
                                                                    ))}
                                                                </div>
                                                            ) : (
                                                                // NDA: group by primary data structure
                                                                (() => {
                                                                    const ndaResults = allResults as RosettaResult[];
                                                                    const groups: { structure: string; results: RosettaResult[] }[] = [];
                                                                    const groupIndex = new Map<string, number>();
                                                                    for (const r of ndaResults) {
                                                                        const key = r.dataStructures[0] ?? "Other";
                                                                        if (!groupIndex.has(key)) {
                                                                            groupIndex.set(key, groups.length);
                                                                            groups.push({ structure: key, results: [] });
                                                                        }
                                                                        groups[groupIndex.get(key)!].results.push(r);
                                                                    }
                                                                    return (
                                                                        <div className="space-y-3 pt-2">
                                                                            {groups.map(({ structure, results: groupResults }) => (
                                                                                <div key={structure}>
                                                                                    <div className="flex items-center gap-2 mb-1.5">
                                                                                        <span className="text-xs font-mono font-medium px-2 py-0.5 bg-slate-100 text-slate-600 rounded border border-slate-200">
                                                                                            {structure}
                                                                                        </span>
                                                                                        <span className="text-xs text-gray-400">
                                                                                            {groupResults.length} element{groupResults.length !== 1 ? "s" : ""}
                                                                                        </span>
                                                                                    </div>
                                                                                    <div className="space-y-2">
                                                                                        {groupResults.map((r) => (
                                                                                            <ResultCard
                                                                                                key={r.name}
                                                                                                result={r}
                                                                                                databaseFilterEnabled={databaseFilterEnabled}
                                                                                                databaseStructures={databaseStructures}
                                                                                                databaseElementNames={databaseElementNames}
                                                                                                onElementSearch={onElementSearch}
                                                                                                onStructureSearch={onStructureSearch}
                                                                                                selectable
                                                                                                selected={selections[i]?.name === r.name}
                                                                                                onSelect={() => {
                                                                                                    setSelections((prev) => ({ ...prev, [i]: r }));
                                                                                                    setExpandedRows((prev) => {
                                                                                                        const next = new Set(prev);
                                                                                                        next.delete(i);
                                                                                                        const nextIdx = rowOrder[rowOrder.indexOf(i) + 1];
                                                                                                        if (nextIdx !== undefined && activeBatchState[nextIdx]?.status === "done")
                                                                                                            next.add(nextIdx);
                                                                                                        return next;
                                                                                                    });
                                                                                                }}
                                                                                            />
                                                                                        ))}
                                                                                    </div>
                                                                                </div>
                                                                            ))}
                                                                        </div>
                                                                    );
                                                                })()
                                                            )}
                                                        </div>
                                                    )}
                                            </div>
                                        );
                                        nodes.push(rowNode);
                                    });
                                    return nodes;
                                })()}
                            </div>

                            {/* Export toolbar */}
                            {!batchProcessing &&
                                Object.keys(activeBatchState).length > 0 && (
                                    <div className="flex items-center justify-between pt-3 border-t border-gray-200 mt-2">
                                        <p className="text-sm text-gray-500">
                                            {Object.keys(sourceMode === "omap" ? omapSelections : sourceMode === "rdoc" ? rdocSelections : selections).length} of{" "}
                                            {csvRows.length} row{csvRows.length !== 1 ? "s" : ""} mapped
                                        </p>
                                        <div className="flex gap-2">
                                            {acceptable.length > 0 && (
                                                <button
                                                    onClick={() =>
                                                        setSelections((prev) => ({
                                                            ...prev,
                                                            ...Object.fromEntries(acceptable.map((i) => [i, allResultsOf(i)[0]])),
                                                        }))
                                                    }
                                                    className="px-3 py-1.5 text-sm border border-green-300 text-green-700 rounded hover:bg-green-50"
                                                    title="Selects the top match on every row marked Exact or Strong"
                                                >
                                                    Accept {acceptable.length} good match{acceptable.length !== 1 ? "es" : ""}
                                                </button>
                                            )}
                                            <button
                                                disabled={Object.keys(sourceMode === "omap" ? omapSelections : sourceMode === "rdoc" ? rdocSelections : selections).length === 0}
                                                onClick={exportCSV}
                                                className="px-3 py-1.5 text-sm border border-gray-300 rounded hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5"
                                            >
                                                <Download className="w-3.5 h-3.5" />
                                                Export CSV
                                            </button>
                                            <button
                                                disabled={Object.keys(sourceMode === "omap" ? omapSelections : sourceMode === "rdoc" ? rdocSelections : selections).length === 0}
                                                onClick={exportJSON}
                                                className="px-3 py-1.5 text-sm border border-gray-300 rounded hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5"
                                            >
                                                <Download className="w-3.5 h-3.5" />
                                                Export JSON
                                            </button>
                                        </div>
                                    </div>
                                )}
                        </div>
                    )}
                </div>
            )}

            {/* Clear confirmation modal */}
            {showClearModal && (
                <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" onClick={() => setShowClearModal(false)}>
                    <div className="bg-white rounded-xl shadow-xl p-6 max-w-sm w-full mx-4" onClick={(e) => e.stopPropagation()}>
                        <h3 className="text-base font-semibold text-gray-900 mb-2">Clear Rosetta Mapper?</h3>
                        <p className="text-sm text-gray-500 mb-5">All searches, results, and selections will be removed. This cannot be undone.</p>
                        <div className="flex gap-3 justify-end">
                            <button
                                onClick={() => setShowClearModal(false)}
                                className="px-4 py-2 text-sm font-medium text-gray-600 hover:text-gray-800 transition-colors"
                            >
                                Cancel
                            </button>
                            <button
                                onClick={clearAll}
                                className="px-4 py-2 text-sm font-medium bg-red-600 text-white rounded-lg hover:bg-red-700 transition-colors"
                            >
                                Clear
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}

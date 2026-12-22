import "server-only";

/**
 * Searchable copy of every data element in the IMPACT-MH structures, plus cached
 * lookups in NDA's public dictionary. Used to find candidates for Rosetta.
 */

const NDA_API = "https://nda.nih.gov/api";
const NDA_SEARCH_URL = `${NDA_API}/search/nda/dataelement/full?size=50&highlight=false&ddsize=50`;
const REFRESH_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const MAX_CACHED = 5000;
const BUILD_LOOKUPS_MS = 20_000; // requests wait for the first build, so it must not drag on

export interface DictionaryElement {
  name: string;
  description: string;
  notes: string;
  valueRange: string;
  /** Structures known to contain it. IMPACT-MH ones only, if it came from the index. */
  structures: string[];
  aliases: string[];
}

export interface DictionaryStructure {
  shortName: string;
  title: string;
  elements: DictionaryElement[];
}

export interface ElementIndex {
  elements: Map<string, DictionaryElement>;
  /** IMPACT-MH structures whose elements are known, by lower-case short name. */
  structures: Map<string, DictionaryStructure>;
  search: (text: string, count: number) => DictionaryElement[];
}

interface RawElement {
  name?: string;
  description?: string | null;
  notes?: string | null;
  valueRange?: string | null;
  aliases?: unknown;
  dataStructures?: (string | { shortName?: string })[];
}

interface RawStructure {
  shortName?: string;
  title?: string | null;
  dataElements?: RawElement[];
}

function toElement(raw: RawElement, structures: string[]): DictionaryElement {
  return {
    name: raw.name ?? "",
    description: raw.description ?? "",
    notes: raw.notes ?? "",
    valueRange: raw.valueRange ?? "",
    aliases: Array.isArray(raw.aliases) ? raw.aliases.filter((a): a is string => typeof a === "string") : [],
    structures,
  };
}

async function getJson<T>(url: string, timeoutMs: number, init: RequestInit = {}): Promise<T | null> {
  try {
    const res = await fetch(url, { ...init, cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

/** Runs fn over the items, a few at a time. */
export async function mapLimit<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]);
      }
    })
  );
  return results;
}

// --- Text ranking (BM25) ---------------------------------------------------------

const STOPWORDS = new Set(
  ("a an the is are was were be been do does did have has had of in on at to for from by with and or as it its " +
    "this that these those you your i my me we our he she they their his her s t what which who how when where " +
    "will would can could should may please").split(" ")
);

/** Reduces a word so that nightmare/nightmares and smoke/smoking/smoked are the same token. */
function stem(word: string): string {
  if (word.length < 4) return word;
  let w = word;
  if (/[a-z]{2}ies$/.test(w)) w = `${w.slice(0, -3)}y`;
  else if (/(s|x|z|ch|sh)es$/.test(w)) w = w.slice(0, -2);
  else if (/[^s]s$/.test(w)) w = w.slice(0, -1);
  if (w.length >= 5) {
    const root = w.replace(/(ingly|edly|ity|ing|ed|ly)$/, "");
    if (root.length >= 3) w = root.replace(/([^aeiou])\1$/, "$1");
  }
  return w.length >= 4 ? w.replace(/e$/, "") : w;
}

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/([a-z])(?=\d)|(\d)(?=[a-z])/g, "$1$2 ")
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !STOPWORDS.has(w))
    .map(stem);
}

/** Ranks documents against a query. Documents are the elements' names, descriptions and value notes. */
export function buildSearch(elements: DictionaryElement[]): (text: string, count: number) => DictionaryElement[] {
  const postings = new Map<string, Array<[number, number]>>();
  const lengths = elements.map((el, i) => {
    const counts = new Map<string, number>();
    const add = (text: string, weight: number) => {
      for (const token of tokenize(text)) counts.set(token, (counts.get(token) ?? 0) + weight);
    };
    add(el.name, 1);
    add(el.description.slice(0, 600), 1);
    add(el.notes.slice(0, 200), 0.3);
    add(el.aliases.slice(0, 20).join(" "), 0.2);
    // Notes and aliases do not count as length: standard elements have the most of them
    const length = tokenize(`${el.name} ${el.description.slice(0, 600)}`).length;
    for (const [token, count] of counts) {
      const list = postings.get(token);
      if (list) list.push([i, count]);
      else postings.set(token, [[i, count]]);
    }
    return length;
  });
  const average = lengths.reduce((a, b) => a + b, 0) / (elements.length || 1) || 1;

  return (text, count) => {
    const scores = new Map<number, number>();
    for (const token of new Set(tokenize(text))) {
      const list = postings.get(token);
      if (!list) continue;
      const idf = Math.log(1 + (elements.length - list.length + 0.5) / (list.length + 0.5));
      for (const [i, tf] of list) {
        const gain = (idf * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * lengths[i]) / average));
        scores.set(i, (scores.get(i) ?? 0) + gain);
      }
    }
    return [...scores]
      .map(([i, score]) => [i, score * (1 + 0.05 * Math.log(1 + elements[i].structures.length))] as const)
      .sort((a, b) => b[1] - a[1])
      .slice(0, count)
      .map(([i]) => elements[i]);
  };
}

// --- IMPACT-MH index ---------------------------------------------------------------

/** A structure's elements from NDA: empty if NDA does not have it, null if NDA could not be asked. */
async function lookUpElements(shortName: string, deadline: AbortSignal): Promise<RawElement[] | null> {
  if (deadline.aborted) return null;
  try {
    const res = await fetch(`${NDA_API}/datadictionary/datastructure/${encodeURIComponent(shortName)}`, {
      cache: "no-store",
      signal: AbortSignal.any([deadline, AbortSignal.timeout(10_000)]),
    });
    if (res.ok) return ((await res.json()) as RawStructure | null)?.dataElements ?? [];
    return res.status >= 500 || res.status === 429 || res.status === 408 ? null : [];
  } catch {
    return null;
  }
}

/** previous fills in for structures that cannot be fetched this time. */
async function buildIndex(previous: ElementIndex | null): Promise<{ index: ElementIndex; missed: number } | null> {
  const baseUrl = process.env.NEXT_PUBLIC_APP_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;
  const data = await getJson<{ dataStructures?: Record<string, RawStructure> }>(
    `${baseUrl}/api/v1/data-structures`,
    30_000,
    { headers: { "Content-Type": "application/json" } }
  );
  const listed = Object.values(data?.dataStructures ?? {}).filter((s) => s.shortName);
  if (listed.length === 0) return null;

  // About half the structures arrive without their elements; NDA has those
  const deadline = AbortSignal.timeout(BUILD_LOOKUPS_MS);
  let missed = 0;
  const elementLists = await mapLimit(listed, 6, async (s): Promise<RawElement[]> => {
    if (s.dataElements?.length) return s.dataElements;
    const found = await lookUpElements(s.shortName!, deadline);
    if (found) return found;
    missed++;
    return previous?.structures.get(s.shortName!.toLowerCase())?.elements ?? [];
  });

  const elements = new Map<string, DictionaryElement>();
  const structures = new Map<string, DictionaryStructure>();
  listed.forEach((s, i) => {
    const structure: DictionaryStructure = { shortName: s.shortName!, title: s.title ?? s.shortName!, elements: [] };
    for (const raw of elementLists[i]) {
      if (!raw.name) continue;
      const key = raw.name.toLowerCase();
      let element = elements.get(key);
      if (!element) elements.set(key, (element = toElement(raw, [])));
      element.structures.push(structure.shortName);
      structure.elements.push(element);
    }
    if (structure.elements.length > 0) structures.set(structure.shortName.toLowerCase(), structure);
  });
  if (elements.size === 0) return null;
  return { index: { elements, structures, search: buildSearch([...elements.values()]) }, missed };
}

let current: ElementIndex | null = null;
let nextLoad = 0;
let loading: Promise<void> | null = null;

/** The index, or null if IMPACT-MH is unreachable. An old copy is served while it refreshes. */
export async function getElementIndex(): Promise<ElementIndex | null> {
  if (Date.now() >= nextLoad && !loading) {
    loading = buildIndex(current)
      .catch((err: unknown) => {
        console.warn("[elementIndex] build failed:", err instanceof Error ? err.message : String(err));
        return null;
      })
      .then((built) => {
        if (built) current = built.index;
        if (built?.missed) console.warn(`[elementIndex] ${built.missed} structures could not be fetched from NDA; retrying soon`);
        nextLoad = Date.now() + (built && built.missed === 0 ? REFRESH_MS : RETRY_MS);
        loading = null;
      });
  }
  if (!current && loading) await loading;
  return current;
}

// --- NDA dictionary lookups -----------------------------------------------------------

/** Remembers answers for a day. Failed lookups are not remembered. */
function cached<T>(load: (key: string) => Promise<T | null>): (key: string) => Promise<T | null> {
  const store = new Map<string, { at: number; value: T }>();
  return async (key) => {
    const hit = store.get(key);
    if (hit && Date.now() - hit.at < REFRESH_MS) return hit.value;
    const value = await load(key);
    if (value !== null) {
      if (store.size >= MAX_CACHED) store.delete(store.keys().next().value as string);
      store.set(key, { at: Date.now(), value });
    }
    return value;
  };
}

function structureNames(raw: RawElement): string[] {
  return (raw.dataStructures ?? []).map((d) => (typeof d === "string" ? d : (d.shortName ?? ""))).filter(Boolean);
}

export const fetchNdaElement = cached<DictionaryElement>(async (name) => {
  const raw = await getJson<RawElement>(`${NDA_API}/datadictionary/dataelement/${encodeURIComponent(name)}`, 8000);
  return raw?.name ? toElement(raw, structureNames(raw)) : null;
});

export const fetchNdaStructure = cached<DictionaryStructure>(async (shortName) => {
  const raw = await getJson<RawStructure>(
    `${NDA_API}/datadictionary/datastructure/${encodeURIComponent(shortName)}`,
    10_000
  );
  if (!raw?.shortName || !raw.dataElements?.length) return null;
  const name = raw.shortName;
  return {
    shortName: name,
    title: raw.title ?? name,
    elements: raw.dataElements.filter((el) => el.name).map((el) => toElement(el, [name])),
  };
});

/** NDA's own text search. Its structure lists are incomplete, so fetchNdaElement fills them in. */
export const searchNda = cached<DictionaryElement[]>(async (query) => {
  const data = await getJson<{ datadict?: { results?: RawElement[] } }>(NDA_SEARCH_URL, 12_000, {
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    body: query,
  });
  return data ? (data.datadict?.results ?? []).filter((r) => r.name).map((r) => toElement(r, structureNames(r))) : null;
});

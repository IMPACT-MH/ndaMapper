import { useCallback, useEffect, useState } from "react";
import { AUTH_REQUIRED_EVENT, describeError, researchFetch } from "@/lib/researchClient";
import type { ResearchSessionStatus } from "@/types";

const SESSION_URL = "/api/v1/research/session";

export interface ResearchSessionState {
  status: ResearchSessionStatus | null;
  loadFailed: boolean;
  /** True until the access code has been accepted. */
  locked: boolean;
  isRouteEnabled: (route: string) => boolean;
  /** Returns an error message, or null when the code was accepted. */
  unlock: (code: string) => Promise<string | null>;
  lock: () => Promise<void>;
  reload: () => void;
}

/** Access state shared by the AI tabs and the editing dialog. Nothing is requested until one is opened. */
export function useResearchSession(active: boolean): ResearchSessionState {
  const [status, setStatus] = useState<ResearchSessionStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      const res = await fetch(SESSION_URL);
      if (!res.ok) throw new Error(String(res.status));
      setStatus((await res.json()) as ResearchSessionStatus);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  const needsLoad = active && status === null;
  useEffect(() => {
    if (needsLoad) void load();
  }, [needsLoad, load]);

  useEffect(() => {
    const onExpired = () => setStatus((prev) => prev && { ...prev, authenticated: false });
    window.addEventListener(AUTH_REQUIRED_EVENT, onExpired);
    return () => window.removeEventListener(AUTH_REQUIRED_EVENT, onExpired);
  }, []);

  const unlock = useCallback(async (code: string) => {
    try {
      const res = await researchFetch("session", { code });
      setStatus((await res.json()) as ResearchSessionStatus);
      return null;
    } catch (err) {
      return describeError(err);
    }
  }, []);

  const lock = useCallback(async () => {
    const res = await fetch(SESSION_URL, { method: "DELETE" }).catch(() => null);
    if (res?.ok) setStatus((await res.json()) as ResearchSessionStatus);
  }, []);

  return {
    status,
    loadFailed,
    locked: !status?.authenticated,
    isRouteEnabled: (route) => status?.enabledRoutes.includes(route) ?? true,
    unlock,
    lock,
    reload: () => void load(),
  };
}

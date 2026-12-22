"use client";

import { useId, useState, type FormEvent } from "react";
import { Loader2, Lock } from "lucide-react";
import type { ResearchSessionState } from "@/hooks/useResearchSession";

/** Asks for the shared access code. Shows only a small lock link once it is accepted. */
export default function AccessCodePanel({
    session,
    purpose = "ai",
}: {
    session: ResearchSessionState;
    purpose?: "ai" | "edit";
}) {
    const { status, loadFailed, unlock, lock, reload } = session;
    const [code, setCode] = useState("");
    const [error, setError] = useState<string | null>(null);
    const [submitting, setSubmitting] = useState(false);
    const inputId = useId();

    const handleSubmit = async (e: FormEvent) => {
        e.preventDefault();
        if (!code.trim() || submitting) return;
        setSubmitting(true);
        const message = await unlock(code.trim());
        setSubmitting(false);
        setError(message);
        if (!message) setCode("");
    };

    if (loadFailed) {
        return (
            <div className="border border-amber-200 bg-amber-50 rounded-lg px-4 py-3 text-sm text-amber-800">
                Could not check your access.{" "}
                <button onClick={reload} className="underline font-medium">
                    Try again
                </button>
            </div>
        );
    }
    if (!status) return null;
    if (!status.configured) {
        return (
            <div className="border border-amber-200 bg-amber-50 rounded-lg px-4 py-3 text-sm text-amber-800">
                Access codes are not set up on this server.
            </div>
        );
    }
    if (status.authenticated) {
        return (
            <button
                onClick={() => void lock()}
                className="flex items-center gap-1 text-xs text-gray-400 hover:text-gray-600"
            >
                <Lock className="w-3 h-3" />
                Lock AI features and editing on this device
            </button>
        );
    }

    return (
        <form
            onSubmit={(e) => void handleSubmit(e)}
            className="border border-gray-200 bg-gray-50 rounded-lg px-4 py-4 max-w-xl"
        >
            <label htmlFor={inputId} className="flex items-center gap-2 text-sm font-medium text-gray-800">
                <Lock className="w-4 h-4 text-gray-500" />
                {purpose === "edit"
                    ? "Enter the access code to make changes"
                    : "Enter the access code to use AI features"}
            </label>
            <div className="flex gap-2 mt-2">
                <input
                    id={inputId}
                    type="password"
                    autoComplete="off"
                    autoFocus={purpose === "edit"}
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    className="flex-1 min-w-0 border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-indigo-400"
                />
                <button
                    type="submit"
                    disabled={submitting || !code.trim()}
                    className="px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 disabled:opacity-50 flex items-center gap-2"
                >
                    {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
                    Unlock
                </button>
            </div>
            {error && (
                <p role="alert" className="text-sm text-red-600 mt-2">
                    {error}
                </p>
            )}
            <p className="text-xs text-gray-500 mt-2">
                {purpose === "edit"
                    ? "The same code unlocks the AI features."
                    : "Saved results stay available without a code."}{" "}
                Contact the IMPACT-MH team if you need one.
            </p>
        </form>
    );
}

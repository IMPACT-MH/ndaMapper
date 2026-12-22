"use client";

import { useCallback, useEffect, useRef } from "react";
import { X } from "lucide-react";
import AccessCodePanel from "./AccessCodePanel";
import { registerAccessPrompt } from "@/lib/editClient";
import type { ResearchSessionState } from "@/hooks/useResearchSession";

interface EditAccessDialogProps {
    session: ResearchSessionState;
    open: boolean;
    onOpenChange: (open: boolean) => void;
}

/** Asks for the access code when someone starts an edit without a session. */
export default function EditAccessDialog({ session, open, onOpenChange }: EditAccessDialogProps) {
    const resolveRef = useRef<((allowed: boolean) => void) | null>(null);

    const finish = useCallback(
        (allowed: boolean) => {
            resolveRef.current?.(allowed);
            resolveRef.current = null;
            onOpenChange(false);
        },
        [onOpenChange],
    );

    useEffect(
        () =>
            registerAccessPrompt(
                () =>
                    new Promise<boolean>((resolve) => {
                        resolveRef.current = resolve;
                        onOpenChange(true);
                    }),
            ),
        [onOpenChange],
    );

    const authenticated = session.status?.authenticated ?? false;
    useEffect(() => {
        if (open && authenticated) finish(true);
    }, [open, authenticated, finish]);

    useEffect(() => {
        if (!open) return;
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape") finish(false);
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [open, finish]);

    if (!open) return null;
    return (
        // Above the "Manage" and confirmation windows, which use z-50
        <div
            className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-[60] p-4"
            onMouseDown={(e) => {
                if (e.target === e.currentTarget) finish(false);
            }}
        >
            <div
                role="dialog"
                aria-modal="true"
                aria-label="Unlock editing"
                className="bg-white rounded-lg shadow-xl w-full max-w-lg p-6"
            >
                <div className="flex justify-between items-start mb-4">
                    <div>
                        <h2 className="text-xl font-semibold">Unlock editing</h2>
                        <p className="text-sm text-gray-500 mt-1">
                            Categories, data types and titles are shared, so changes affect everyone.
                        </p>
                    </div>
                    <button
                        onClick={() => finish(false)}
                        aria-label="Close"
                        className="text-gray-400 hover:text-gray-600"
                    >
                        <X className="w-5 h-5" />
                    </button>
                </div>
                <AccessCodePanel session={session} purpose="edit" />
            </div>
        </div>
    );
}

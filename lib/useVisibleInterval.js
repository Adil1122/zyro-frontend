"use client";

import { useEffect, useRef } from "react";

/**
 * Like setInterval, but only while the browser tab is visible.
 * - Hidden tab (another tab, minimized window, locked screen): no polling → no database reads.
 * - When the tab becomes visible again: runs `callback` immediately, then resumes the interval.
 * The latest `callback` is always used, so callers don't need to memoize it.
 */
export function useVisibleInterval(callback, delayMs, { enabled = true } = {}) {
    const cbRef = useRef(callback);
    cbRef.current = callback;

    useEffect(() => {
        if (!enabled || !delayMs || typeof document === "undefined") return undefined;
        let timer = null;

        const tick = () => { cbRef.current?.(); };
        const start = () => {
            if (timer === null) timer = setInterval(tick, delayMs);
        };
        const stop = () => {
            if (timer !== null) { clearInterval(timer); timer = null; }
        };
        const onVisibility = () => {
            if (document.visibilityState === "visible") {
                tick(); // catch up right away after being hidden
                start();
            } else {
                stop();
            }
        };

        if (document.visibilityState === "visible") start();
        document.addEventListener("visibilitychange", onVisibility);
        return () => {
            stop();
            document.removeEventListener("visibilitychange", onVisibility);
        };
    }, [delayMs, enabled]);
}

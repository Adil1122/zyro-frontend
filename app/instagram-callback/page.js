"use client";

import React, { useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { broadcastInstagramResult } from "@/lib/instagramOAuthChannel";

/**
 * Redirect target for the Instagram connection (Unified Login via Meta's dialog).
 * The server validates the state, exchanges the code, checks permissions, finds the Instagram
 * accounts the merchant shared, subscribes webhooks and verifies them — only verified accounts
 * are reported as connected.
 */
export default function InstagramCallbackPage() {
    const router = useRouter();
    const searchParams = useSearchParams();
    const [status, setStatus] = useState("processing");
    const [message, setMessage] = useState("");
    const doneRef = useRef(false);

    useEffect(() => {
        if (doneRef.current) return; // codes and states are single-use
        doneRef.current = true;

        const state = searchParams.get("state") || "";
        const fail = (msg, cancelled = false) => {
            setStatus("error");
            setMessage(msg);
            broadcastInstagramResult({ success: false, cancelled, error: msg, state });
        };

        (async () => {
            const error = searchParams.get("error");
            if (error) {
                const reason = searchParams.get("error_description") || searchParams.get("error_reason") || error;
                fail(error === "access_denied" ? "Login was cancelled. Nothing was connected." : `Meta returned an error: ${reason}`, error === "access_denied");
                return;
            }
            const code = (searchParams.get("code") || "").replace(/#_?$/, "");
            if (!code) {
                fail("Meta did not return an authorization code. Nothing was connected.");
                return;
            }
            try {
                const res = await fetch("/api/instagram/oauth/exchange", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ code, state }),
                });
                const data = await res.json().catch(() => ({}));
                const results = data.results || [];
                const ok = results.filter((r) => r.ok);
                const bad = results.filter((r) => !r.ok);
                if (!res.ok || !data.success) {
                    throw new Error(data.error || bad.map((r) => r.error).join(" ") || "Instagram connection could not be completed.");
                }

                setStatus("success");
                const names = ok.map((r) => (r.username ? `@${r.username}` : r.accountId)).join(", ");
                setMessage(`${names} connected.${bad.length ? ` Not connected: ${bad.map((r) => r.error).join(" ")}` : ""}`);
                broadcastInstagramResult({ success: true, state, connected: ok.map((r) => r.username || r.accountId), errors: bad.map((r) => r.error) });
                setTimeout(() => {
                    window.close();
                    setTimeout(() => router.push("/settings/instagram?connected=1"), 400);
                }, 1200);
            } catch (err) {
                fail(err.message);
            }
        })();
    }, [searchParams, router]);

    const color = status === "error" ? "#EF4444" : status === "success" ? "#4ADE80" : "#60A5FA";
    return (
        <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#0A1C16", color: "#fff", fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif", padding: 24 }}>
            <div style={{ maxWidth: 460, width: "100%", background: "#0D241C", border: "1px solid rgba(92,168,124,0.25)", borderRadius: 14, padding: "32px 28px", textAlign: "center" }}>
                <h2 style={{ fontSize: 20, fontWeight: 800, margin: "0 0 10px", color }}>
                    {status === "processing" && "Connecting Instagram…"}
                    {status === "success" && "Instagram connected"}
                    {status === "error" && "Instagram not connected"}
                </h2>
                <p style={{ fontSize: 13, color: "#CBD5E1", margin: "0 0 18px", lineHeight: 1.5 }}>
                    {status === "processing" && "Checking permissions and subscribing to message events…"}
                    {status === "success" && `${message} This window will close.`}
                    {status === "error" && message}
                </p>
                {status === "error" && (
                    <button onClick={() => { window.close(); router.push("/settings/instagram"); }}
                        style={{ background: "#5CA87C", color: "#fff", border: "none", borderRadius: 8, padding: "10px 22px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>
                        Return to Settings
                    </button>
                )}
            </div>
        </div>
    );
}

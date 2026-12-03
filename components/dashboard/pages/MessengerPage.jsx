"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { T } from "../constants";
import Icon from "../Icon";
import { GradientButton } from "../Primitives";
import MessengerInbox from "../messenger/MessengerInbox";

/**
 * Sidebar → Messenger
 * Facebook Messenger inbox on its own page (WhatsApp keeps its own Command Center).
 */
export default function MessengerPage() {
    const [connections, setConnections] = useState(null); // null = loading, [] = none
    const [syncing, setSyncing] = useState(false);
    const [syncNotice, setSyncNotice] = useState(null); // { tone, text }
    const [refreshSignal, setRefreshSignal] = useState(0);

    const syncNow = async () => {
        setSyncing(true);
        setSyncNotice(null);
        try {
            const res = await fetch("/api/messenger/sync", { method: "POST", credentials: "same-origin" });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || "Sync failed");
            const ok = data.results.filter((r) => r.ok);
            const bad = data.results.filter((r) => !r.ok);
            const newMessages = ok.reduce((n, r) => n + r.newMessages, 0);
            const convs = ok.reduce((n, r) => n + r.conversations, 0);
            setSyncNotice({
                tone: bad.length ? "error" : "ok",
                text: [
                    ok.length ? `Synced ${convs} conversation${convs === 1 ? "" : "s"} · ${newMessages} new message${newMessages === 1 ? "" : "s"}.` : "",
                    ...bad.map((r) => `${r.pageName || r.pageId}: ${r.error}`),
                ].filter(Boolean).join(" "),
            });
            setRefreshSignal((n) => n + 1);
        } catch (err) {
            setSyncNotice({ tone: "error", text: err.message });
        } finally {
            setSyncing(false);
        }
    };

    useEffect(() => {
        fetch("/api/messenger/connections", { cache: "no-store", credentials: "same-origin" })
            .then((r) => (r.ok ? r.json() : { connections: [] }))
            .then((d) => setConnections(d.connections || []))
            .catch(() => setConnections([]));
    }, []);

    const live = (connections || []).filter((c) => c.status === "connected");
    const connected = live.length > 0;
    const badgeText = connections === null
        ? "Checking…"
        : connected
            ? `${live.map((c) => c.pageName || c.pageId).join(", ")} connected`
            : connections.length ? "Page needs reconnecting" : "No Page connected";
    const color = connections === null ? T.textMuted : connected ? T.green : T.yellow;

    return (
        <div style={{ display: "flex", flexDirection: "column", minHeight: "100%", background: T.bg }}>
            <div style={{ padding: "18px 28px", borderBottom: `1px solid ${T.border}`, background: T.bgCard }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 14 }}>
                    <div>
                        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                            <h1 style={{ fontSize: 22, fontWeight: 800, color: T.text, margin: 0, letterSpacing: "-0.5px", display: "flex", alignItems: "center", gap: 8 }}>
                                <Icon name="messenger" size={20} color="#0A7CFF" />
                                Messenger Inbox
                            </h1>
                            <span style={{
                                fontSize: 10, padding: "3px 8px", borderRadius: 12, fontWeight: 700,
                                background: `${color}1F`, color, border: `1px solid ${color}44`,
                                display: "inline-flex", alignItems: "center", gap: 4,
                            }}>
                                <span style={{ width: 6, height: 6, borderRadius: "50%", background: color }} />
                                {badgeText}
                            </span>
                        </div>
                        <p style={{ fontSize: 13, color: T.textMuted, margin: "5px 0 0" }}>
                            Reply to your customers&apos; Facebook Messenger conversations. Replies are allowed within 24 hours of the customer&apos;s last message.
                        </p>
                    </div>
                    <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                        <GradientButton variant="primary" size="sm" icon="refresh-cw" onClick={syncNow} disabled={syncing || !connected}>
                            {syncing ? "Syncing…" : "Sync from Facebook"}
                        </GradientButton>
                        <Link href="/settings/messenger" style={{ textDecoration: "none" }}>
                            <GradientButton variant="secondary" size="sm" icon="settings">Messenger Settings</GradientButton>
                        </Link>
                    </div>
                </div>
                {syncNotice && (
                    <div style={{
                        marginTop: 12, fontSize: 12, padding: "8px 12px", borderRadius: 8,
                        color: syncNotice.tone === "ok" ? T.green : T.red,
                        background: syncNotice.tone === "ok" ? T.greenBg : T.redBg,
                        border: `1px solid ${syncNotice.tone === "ok" ? T.green : T.red}44`,
                    }}>
                        {syncNotice.text}
                    </div>
                )}
            </div>

            <div style={{ flex: "1 1 auto", display: "flex", flexDirection: "column" }}>
                <MessengerInbox mode="messenger" refreshSignal={refreshSignal} />
            </div>
        </div>
    );
}

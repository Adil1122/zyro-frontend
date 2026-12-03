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
                    <Link href="/settings/messenger" style={{ textDecoration: "none" }}>
                        <GradientButton variant="secondary" size="sm" icon="settings">Messenger Settings</GradientButton>
                    </Link>
                </div>
            </div>

            <div style={{ flex: "1 1 auto", display: "flex", flexDirection: "column" }}>
                <MessengerInbox mode="messenger" />
            </div>
        </div>
    );
}

"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { T } from "../constants";
import Icon from "../Icon";
import { GradientButton, Card } from "../Primitives";
import { onInstagramResult } from "@/lib/instagramOAuthChannel";

/**
 * Settings → Instagram
 * Connect / reconnect / verify / disconnect Instagram professional accounts (Unified Login).
 * All calls are authenticated by the httpOnly session cookie; no token ever reaches this component.
 */

const STATUS = {
    connected: { label: "Connected", color: T.green, bg: T.greenBg },
    pending: { label: "Pending", color: T.yellow, bg: T.yellowBg },
    error: { label: "Needs attention", color: T.red, bg: T.redBg },
    token_invalid: { label: "Authorization expired", color: T.red, bg: T.redBg },
    permission_revoked: { label: "Permission removed", color: T.red, bg: T.redBg },
    disconnected: { label: "Disconnected", color: T.textFaint, bg: "rgba(255,255,255,0.04)" },
};

const fmtDate = (d) => (d ? new Date(d).toLocaleString() : "—");

async function api(path, options = {}) {
    const res = await fetch(path, { cache: "no-store", credentials: "same-origin", ...options });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const err = new Error(data.error || `Request failed (${res.status})`);
        err.code = data.code;
        err.status = res.status;
        throw err;
    }
    return data;
}

function Badge({ status }) {
    const s = STATUS[status] || STATUS.pending;
    return (
        <span style={{ fontSize: 11, padding: "3px 9px", borderRadius: 20, fontWeight: 700, background: s.bg, color: s.color, border: `1px solid ${s.color}44`, whiteSpace: "nowrap" }}>
            {s.label}
        </span>
    );
}

function Row({ label, children }) {
    return (
        <div style={{ display: "flex", gap: 12, fontSize: 12, padding: "5px 0", borderBottom: `1px solid ${T.border}` }}>
            <span style={{ width: 150, flexShrink: 0, color: T.textFaint }}>{label}</span>
            <span style={{ color: T.textSub, wordBreak: "break-word" }}>{children}</span>
        </div>
    );
}

function Notice({ tone = "info", children }) {
    const c = tone === "error" ? T.red : tone === "warn" ? T.yellow : tone === "ok" ? T.green : T.blue;
    return (
        <div style={{ fontSize: 12.5, lineHeight: 1.5, color: c, background: `${c}14`, border: `1px solid ${c}44`, borderRadius: 8, padding: "10px 12px", marginBottom: 14 }}>
            {children}
        </div>
    );
}

function expiryText(iso) {
    if (!iso) return "Does not expire (system-user token)";
    const days = Math.round((new Date(iso).getTime() - Date.now()) / 86400000);
    if (days < 0) return `Expired ${fmtDate(iso)}`;
    return `${fmtDate(iso)} (${days} day${days === 1 ? "" : "s"})`;
}

export default function InstagramSettings() {
    const router = useRouter();
    const searchParams = useSearchParams();
    const [loading, setLoading] = useState(true);
    const [session, setSession] = useState(null);
    const [configured, setConfigured] = useState(true);
    const [connections, setConnections] = useState([]);
    const [notice, setNotice] = useState(null);
    const [busy, setBusy] = useState(null); // 'connect' | connectionId
    const popupRef = useRef(null);

    const loadConnections = useCallback(async () => {
        try {
            const data = await api("/api/instagram/connections");
            setConnections(data.connections || []);
            setConfigured(data.configured !== false);
        } catch (err) {
            if (err.code !== "session_required") setNotice({ tone: "error", text: err.message });
        }
    }, []);

    useEffect(() => {
        (async () => {
            try {
                const s = await api("/api/auth/session");
                setSession(s);
                if (s.authenticated) await loadConnections();
            } catch {
                setSession({ authenticated: false });
            } finally {
                setLoading(false);
            }
        })();
    }, [loadConnections]);

    // Full-page flow return (popup was blocked)
    useEffect(() => {
        if (searchParams?.get("connected") && session?.authenticated) {
            setNotice({ tone: "ok", text: "Instagram account connected and webhook subscription verified." });
            loadConnections();
            router.replace("/settings/instagram");
        }
    }, [searchParams, session, loadConnections, router]);

    // Results from the Instagram popup
    useEffect(() => onInstagramResult((msg) => {
        setBusy(null);
        if (msg.success) {
            const names = (msg.connected || []).map((u) => (/^\d+$/.test(u) ? u : `@${u}`)).join(", ");
            const errs = (msg.errors || []).join(" ");
            setNotice({ tone: errs ? "warn" : "ok", text: `${names || "Instagram account"} connected — webhook subscription verified.${errs ? ` ${errs}` : ""}` });
            loadConnections();
        } else if (msg.cancelled) {
            setNotice({ tone: "warn", text: "Login was cancelled. Nothing was connected." });
        } else if (msg.error) {
            setNotice({ tone: "error", text: msg.error });
            loadConnections();
        }
    }), [loadConnections]);

    const startConnect = async (forceReauth = false) => {
        setNotice(null);
        setBusy("connect");
        const w = 560, h = 760;
        const left = window.screenX + Math.max(0, (window.outerWidth - w) / 2);
        const top = window.screenY + Math.max(0, (window.outerHeight - h) / 2);
        const popup = window.open("", "zyro_instagram_login", `width=${w},height=${h},left=${left},top=${top}`);
        popupRef.current = popup;
        try {
            const { url } = await api("/api/instagram/oauth/start", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ forceReauth }),
            });
            if (popup && !popup.closed) {
                popup.location.href = url;
                const timer = setInterval(() => {
                    if (popup.closed) { clearInterval(timer); setBusy((b) => (b === "connect" ? null : b)); }
                }, 800);
            } else {
                window.location.href = url;
            }
        } catch (err) {
            if (popup && !popup.closed) popup.close();
            setBusy(null);
            setNotice({ tone: "error", text: err.message });
        }
    };

    const verify = async (c) => {
        setBusy(c.id);
        setNotice(null);
        try {
            const data = await api(`/api/instagram/connections/${c.id}/verify`, { method: "POST" });
            setNotice(data.success
                ? { tone: "ok", text: `@${c.username}: token, account and webhook subscription verified.` }
                : { tone: "error", text: `@${c.username}: ${data.connection?.lastError || "verification failed"}` });
            await loadConnections();
        } catch (err) {
            setNotice({ tone: "error", text: err.message });
        } finally {
            setBusy(null);
        }
    };

    const disconnect = async (c) => {
        if (!window.confirm(`Disconnect @${c.username || c.accountId}? Zyro will stop receiving its Instagram messages. Past conversations are kept.`)) return;
        setBusy(c.id);
        setNotice(null);
        try {
            await api(`/api/instagram/connections/${c.id}`, { method: "DELETE" });
            setNotice({ tone: "ok", text: `@${c.username || c.accountId} disconnected.` });
            await loadConnections();
        } catch (err) {
            setNotice({ tone: "error", text: err.message });
        } finally {
            setBusy(null);
        }
    };

    const live = connections.filter((c) => c.status === "connected");
    const needsReconnect = connections.some((c) => ["token_invalid", "permission_revoked", "error"].includes(c.status));

    return (
        <div style={{ maxWidth: 760 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 20, gap: 12 }}>
                <div>
                    <h2 style={{ fontSize: 20, fontWeight: 800, color: T.text, margin: "0 0 6px", letterSpacing: "-0.4px" }}>Instagram</h2>
                    <p style={{ fontSize: 13, color: T.textMuted, margin: 0 }}>
                        Connect your Instagram Business or Creator account and manage Instagram Direct Messages from Zyro.
                    </p>
                </div>
                <Badge status={live.length ? "connected" : connections.length ? (needsReconnect ? "error" : "disconnected") : "pending"} />
            </div>

            {notice && <Notice tone={notice.tone}>{notice.text}</Notice>}

            {loading ? (
                <Card><div style={{ fontSize: 13, color: T.textMuted }}>Loading…</div></Card>
            ) : session && !session.authenticated ? (
                <Card>
                    <Notice tone="warn">
                        {session.configured === false
                            ? "Instagram is not available yet: the server session is not configured."
                            : "For security, Instagram needs a fresh sign-in. Please sign out and sign in again, then come back here."}
                    </Notice>
                </Card>
            ) : (
                <>
                    {!configured && (
                        <Notice tone="warn">Instagram is not configured on the server yet (META_INSTAGRAM_CONFIG_ID).</Notice>
                    )}

                    {connections.map((c) => (
                        <Card key={c.id} style={{ marginBottom: 14 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 12 }}>
                                {c.picture
                                    ? <img src={c.picture} alt="" width={44} height={44} style={{ borderRadius: "50%" }} />
                                    : <div style={{ width: 44, height: 44, borderRadius: "50%", background: T.bgHigh, display: "flex", alignItems: "center", justifyContent: "center" }}><Icon name="instagram" size={20} color={T.j200} /></div>}
                                <div style={{ flex: 1, minWidth: 0 }}>
                                    <div style={{ fontSize: 15, fontWeight: 800, color: T.text }}>{c.username ? `@${c.username}` : "Instagram account"}</div>
                                    <div style={{ fontSize: 11, color: T.textFaint }}>
                                        {[c.displayName, `ID ${c.accountId}`].filter(Boolean).join(" · ")}
                                    </div>
                                </div>
                                <Badge status={c.status} />
                            </div>
                            {c.lastError && c.status !== "connected" && c.status !== "disconnected" && <Notice tone="error">{c.lastError}</Notice>}
                            <Row label="Connected">{fmtDate(c.connectedAt)}</Row>
                            <Row label="Last verified">{fmtDate(c.lastVerifiedAt)}</Row>
                            <Row label="Access expires">{c.status === "disconnected" ? "—" : expiryText(c.tokenExpiresAt)}</Row>
                            <Row label="Permissions">{c.permissions.length ? c.permissions.join(", ") : "Not reported by Meta (access confirmed via account + webhook checks)"}</Row>
                            <Row label="Webhook">{c.webhookSubscribed ? `Subscribed (${c.webhookFields.join(", ")})` : "Not subscribed"}</Row>
                            {c.status === "disconnected" && <Row label="Disconnected">{fmtDate(c.disconnectedAt)}</Row>}
                            <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
                                {c.status !== "disconnected" && (
                                    <GradientButton size="sm" variant="secondary" icon="refresh-cw" onClick={() => verify(c)} disabled={busy === c.id}>
                                        {busy === c.id ? "Checking…" : "Verify"}
                                    </GradientButton>
                                )}
                                {c.status !== "connected" && (
                                    <GradientButton size="sm" onClick={() => startConnect(false)} disabled={busy === "connect"}>Reconnect</GradientButton>
                                )}
                                {c.status !== "disconnected" && (
                                    <GradientButton size="sm" variant="ghost" onClick={() => disconnect(c)} disabled={busy === c.id}>Disconnect</GradientButton>
                                )}
                            </div>
                        </Card>
                    ))}

                    <Card>
                        <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
                            <div style={{ flex: 1, minWidth: 220 }}>
                                <div style={{ fontSize: 14, fontWeight: 700, color: T.text, marginBottom: 4 }}>
                                    {connections.length ? "Connect another Instagram account" : "Connect your Instagram account"}
                                </div>
                                <div style={{ fontSize: 12, color: T.textMuted, lineHeight: 1.5 }}>
                                    A Meta window opens: log in with Instagram or Facebook, select your Instagram professional account(s) and allow messaging.
                                    No Facebook Page is needed. An account shows as Connected only after Meta confirms its webhook subscription.
                                </div>
                            </div>
                            <GradientButton onClick={() => startConnect(connections.length > 0)} disabled={busy === "connect" || !configured} icon="instagram">
                                {busy === "connect" ? "Waiting for Meta…" : connections.length ? "Add or change accounts" : "Connect Instagram"}
                            </GradientButton>
                        </div>
                        {connections.length > 0 && (
                            <div style={{ fontSize: 11.5, color: T.textFaint, marginTop: 10 }}>
                                Accounts you select in the Meta window are added; ones already connected are re-verified.
                            </div>
                        )}
                    </Card>
                </>
            )}
        </div>
    );
}

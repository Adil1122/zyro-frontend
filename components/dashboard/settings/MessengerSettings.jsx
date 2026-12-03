"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { T } from "../constants";
import Icon from "../Icon";
import { GradientButton, Card } from "../Primitives";
import { onMessengerResult } from "@/lib/messengerOAuthChannel";

/**
 * Settings → Facebook Messenger
 * Connect / reconnect / verify / disconnect Facebook Pages. All calls are authenticated by the
 * httpOnly session cookie; no token ever reaches this component.
 */

const STATUS = {
    connected: { label: "Connected", color: T.green, bg: T.greenBg },
    pending: { label: "Pending", color: T.yellow, bg: T.yellowBg },
    error: { label: "Needs attention", color: T.red, bg: T.redBg },
    token_invalid: { label: "Token expired", color: T.red, bg: T.redBg },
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

export default function MessengerSettings() {
    const router = useRouter();
    const searchParams = useSearchParams();
    const [loading, setLoading] = useState(true);
    const [session, setSession] = useState(null); // null | {authenticated, configured}
    const [connections, setConnections] = useState([]);
    const [notice, setNotice] = useState(null); // {tone, text}
    const [busy, setBusy] = useState(null); // 'connect' | connectionId
    const [picker, setPicker] = useState(null); // {state, pages, declined, selected:Set}
    const [pickerLoading, setPickerLoading] = useState(false);
    const popupRef = useRef(null);
    const handledStateRef = useRef(null);

    const loadConnections = useCallback(async () => {
        try {
            const data = await api("/api/messenger/connections");
            setConnections(data.connections || []);
        } catch (err) {
            if (err.code !== "session_required") setNotice({ tone: "error", text: err.message });
        }
    }, []);

    const openPicker = useCallback(async (state, declined = []) => {
        if (!state || handledStateRef.current === state) return;
        handledStateRef.current = state;
        setPickerLoading(true);
        setNotice(null);
        try {
            const data = await api(`/api/messenger/oauth/pages?state=${encodeURIComponent(state)}`);
            const selectable = (data.pages || []).filter((p) => p.canMessage && !p.connectedToAnotherAccount);
            setPicker({
                state,
                pages: data.pages || [],
                declined: data.declined?.length ? data.declined : declined,
                selected: new Set(selectable.filter((p) => !p.alreadyConnected).map((p) => p.id)),
            });
            if (!data.pages?.length) {
                setNotice({ tone: "warn", text: "Facebook did not share any Pages with Zyro. Connect again and select at least one Page in the Facebook window." });
            }
        } catch (err) {
            setNotice({ tone: "error", text: err.message });
        } finally {
            setPickerLoading(false);
        }
    }, []);

    // Initial load: session + connections (+ full-page OAuth return)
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

    useEffect(() => {
        const state = searchParams?.get("oauth_state");
        if (state && session?.authenticated) {
            openPicker(state);
            router.replace("/settings/messenger");
        }
    }, [searchParams, session, openPicker, router]);

    // Results from the Facebook popup
    useEffect(() => onMessengerResult((msg) => {
        setBusy(null);
        if (msg.success && msg.state) {
            openPicker(msg.state, msg.declined || []);
        } else if (msg.cancelled) {
            setNotice({ tone: "warn", text: "Facebook login was cancelled. Nothing was connected." });
        } else if (msg.error) {
            setNotice({ tone: "error", text: msg.error });
        }
    }), [openPicker]);

    const startConnect = async (rerequest = false) => {
        setNotice(null);
        setBusy("connect");
        // Open synchronously (inside the click) so the browser doesn't block it
        const w = 640, h = 760;
        const left = window.screenX + Math.max(0, (window.outerWidth - w) / 2);
        const top = window.screenY + Math.max(0, (window.outerHeight - h) / 2);
        const popup = window.open("", "zyro_facebook_login", `width=${w},height=${h},left=${left},top=${top}`);
        popupRef.current = popup;
        try {
            const { url } = await api("/api/messenger/oauth/start", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ rerequest }),
            });
            if (popup && !popup.closed) {
                popup.location.href = url;
                const timer = setInterval(() => {
                    if (popup.closed) { clearInterval(timer); setBusy((b) => (b === "connect" ? null : b)); }
                }, 800);
            } else {
                window.location.href = url; // popup blocked → full-page flow
            }
        } catch (err) {
            if (popup && !popup.closed) popup.close();
            setBusy(null);
            setNotice({ tone: "error", text: err.message });
        }
    };

    const connectSelected = async () => {
        if (!picker?.selected?.size) return;
        setBusy("picker");
        try {
            const data = await api("/api/messenger/connections", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ state: picker.state, pageIds: [...picker.selected] }),
            });
            const ok = data.results.filter((r) => r.ok);
            const bad = data.results.filter((r) => !r.ok);
            setPicker(null);
            setNotice({
                tone: bad.length ? (ok.length ? "warn" : "error") : "ok",
                text: [
                    ok.length ? `Connected: ${ok.map((r) => r.pageName || r.pageId).join(", ")}.` : "",
                    ...bad.map((r) => `${r.pageName || r.pageId}: ${r.error}`),
                ].filter(Boolean).join(" "),
            });
            await loadConnections();
        } catch (err) {
            setNotice({ tone: "error", text: err.message });
        } finally {
            setBusy(null);
        }
    };

    const verify = async (c) => {
        setBusy(c.id);
        setNotice(null);
        try {
            const data = await api(`/api/messenger/connections/${c.id}/verify`, { method: "POST" });
            setNotice(data.success
                ? { tone: "ok", text: `${c.pageName}: token, permissions and webhook subscription verified.` }
                : { tone: "error", text: `${c.pageName}: ${data.connection?.lastError || "verification failed"}` });
            await loadConnections();
        } catch (err) {
            setNotice({ tone: "error", text: err.message });
        } finally {
            setBusy(null);
        }
    };

    const disconnect = async (c) => {
        if (!window.confirm(`Disconnect ${c.pageName || c.pageId}? Zyro will stop receiving its Messenger conversations. Past conversations are kept.`)) return;
        setBusy(c.id);
        setNotice(null);
        try {
            await api(`/api/messenger/connections/${c.id}`, { method: "DELETE" });
            setNotice({ tone: "ok", text: `${c.pageName || c.pageId} disconnected.` });
            await loadConnections();
        } catch (err) {
            setNotice({ tone: "error", text: err.message });
        } finally {
            setBusy(null);
        }
    };

    const toggle = (id) => setPicker((p) => {
        const selected = new Set(p.selected);
        selected.has(id) ? selected.delete(id) : selected.add(id);
        return { ...p, selected };
    });

    const live = connections.filter((c) => c.status === "connected");
    const needsReconnect = connections.some((c) => ["token_invalid", "permission_revoked", "error"].includes(c.status));

    return (
        <div style={{ maxWidth: 760 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 20, gap: 12 }}>
                <div>
                    <h2 style={{ fontSize: 20, fontWeight: 800, color: T.text, margin: "0 0 6px", letterSpacing: "-0.4px" }}>Facebook Messenger</h2>
                    <p style={{ fontSize: 13, color: T.textMuted, margin: 0 }}>
                        Connect your Facebook Business Pages and reply to Messenger conversations from Zyro&apos;s Command Center.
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
                            ? "Facebook Messenger is not available yet: the server session is not configured."
                            : "For security, Facebook Messenger needs a fresh sign-in. Please sign out and sign in again, then come back here."}
                    </Notice>
                </Card>
            ) : (
                <>
                    {/* Page picker after Facebook authorization */}
                    {(picker || pickerLoading) && (
                        <Card style={{ marginBottom: 16 }} glow>
                            <h3 style={{ fontSize: 15, fontWeight: 800, color: T.text, margin: "0 0 10px" }}>Choose Pages to connect</h3>
                            {pickerLoading && <div style={{ fontSize: 13, color: T.textMuted }}>Loading your Pages from Facebook…</div>}
                            {picker?.declined?.length > 0 && (
                                <Notice tone="warn">You declined: {picker.declined.join(", ")}. Some features may not work — use “Reconnect” to grant them.</Notice>
                            )}
                            {picker?.pages?.map((p) => {
                                const disabled = !p.canMessage || p.connectedToAnotherAccount;
                                return (
                                    <label key={p.id} style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 4px", borderBottom: `1px solid ${T.border}`, cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.55 : 1 }}>
                                        <input type="checkbox" disabled={disabled} checked={picker.selected.has(p.id)} onChange={() => toggle(p.id)} />
                                        {p.picture
                                            ? <img src={p.picture} alt="" width={32} height={32} style={{ borderRadius: "50%" }} />
                                            : <div style={{ width: 32, height: 32, borderRadius: "50%", background: T.bgHigh }} />}
                                        <div style={{ flex: 1, minWidth: 0 }}>
                                            <div style={{ fontSize: 13, fontWeight: 700, color: T.text }}>{p.name}</div>
                                            <div style={{ fontSize: 11, color: T.textFaint }}>
                                                Page ID {p.id}
                                                {p.alreadyConnected && " · already connected (will refresh)"}
                                                {p.connectedToAnotherAccount && " · connected to another Zyro account"}
                                                {!p.canMessage && " · your role can't reply to messages"}
                                            </div>
                                        </div>
                                    </label>
                                );
                            })}
                            {picker && (
                                <div style={{ display: "flex", gap: 10, marginTop: 14 }}>
                                    <GradientButton onClick={connectSelected} disabled={!picker.selected.size || busy === "picker"}>
                                        {busy === "picker" ? "Connecting & verifying…" : `Connect ${picker.selected.size || ""} Page${picker.selected.size === 1 ? "" : "s"}`}
                                    </GradientButton>
                                    <GradientButton variant="ghost" onClick={() => setPicker(null)}>Cancel</GradientButton>
                                </div>
                            )}
                        </Card>
                    )}

                    {/* Connected Pages */}
                    {connections.map((c) => (
                        <Card key={c.id} style={{ marginBottom: 14 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 12 }}>
                                {c.pagePicture
                                    ? <img src={c.pagePicture} alt="" width={44} height={44} style={{ borderRadius: "50%" }} />
                                    : <div style={{ width: 44, height: 44, borderRadius: "50%", background: T.bgHigh, display: "flex", alignItems: "center", justifyContent: "center" }}><Icon name="messenger" size={20} color={T.j200} /></div>}
                                <div style={{ flex: 1, minWidth: 0 }}>
                                    <div style={{ fontSize: 15, fontWeight: 800, color: T.text }}>{c.pageName || "Facebook Page"}</div>
                                    <div style={{ fontSize: 11, color: T.textFaint }}>Page ID {c.pageId}</div>
                                </div>
                                <Badge status={c.status} />
                            </div>
                            {c.lastError && c.status !== "connected" && c.status !== "disconnected" && <Notice tone="error">{c.lastError}</Notice>}
                            <Row label="Connected">{fmtDate(c.connectedAt)}</Row>
                            <Row label="Last verified">{fmtDate(c.lastVerifiedAt)}</Row>
                            <Row label="Permissions">{c.permissions.length ? c.permissions.join(", ") : "—"}</Row>
                            <Row label="Webhook">
                                {c.webhookSubscribed ? `Subscribed (${c.webhookFields.join(", ")})` : "Not subscribed"}
                            </Row>
                            {c.status === "disconnected" && <Row label="Disconnected">{fmtDate(c.disconnectedAt)}</Row>}
                            <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
                                {c.status !== "disconnected" && (
                                    <GradientButton size="sm" variant="secondary" icon="refresh-cw" onClick={() => verify(c)} disabled={busy === c.id}>
                                        {busy === c.id ? "Checking…" : "Verify"}
                                    </GradientButton>
                                )}
                                {c.status !== "connected" && (
                                    <GradientButton size="sm" onClick={() => startConnect(true)} disabled={busy === "connect"}>Reconnect</GradientButton>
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
                                    {connections.length ? "Add or change Facebook Pages" : "Connect your Facebook Page"}
                                </div>
                                <div style={{ fontSize: 12, color: T.textMuted, lineHeight: 1.5 }}>
                                    You&apos;ll log in with Facebook, allow Zyro to manage your Pages&apos; messages, then choose which Pages to connect.
                                    A Page shows as Connected only after Meta confirms the webhook subscription.
                                </div>
                            </div>
                            <GradientButton onClick={() => startConnect(needsReconnect)} disabled={busy === "connect"} icon="messenger">
                                {busy === "connect" ? "Waiting for Facebook…" : connections.length ? "Connect another Page" : "Connect Facebook"}
                            </GradientButton>
                        </div>
                    </Card>
                </>
            )}
        </div>
    );
}

"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { T } from "../constants";
import Icon from "../Icon";
import { GradientButton } from "../Primitives";
import { useVisibleInterval } from "@/lib/useVisibleInterval";

/**
 * Facebook Messenger inbox inside the Command Center.
 * - list (search, status filter) · chat (send text/attachments, delivery ticks, retry) · details
 *   (status, assignment, read/unread, internal notes)
 * - "All Messages" mode also lists the WhatsApp chats passed in by the Command Center
 * - refreshes by polling (list 5 s, open chat 3 s), like the WhatsApp view
 * Auth: httpOnly session cookie only; no tokens reach the browser.
 */

const MESSENGER_BLUE = "#0A7CFF";
const WA_GREEN = "#25D366";
const STATUS_COLORS = { open: T.green, pending: T.yellow, resolved: T.textFaint };

const uuid = () => (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID()
    : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (c ^ (Math.random() * 16) >> (c / 4)).toString(16)));

async function api(path, options = {}) {
    const res = await fetch(path, { cache: "no-store", credentials: "same-origin", ...options });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const err = new Error(data.error || `Request failed (${res.status})`);
        err.code = data.code;
        err.status = res.status;
        err.details = data.details;
        throw err;
    }
    return data;
}

function timeLabel(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    const today = new Date();
    return d.toDateString() === today.toDateString()
        ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        : d.toLocaleDateString([], { day: "numeric", month: "short" });
}

function hoursLeft(iso) {
    if (!iso) return null;
    const ms = new Date(iso).getTime() - Date.now();
    if (ms <= 0) return null;
    const h = Math.floor(ms / 3600000);
    return h >= 1 ? `${h}h` : `${Math.max(1, Math.floor(ms / 60000))}m`;
}

function Avatar({ name, picture, channel, size = 36 }) {
    const [broken, setBroken] = useState(false);
    const initials = (name || "?").split(/\s+/).map((p) => p[0]).join("").slice(0, 2).toUpperCase();
    return (
        <div style={{ position: "relative", width: size, height: size, flexShrink: 0 }}>
            {picture && !broken
                ? <img src={picture} alt="" width={size} height={size} onError={() => setBroken(true)} style={{ borderRadius: "50%", objectFit: "cover" }} />
                : <div style={{ width: size, height: size, borderRadius: "50%", background: T.bgHigh, color: T.j200, fontSize: size * 0.34, fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center" }}>{initials}</div>}
            <span title={channel === "whatsapp" ? "WhatsApp" : "Facebook Messenger"} style={{
                position: "absolute", right: -2, bottom: -2, width: 15, height: 15, borderRadius: "50%",
                background: channel === "whatsapp" ? WA_GREEN : MESSENGER_BLUE, border: `2px solid ${T.bgCard}`,
                display: "flex", alignItems: "center", justifyContent: "center",
            }}>
                <Icon name={channel === "whatsapp" ? "whatsapp" : "messenger"} size={8} color="#fff" />
            </span>
        </div>
    );
}

function Ticks({ status }) {
    if (status === "sending") return <span title="Sending">🕓</span>;
    if (status === "failed") return <span title="Failed" style={{ color: T.red }}>⚠</span>;
    if (status === "read") return <span title="Seen" style={{ color: "#60A5FA", fontWeight: 800 }}>✓✓</span>;
    if (status === "delivered") return <span title="Delivered" style={{ fontWeight: 800 }}>✓✓</span>;
    if (status === "sent") return <span title="Sent">✓</span>;
    return null;
}

function Attachment({ a }) {
    const [failed, setFailed] = useState(false);
    if (!a.url || failed) {
        return <div style={{ fontSize: 12, opacity: 0.85 }}>{a.type === "image" ? "📷" : a.type === "video" ? "🎬" : a.type === "audio" ? "🎤" : "📄"} {a.title || a.type}{!a.url ? "" : " (no longer available)"}</div>;
    }
    if (a.type === "image" || a.type === "sticker" || a.stickerId) {
        return <a href={a.url} target="_blank" rel="noreferrer"><img src={a.url} alt="" onError={() => setFailed(true)} style={{ maxWidth: 240, maxHeight: 240, borderRadius: 8, display: "block" }} /></a>;
    }
    if (a.type === "video") return <video src={a.url} controls preload="metadata" onError={() => setFailed(true)} style={{ maxWidth: 260, borderRadius: 8 }} />;
    if (a.type === "audio") return <audio src={a.url} controls preload="metadata" onError={() => setFailed(true)} style={{ maxWidth: 240 }} />;
    return <a href={a.url} target="_blank" rel="noreferrer" style={{ color: "inherit", textDecoration: "underline", fontSize: 12 }}>📄 {a.title || "Open file"}</a>;
}

export default function MessengerInbox({ mode = "messenger", whatsappItems = [], onOpenWhatsApp, refreshSignal = 0 }) {
    const [session, setSession] = useState(null); // null loading | {ok} | {error, code}
    const [connections, setConnections] = useState([]);
    const [conversations, setConversations] = useState([]);
    const [statusFilter, setStatusFilter] = useState("all");
    const [search, setSearch] = useState("");
    const [activeId, setActiveId] = useState(null);
    const [detail, setDetail] = useState(null);
    const [pending, setPending] = useState([]); // optimistic outgoing messages
    const [team, setTeam] = useState([]);
    const [text, setText] = useState("");
    const [noteText, setNoteText] = useState("");
    const [error, setError] = useState(null);
    const [busy, setBusy] = useState(false);
    const scrollRef = useRef(null);
    const stickRef = useRef(true);
    const fileRef = useRef(null);
    const filesRef = useRef(new Map()); // clientMessageId → File (for retry)

    // ── loading ─────────────────────────────────────────────────────────────
    const loadList = useCallback(async () => {
        const qs = new URLSearchParams();
        if (statusFilter !== "all") qs.set("status", statusFilter);
        if (search.trim()) qs.set("q", search.trim());
        try {
            const data = await api(`/api/messenger/conversations?${qs}`);
            setConversations(data.conversations || []);
            setSession({ ok: true });
        } catch (err) {
            if (err.status === 401 || err.code === "server_config") setSession({ error: err.message, code: err.code });
        }
    }, [statusFilter, search]);

    const loadDetail = useCallback(async (id) => {
        if (!id) return;
        try {
            const data = await api(`/api/messenger/conversations/${id}`);
            setDetail((prev) => (prev && prev.conversation?.id !== id ? prev : data));
            // drop optimistic copies the server now has (keep ones still sending or failed locally)
            setPending((p) => p.filter((m) => m.status === "failed" || m.status === "sending" || !data.messages.some((s) => s.clientMessageId === m.clientMessageId)));
        } catch (err) {
            if (err.status === 404) { setActiveId(null); setDetail(null); }
        }
    }, []);

    useEffect(() => {
        (async () => {
            try {
                const c = await api("/api/messenger/connections");
                setConnections(c.connections || []);
                const t = await api("/api/messenger/team").catch(() => ({ members: [] }));
                setTeam(t.members || []);
            } catch (err) {
                setSession({ error: err.message, code: err.code });
            }
        })();
    }, []);

    useEffect(() => {
        const t = setTimeout(loadList, search ? 300 : 0);
        return () => clearTimeout(t);
    }, [loadList, search, refreshSignal]);
    // Poll only while the tab is visible (no database reads from background tabs)
    useVisibleInterval(loadList, 5000);

    // Reload the open chat right after an external refresh (e.g. "Sync from Facebook")
    useEffect(() => {
        if (refreshSignal && activeId) loadDetail(activeId);
    }, [refreshSignal]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        if (!activeId) return;
        stickRef.current = true;
        setDetail(null);
        setPending([]);
        loadDetail(activeId);
    }, [activeId, loadDetail]);
    useVisibleInterval(() => loadDetail(activeId), 3000, { enabled: Boolean(activeId) });

    const conv = detail?.conversation?.id === activeId ? detail.conversation : conversations.find((c) => c.id === activeId) || null;

    // mark read when opened / when new messages arrive while open
    useEffect(() => {
        if (conv?.id && conv.unreadCount > 0 && document.visibilityState === "visible") {
            api(`/api/messenger/conversations/${conv.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ read: true }) })
                .then(() => setConversations((list) => list.map((c) => (c.id === conv.id ? { ...c, unreadCount: 0 } : c))))
                .catch(() => {});
        }
    }, [conv?.id, conv?.unreadCount]);

    // ── scrolling: stick to bottom unless the user scrolled up ─────────────
    const messages = useMemo(() => {
        const local = new Set(pending.map((m) => m.clientMessageId));
        const server = detail?.conversation?.id === activeId ? detail.messages : [];
        // the optimistic copy wins while it exists (it carries the live sending/failed state)
        return [...server.filter((m) => !m.clientMessageId || !local.has(m.clientMessageId)), ...pending];
    }, [detail, pending, activeId]);
    useEffect(() => {
        const el = scrollRef.current;
        if (el && stickRef.current) el.scrollTop = el.scrollHeight;
    }, [messages.length]);
    const onScroll = () => {
        const el = scrollRef.current;
        if (el) stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    };

    // ── sending ─────────────────────────────────────────────────────────────
    const sendOne = async (convId, clientMessageId, payload) => {
        const opts = payload.file
            ? (() => { const fd = new FormData(); fd.append("clientMessageId", clientMessageId); fd.append("file", payload.file); return { method: "POST", body: fd }; })()
            : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clientMessageId, text: payload.text }) };
        try {
            const data = await api(`/api/messenger/conversations/${convId}/messages`, opts);
            setPending((p) => p.map((m) => (m.clientMessageId === clientMessageId ? { ...data.message, local: true } : m)));
            filesRef.current.delete(clientMessageId);
            loadDetail(convId);
        } catch (err) {
            setPending((p) => p.map((m) => (m.clientMessageId === clientMessageId ? { ...m, status: "failed", error: err.message } : m)));
            if (err.code === "window_closed") loadDetail(convId);
        }
    };

    const queue = (payload) => {
        if (!conv) return;
        const clientMessageId = uuid();
        if (payload.file) filesRef.current.set(clientMessageId, payload.file);
        stickRef.current = true;
        setPending((p) => [...p, {
            id: `local-${clientMessageId}`, clientMessageId, direction: "outbound", status: "sending", createdAt: new Date().toISOString(),
            type: payload.file ? "file" : "text", text: payload.text || null,
            attachments: payload.file ? [{ type: payload.file.type?.startsWith("image/") ? "image" : "file", title: payload.file.name, url: payload.file.type?.startsWith("image/") ? URL.createObjectURL(payload.file) : null }] : [],
        }]);
        sendOne(conv.id, clientMessageId, payload);
    };

    const onSubmit = (e) => {
        e.preventDefault();
        const t = text.trim();
        if (!t) return;
        if (t.length > 2000) { setError("Messages can be at most 2000 characters."); return; }
        setText("");
        setError(null);
        queue({ text: t });
    };

    const onFile = (e) => {
        const f = e.target.files?.[0];
        e.target.value = "";
        if (!f) return;
        if (f.size > 4 * 1024 * 1024) { setError("Attachments sent from Zyro can be at most 4 MB."); return; }
        setError(null);
        queue({ file: f });
    };

    const retry = (m) => {
        const file = filesRef.current.get(m.clientMessageId);
        setPending((p) => (p.some((x) => x.clientMessageId === m.clientMessageId)
            ? p.map((x) => (x.clientMessageId === m.clientMessageId ? { ...x, status: "sending", error: null } : x))
            // a failed message loaded from the server: track it locally while retrying
            : [...p, { ...m, status: "sending", error: null }]));
        sendOne(conv.id, m.clientMessageId, file ? { file } : { text: m.text });
    };

    // ── conversation management ─────────────────────────────────────────────
    const patch = async (body) => {
        if (!conv) return;
        setBusy(true);
        setError(null);
        try {
            const data = await api(`/api/messenger/conversations/${conv.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
            setConversations((list) => list.map((c) => (c.id === conv.id ? data.conversation : c)));
            setDetail((d) => (d ? { ...d, conversation: data.conversation } : d));
        } catch (err) {
            setError(err.message);
        } finally {
            setBusy(false);
        }
    };

    const addNote = async () => {
        const body = noteText.trim();
        if (!body || !conv) return;
        setBusy(true);
        try {
            const data = await api(`/api/messenger/conversations/${conv.id}/notes`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body }) });
            setDetail((d) => (d ? { ...d, notes: [...(d.notes || []), data.note] } : d));
            setNoteText("");
        } catch (err) {
            setError(err.message);
        } finally {
            setBusy(false);
        }
    };

    // ── list items (Messenger + optional WhatsApp) ──────────────────────────
    const items = useMemo(() => {
        const fb = conversations.map((c) => ({ key: c.id, channel: "messenger", conv: c, at: c.lastMessageAt }));
        if (mode !== "all") return fb;
        const q = search.trim().toLowerCase();
        const wa = whatsappItems
            .map((w, index) => ({ key: `wa-${w.id || index}`, channel: "whatsapp", wa: w, index, at: w.updatedAt || null }))
            .filter((w) => !q || `${w.wa.name || ""} ${w.wa.lastMsg || ""}`.toLowerCase().includes(q));
        return [...fb, ...(statusFilter === "all" ? wa : [])]
            .sort((a, b) => (b.at ? new Date(b.at).getTime() : 0) - (a.at ? new Date(a.at).getTime() : 0));
    }, [conversations, whatsappItems, mode, search, statusFilter]);

    // ── render ──────────────────────────────────────────────────────────────
    if (session?.error) {
        return (
            <div style={{ padding: 32, color: T.textMuted, fontSize: 13, textAlign: "center" }}>
                <div style={{ fontSize: 28, marginBottom: 8 }}>🔒</div>
                <div style={{ color: T.text, fontWeight: 700, marginBottom: 6 }}>Facebook Messenger is unavailable</div>
                {session.error}
            </div>
        );
    }

    const liveConnections = connections.filter((c) => c.status === "connected");
    const brokenConnections = connections.filter((c) => ["token_invalid", "permission_revoked", "error"].includes(c.status));
    const assigned = team.find((m) => m.id === conv?.assignedTo);

    return (
        <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 640, background: T.bg }}>
            {(brokenConnections.length > 0 || (connections.length > 0 && liveConnections.length === 0) || (connections.length === 0 && session?.ok)) && (
                <div style={{ padding: "8px 16px", fontSize: 12, background: T.yellowBg, color: T.yellow, borderBottom: `1px solid ${T.yellow}33` }}>
                    {connections.length === 0
                        ? <>No Facebook Page is connected yet. <Link href="/settings/messenger" style={{ color: "#fff", textDecoration: "underline" }}>Connect one in Settings → Facebook Messenger</Link>.</>
                        : <>{brokenConnections.map((c) => c.pageName).join(", ") || "Your Page"} needs to be reconnected. <Link href="/settings/messenger" style={{ color: "#fff", textDecoration: "underline" }}>Open Settings</Link>.</>}
                </div>
            )}

            <div style={{ flex: 1, display: "flex", overflow: "hidden", minHeight: 0 }}>
                {/* ── conversation list ── */}
                <div style={{ width: 300, flexShrink: 0, borderRight: `1px solid ${T.border}`, background: T.bgCard, display: "flex", flexDirection: "column" }}>
                    <div style={{ padding: 10, borderBottom: `1px solid ${T.border}` }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, background: T.bgElev, border: `1px solid ${T.borderMid}`, borderRadius: 8, padding: "6px 10px" }}>
                            <Icon name="search" size={13} color={T.textFaint} />
                            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search conversations"
                                style={{ flex: 1, background: "transparent", border: "none", outline: "none", color: T.text, fontSize: 12, fontFamily: "inherit" }} />
                        </div>
                        <div style={{ display: "flex", gap: 4, marginTop: 8 }}>
                            {["all", "open", "pending", "resolved"].map((s) => (
                                <button key={s} type="button" onClick={() => setStatusFilter(s)} style={{
                                    flex: 1, padding: "4px 0", fontSize: 10.5, fontWeight: 700, borderRadius: 6, cursor: "pointer", fontFamily: "inherit",
                                    background: statusFilter === s ? T.bgActive : "transparent", color: statusFilter === s ? T.text : T.textMuted,
                                    border: `1px solid ${statusFilter === s ? T.borderBright : T.border}`, textTransform: "capitalize",
                                }}>{s}</button>
                            ))}
                        </div>
                    </div>
                    <div style={{ flex: 1, overflowY: "auto" }}>
                        {session === null && <div style={{ padding: 16, fontSize: 12, color: T.textFaint }}>Loading…</div>}
                        {session?.ok && items.length === 0 && (
                            <div style={{ padding: 20, fontSize: 12, color: T.textFaint, textAlign: "center", lineHeight: 1.5 }}>
                                {search || statusFilter !== "all" ? "No conversations match." : "No Messenger conversations yet. New messages to your Page appear here."}
                            </div>
                        )}
                        {items.map((it) => {
                            if (it.channel === "whatsapp") {
                                return (
                                    <div key={it.key} onClick={() => onOpenWhatsApp?.(it.index)} style={{ padding: "11px 12px", borderBottom: `1px solid ${T.border}`, cursor: "pointer", display: "flex", gap: 10 }}>
                                        <Avatar name={it.wa.name} channel="whatsapp" />
                                        <div style={{ flex: 1, minWidth: 0 }}>
                                            <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                                                <span style={{ fontSize: 12.5, fontWeight: 700, color: T.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{it.wa.name || it.wa.phone || "WhatsApp chat"}</span>
                                                <span style={{ fontSize: 10, color: T.textFaint, flexShrink: 0 }}>{it.wa.time || ""}</span>
                                            </div>
                                            <div style={{ fontSize: 11.5, color: T.textMuted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{it.wa.lastMsg || ""}</div>
                                        </div>
                                    </div>
                                );
                            }
                            const c = it.conv;
                            const active = c.id === activeId;
                            return (
                                <div key={it.key} onClick={() => setActiveId(c.id)} style={{
                                    padding: "11px 12px", borderBottom: `1px solid ${T.border}`, cursor: "pointer", display: "flex", gap: 10,
                                    background: active ? "rgba(10,124,255,0.10)" : "transparent", borderLeft: `3px solid ${active ? MESSENGER_BLUE : "transparent"}`,
                                }}>
                                    <Avatar name={c.customerName} picture={c.customerPicture} channel="messenger" />
                                    <div style={{ flex: 1, minWidth: 0 }}>
                                        <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                                            <span style={{ fontSize: 12.5, fontWeight: c.unreadCount ? 800 : 700, color: T.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                                {c.customerName || "Messenger customer"}
                                            </span>
                                            <span style={{ fontSize: 10, color: c.unreadCount ? MESSENGER_BLUE : T.textFaint, flexShrink: 0 }}>{timeLabel(c.lastMessageAt)}</span>
                                        </div>
                                        <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 2 }}>
                                            <span style={{ flex: 1, fontSize: 11.5, color: c.unreadCount ? T.textSub : T.textMuted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                                {c.lastMessage || "—"}
                                            </span>
                                            {c.unreadCount > 0 && (
                                                <span style={{ minWidth: 18, height: 18, padding: "0 5px", borderRadius: 9, background: MESSENGER_BLUE, color: "#fff", fontSize: 10, fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center" }}>{c.unreadCount}</span>
                                            )}
                                        </div>
                                        <div style={{ display: "flex", gap: 6, marginTop: 4, fontSize: 9.5, fontWeight: 700 }}>
                                            <span style={{ color: STATUS_COLORS[c.status], textTransform: "uppercase" }}>● {c.status}</span>
                                            {c.pageName && <span style={{ color: T.textFaint, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.pageName}</span>}
                                        </div>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>

                {/* ── chat ── */}
                <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
                    {!conv ? (
                        <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: T.textFaint, fontSize: 12.5 }}>
                            Select a conversation
                        </div>
                    ) : (
                        <>
                            <div style={{ padding: "10px 16px", borderBottom: `1px solid ${T.border}`, background: T.bgCard, display: "flex", alignItems: "center", gap: 10 }}>
                                <Avatar name={conv.customerName} picture={conv.customerPicture} channel="messenger" size={34} />
                                <div style={{ flex: 1, minWidth: 0 }}>
                                    <div style={{ fontSize: 13.5, fontWeight: 800, color: T.text }}>{conv.customerName || "Messenger customer"}</div>
                                    <div style={{ fontSize: 11, color: T.textMuted }}>
                                        Facebook Messenger · {conv.pageName || "Page"}
                                        {" · "}
                                        {conv.windowOpen
                                            ? <span style={{ color: T.green }}>reply window open ({hoursLeft(conv.windowExpiresAt)} left)</span>
                                            : <span style={{ color: T.yellow }}>reply window closed</span>}
                                    </div>
                                </div>
                            </div>

                            <div ref={scrollRef} onScroll={onScroll} style={{ flex: 1, overflowY: "auto", padding: 16, display: "flex", flexDirection: "column", gap: 8 }}>
                                {!detail && <div style={{ fontSize: 12, color: T.textFaint }}>Loading messages…</div>}
                                {messages.map((m) => {
                                    const mine = m.direction === "outbound";
                                    const system = m.type === "referral";
                                    if (system) {
                                        return <div key={m.id} style={{ alignSelf: "center", fontSize: 11, color: T.textFaint, background: T.bgElev, padding: "4px 10px", borderRadius: 12 }}>{m.text} · {timeLabel(m.createdAt)}</div>;
                                    }
                                    return (
                                        <div key={m.clientMessageId || m.id} style={{ display: "flex", justifyContent: mine ? "flex-end" : "flex-start" }}>
                                            <div style={{ maxWidth: "75%" }}>
                                                <div style={{
                                                    padding: "8px 12px", borderRadius: mine ? "14px 14px 3px 14px" : "14px 14px 14px 3px",
                                                    background: mine ? (m.status === "failed" ? "rgba(248,113,113,0.18)" : MESSENGER_BLUE) : T.bgElev,
                                                    border: mine ? "none" : `1px solid ${T.borderMid}`, color: mine ? "#fff" : T.text,
                                                    fontSize: 12.5, lineHeight: 1.5, whiteSpace: "pre-wrap", wordBreak: "break-word",
                                                    display: "flex", flexDirection: "column", gap: 6,
                                                }}>
                                                    {m.type === "postback" && <span style={{ fontSize: 10, opacity: 0.8 }}>Tapped button</span>}
                                                    {(m.attachments || []).map((a, i) => <Attachment key={i} a={a} />)}
                                                    {m.text && <span>{m.text}</span>}
                                                    {!m.text && !(m.attachments || []).length && <span style={{ opacity: 0.7, fontStyle: "italic" }}>Unsupported message</span>}
                                                </div>
                                                {(m.reactions || []).length > 0 && (
                                                    <div style={{ fontSize: 13, marginTop: -4, textAlign: mine ? "left" : "right" }}>{m.reactions.map((r) => r.emoji || "👍").join(" ")}</div>
                                                )}
                                                <div style={{ fontSize: 10, color: T.textFaint, marginTop: 3, display: "flex", gap: 5, justifyContent: mine ? "flex-end" : "flex-start", alignItems: "center" }}>
                                                    <span>{timeLabel(m.createdAt)}</span>
                                                    {mine && <Ticks status={m.status} />}
                                                    {mine && m.status === "failed" && (
                                                        <>
                                                            <span style={{ color: T.red }}>{m.error || "Not sent"}</span>
                                                            {m.text || filesRef.current.has(m.clientMessageId)
                                                                ? <button type="button" onClick={() => retry(m)} style={{ background: "none", border: "none", color: "#60A5FA", cursor: "pointer", fontSize: 10, fontWeight: 700, padding: 0 }}>Retry</button>
                                                                : null}
                                                        </>
                                                    )}
                                                </div>
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>

                            <div style={{ padding: "10px 14px", borderTop: `1px solid ${T.border}`, background: T.bgCard }}>
                                {error && <div style={{ fontSize: 11, color: T.red, marginBottom: 6 }}>⚠ {error}</div>}
                                {!conv.windowOpen ? (
                                    <div style={{ fontSize: 12, color: T.yellow, background: T.yellowBg, borderRadius: 8, padding: "9px 12px", lineHeight: 1.5 }}>
                                        The 24-hour reply window has closed. Facebook only allows replies within 24 hours of the customer&apos;s last message — you can reply as soon as they message the Page again.
                                    </div>
                                ) : (
                                    <form onSubmit={onSubmit} style={{ display: "flex", alignItems: "center", gap: 8, background: T.bgElev, border: `1px solid ${T.borderMid}`, borderRadius: 8, padding: "6px 8px 6px 10px" }}>
                                        <button type="button" title="Attach image, video or file (max 4 MB)" onClick={() => fileRef.current?.click()}
                                            style={{ background: "none", border: "none", color: T.textMuted, cursor: "pointer", fontSize: 16, padding: 0 }}>📎</button>
                                        <input ref={fileRef} type="file" hidden onChange={onFile} accept="image/*,video/*,audio/*,application/pdf,.doc,.docx,.xls,.xlsx,.txt,.zip" />
                                        <input value={text} onChange={(e) => { setText(e.target.value); setError(null); }} maxLength={2000}
                                            placeholder={`Reply to ${conv.customerName || "customer"} on Messenger…`}
                                            style={{ flex: 1, background: "transparent", border: "none", outline: "none", color: T.text, fontSize: 12.5, fontFamily: "inherit" }} />
                                        <GradientButton type="submit" size="xs" icon="send" disabled={!text.trim()}>Send</GradientButton>
                                    </form>
                                )}
                            </div>
                        </>
                    )}
                </div>

                {/* ── details ── */}
                {conv && (
                    <div style={{ width: 250, flexShrink: 0, borderLeft: `1px solid ${T.border}`, background: T.bgCard, overflowY: "auto", padding: 14, fontSize: 12 }}>
                        <div style={{ fontSize: 11, fontWeight: 800, color: T.textFaint, marginBottom: 6 }}>STATUS</div>
                        <div style={{ display: "flex", gap: 4, marginBottom: 14 }}>
                            {["open", "pending", "resolved"].map((s) => (
                                <button key={s} type="button" disabled={busy} onClick={() => patch({ status: s })} style={{
                                    flex: 1, padding: "5px 0", fontSize: 10.5, fontWeight: 700, borderRadius: 6, cursor: "pointer", fontFamily: "inherit", textTransform: "capitalize",
                                    background: conv.status === s ? `${STATUS_COLORS[s]}22` : "transparent", color: conv.status === s ? STATUS_COLORS[s] : T.textMuted,
                                    border: `1px solid ${conv.status === s ? STATUS_COLORS[s] : T.border}`,
                                }}>{s}</button>
                            ))}
                        </div>

                        <div style={{ fontSize: 11, fontWeight: 800, color: T.textFaint, marginBottom: 6 }}>ASSIGNED TO</div>
                        <select value={conv.assignedTo || ""} disabled={busy} onChange={(e) => patch({ assignedTo: e.target.value || null })}
                            style={{ width: "100%", padding: "6px 8px", borderRadius: 6, background: T.bgElev, color: T.text, border: `1px solid ${T.borderMid}`, fontSize: 12, fontFamily: "inherit", marginBottom: 4 }}>
                            <option value="">Unassigned</option>
                            {team.map((m) => <option key={m.id} value={m.id}>{m.name || m.email}</option>)}
                        </select>
                        {team.length === 0 && <div style={{ fontSize: 10.5, color: T.textFaint, marginBottom: 10 }}>Add team members in Settings → Team.</div>}
                        {assigned && <div style={{ fontSize: 10.5, color: T.textFaint, marginBottom: 10 }}>{assigned.email}</div>}

                        <div style={{ marginTop: 10 }}>
                            <GradientButton size="xs" variant="secondary" disabled={busy} onClick={() => patch({ read: conv.unreadCount > 0 })}>
                                {conv.unreadCount > 0 ? "Mark as read" : "Mark as unread"}
                            </GradientButton>
                        </div>

                        <div style={{ fontSize: 11, fontWeight: 800, color: T.textFaint, margin: "18px 0 6px" }}>INTERNAL NOTES</div>
                        <div style={{ fontSize: 10.5, color: T.textFaint, marginBottom: 8 }}>Only your team sees these.</div>
                        {(detail?.notes || []).map((n) => (
                            <div key={n.id} style={{ background: "rgba(251,191,36,0.08)", border: `1px solid ${T.yellow}33`, borderRadius: 6, padding: "6px 8px", marginBottom: 6 }}>
                                <div style={{ color: T.text, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{n.body}</div>
                                <div style={{ fontSize: 9.5, color: T.textFaint, marginTop: 3 }}>{new Date(n.createdAt).toLocaleString()}</div>
                            </div>
                        ))}
                        <textarea value={noteText} onChange={(e) => setNoteText(e.target.value)} rows={3} maxLength={5000} placeholder="Add a note…"
                            style={{ width: "100%", boxSizing: "border-box", padding: 8, borderRadius: 6, background: T.bgElev, color: T.text, border: `1px solid ${T.borderMid}`, fontSize: 12, fontFamily: "inherit", resize: "vertical" }} />
                        <div style={{ marginTop: 6 }}>
                            <GradientButton size="xs" disabled={busy || !noteText.trim()} onClick={addNote}>Save note</GradientButton>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}

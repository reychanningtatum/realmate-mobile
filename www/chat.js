// =========================================
// CHAT MODULE — Realmate (clean rewrite)
// =========================================

const CHAT_URL = window.RM_ENV.url;
const CHAT_KEY = window.RM_ENV.anonKey;
const _chatSupa = supabase.createClient(CHAT_URL, CHAT_KEY);

// Request headers carrying the signed-in user's identity (rmAuthHeaders in
// auth-guard.js); the public key when signed out. Built per request, so a
// refreshed token is picked up.
function _chatHeaders(extra) {
    return (typeof rmAuthHeaders === 'function')
        ? rmAuthHeaders(CHAT_URL, CHAT_KEY, extra)
        : Object.assign({ 'apikey': CHAT_KEY, 'Authorization': `Bearer ${CHAT_KEY}` }, extra || {});
}
const CHAT_WRITE_EXTRA = { 'Content-Type': 'application/json', 'Prefer': 'return=representation' };

// The four Admin-assigned positions are the only valid position values —
// anything else (legacy free text, empty) is treated as no position.
function _chatValidPosition(job) { return ''; }

// A ui-avatars.com URL is an auto-generated initials placeholder, not a real
// uploaded photo — it bakes in whatever name was current when generated, so
// trusting a stored one as-is after a rename shows stale initials forever.
// Regenerate fresh from the current name whenever there's no real upload.
function _chatAvatarFor(name, storedUrl) {
    return (storedUrl && !storedUrl.includes('ui-avatars.com'))
        ? storedUrl
        : `https://ui-avatars.com/api/?name=${encodeURIComponent(name || 'U')}&background=random&color=fff`;
}

const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const ALLOWED_DOC_EXTENSIONS = ['pdf', 'doc', 'docx', 'xls', 'xlsx'];
const FILE_LIMITS = { 'image': 15728640, 'pdf': 20971520, 'doc': 10485760, 'docx': 10485760, 'xls': 10485760, 'xlsx': 10485760 };

let currentUser = null;
// True when this page load opened straight into a conversation from outside
// chat.html (e.g. the profile page's Message button, a ?user= deep link, or a
// notification) rather than via a click on the in-page conversation list.
// Used by handleChatBack() to decide whether "Back" should leave the Chat
// page entirely (real navigation) or just return to the in-page list.
let _chatOpenedExternally = false;
// Set ONLY when Chat was opened straight from the Portal "Send Message" handoff
// (openChatWith) into a conversation. In the app shell, the header Back arrow
// then returns to the exact Portal post we came from (parent.rmBack → prevTab)
// instead of dropping onto the conversation list. Cleared the moment the user
// reaches the list, so normal in-chat back behaviour resumes after that.
let _returnToShellBack = false;
let activeConversationId = null;
let activeOtherUser = null;
let conversations = [];
let msgTextByConv = {}; // convId -> [{ text, created_at }] of visible TEXT messages, for search
let attachedFile = null;
let typingTimeout = null;
let typingChannel = null;
let messagesChannel = null;
let convChannel = null;
let _showingArchived = false;
// When true, the next sendMessage() must NOT re-focus the composer — used by
// suggested-reply chips so tapping one sends the message without popping the
// on-screen keyboard.
let _skipComposerRefocus = false;
// True while a send (text or file) is in progress. A synchronous guard in
// sendMessage() so rapid double taps/clicks — or a button-click + Enter racing —
// can't run the upload/message-create flow twice. Reset in sendMessage's finally.
let _sendInFlight = false;
// Every conversation the current user participates in, INCLUDING ones they've
// soft-deleted from their inbox. Lets the realtime layer tell "a new message in
// a chat I deleted" (which must resurface) apart from "a message in a chat that
// isn't mine at all" (ignored). Rebuilt on every loadConversations().
let _myConvIds = new Set();

// ===== CONVERSATION FLAGS (pin / mute / archive / manual-unread) =====
// `conversations` / `conversation_participants` have no columns for any of
// this (confirmed live: only id, conversation_id, user_id, deleted_at exist
// on conversation_participants) and there's no schema/migration access
// available here, so these are stored client-side in localStorage instead.
// That means they're per-device — they won't follow the same account to a
// different browser or phone — but it's the only persistence available
// without a DB migration. Keyed per-user so a shared browser doesn't leak
// one account's pins/mutes into another's.
function _convFlagKey(kind) { return `chat_${kind}_${currentUser.id}`; }
function _getConvFlagSet(kind) {
    try { return new Set(JSON.parse(localStorage.getItem(_convFlagKey(kind))) || []); }
    catch { return new Set(); }
}
function _setConvFlagSet(kind, set) {
    localStorage.setItem(_convFlagKey(kind), JSON.stringify([...set]));
}
function _toggleConvFlag(kind, convId) {
    const set = _getConvFlagSet(kind);
    const nowOn = !set.has(convId);
    if (nowOn) set.add(convId); else set.delete(convId);
    _setConvFlagSet(kind, set);
    return nowOn;
}
function _clearConvFlag(kind, convId) {
    const set = _getConvFlagSet(kind);
    if (set.delete(convId)) _setConvFlagSet(kind, set);
}

// ===== PRESENCE STATE =====
let presenceChannel = null;
let onlineUsers = {};
let inactivityTimer = null;
const INACTIVITY_TIMEOUT = 5 * 60 * 1000;

// ===== REST HELPERS =====
async function chatGet(table, query) {
    try {
        const r = await fetch(`${CHAT_URL}/rest/v1/${table}?${query}`, { headers: _chatHeaders() });
        if (!r.ok) return [];
        return await r.json();
    } catch (e) { return []; }
}

async function chatInsert(table, body) {
    try {
        const r = await fetch(`${CHAT_URL}/rest/v1/${table}`, { method: 'POST', headers: _chatHeaders(CHAT_WRITE_EXTRA), body: JSON.stringify(body) });
        if (!r.ok) return null;
        const t = await r.text();
        if (!t) return null;
        const d = JSON.parse(t);
        return Array.isArray(d) ? d[0] : d;
    } catch (e) { return null; }
}

async function chatUpdate(table, query, body) {
    try {
        const r = await fetch(`${CHAT_URL}/rest/v1/${table}?${query}`, { method: 'PATCH', headers: _chatHeaders(CHAT_WRITE_EXTRA), body: JSON.stringify(body) });
        if (!r.ok) {
            // Unlike chatGet/chatInsert, this used to swallow non-2xx
            // responses entirely — fetch() only rejects on network
            // failures, never on HTTP error status, so a PostgREST
            // validation error (e.g. a payload referencing a column that
            // doesn't exist yet) silently "succeeded" from every caller's
            // point of view while never actually writing anything.
            console.warn(`[chat] PATCH ${table}?${query} failed:`, r.status, await r.text().catch(() => ''));
            return false;
        }
        return true;
    } catch (e) {
        console.warn(`[chat] PATCH ${table} network error:`, e.message);
        return false;
    }
}

// ===== INIT =====
document.addEventListener('DOMContentLoaded', async () => {
    currentUser = await waitForUser();
    if (!currentUser) return;

    setupPresence();
    setupLastSeenEvents();
    setupMobileKeyboard();
    loadChatActiveStatus();

    await loadConversations();
    setupRealtimeConversations();

    const _qp = new URLSearchParams(window.location.search);
    const openConv = _qp.get('conversation');
    const openWith = _qp.get('user');
    if (openConv) {
        // Open a SPECIFIC conversation (e.g. a live customer-service chat) — exact,
        // never by user, so a fresh CS session always lands on its own thread.
        _chatOpenedExternally = true;
        if (!conversations.find(c => c.id === openConv)) await loadConversations();
        if (conversations.find(c => c.id === openConv)) await openConversation(openConv);
    } else if (openWith) {
        _chatOpenedExternally = true;
        await openConversationWithUser(openWith);
    } else {
        const openChatWith = sessionStorage.getItem('openChatWith');
        if (openChatWith) {
            try {
                const { userId, name } = JSON.parse(openChatWith);
                sessionStorage.removeItem('openChatWith');
                _chatOpenedExternally = true;
                _returnToShellBack = true;   // Back → the Portal post we came from
                if (userId) {
                    await openConversationWithUser(userId);
                } else if (name) {
                    // Fallback: find existing conversation by other user's name
                    const byName = conversations.find(c => c.otherUser && c.otherUser.name === name);
                    if (byName) await openConversation(byName.id);
                    else {
                        // Look up user id by name from listings table
                        const res = await fetch(`${CHAT_URL}/rest/v1/listings?select=user_id&user_name=eq.${encodeURIComponent(name)}&limit=1`, { headers: _chatHeaders() });
                        const rows = await res.json();
                        if (Array.isArray(rows) && rows[0]?.user_id) await openConversationWithUser(rows[0].user_id);
                    }
                }
            } catch {}
        }
        // No deep-link target (no ?user= param, no openChatWith handoff from
        // a profile/notification) — land on the plain conversation list.
        // This used to also restore whatever conversation was last open via
        // sessionStorage's chat_active_conv, which meant clicking the Chat
        // nav item or its badge silently reopened a thread instead of
        // showing the list, with no way to get back to the list without
        // first opening some conversation and hitting back.
    }
});

function waitForUser() {
    return new Promise(resolve => {
        let n = 0;
        const tick = () => {
            const u = JSON.parse(localStorage.getItem('user'));
            if (u && u.id) resolve(u);
            else if (n++ < 25) setTimeout(tick, 200);
            else resolve(null);
        };
        tick();
    });
}

// ===== PRESENCE (zero DB writes for online status) =====
function setupPresence() {
    presenceChannel = _chatSupa.channel('online-users', {
        config: { presence: { key: currentUser.id } }
    });

    presenceChannel.on('presence', { event: 'sync' }, () => {
        const state = presenceChannel.presenceState();
        onlineUsers = {};
        Object.keys(state).forEach(userId => { onlineUsers[userId] = true; });
        refreshOnlineUI();
    });

    presenceChannel.on('presence', { event: 'join' }, ({ key }) => {
        onlineUsers[key] = true;
        refreshOnlineUI();
    });

    presenceChannel.on('presence', { event: 'leave' }, ({ key }) => {
        delete onlineUsers[key];
        refreshOnlineUI();
    });

    presenceChannel.subscribe(async (status) => {
        if (status === 'SUBSCRIBED') {
            await presenceChannel.track({ user_id: currentUser.id, online_at: new Date().toISOString() });
        }
    });
}

function isUserOnline(userId) {
    return !!onlineUsers[userId];
}

// The shared "Realmate Support" identity: never links to a profile, shows a
// ticket number + Online/Offline from the ticket, and is read-only when closed.
function _isSupportUser(u) {
    return !!(u && (u.name === 'Realmate Support' || u.full_name === 'Realmate Support'));
}

// Ticket meta for the active support conversation: { number, status } or null.
let _activeSupportTicket = null;
let _supportTicketChannel = null;

// Fetch the support ticket for a conversation (JWT-scoped via the library client,
// so the SELECT-own policy applies), then refresh the header + composer lock.
async function _loadSupportTicket(convId) {
    _activeSupportTicket = null;
    _unsubSupportTicket();
    try {
        const { data, error } = await _chatSupa.from('support_requests')
            .select('id,ticket_number,status').eq('chat_conversation_id', convId).maybeSingle();
        if (activeConversationId !== convId) return;
        if (data) {
            _activeSupportTicket = { id: data.id, number: data.ticket_number, status: data.status };
            updateHeaderStatus();
            _applySupportComposerLock();
            // Live updates (e.g. the ticket being closed while open).
            try {
                _supportTicketChannel = _chatSupa.channel('sup-ticket-' + data.id)
                    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'support_requests', filter: 'id=eq.' + data.id }, (p) => {
                        if (activeConversationId !== convId) return;
                        _activeSupportTicket = { id: data.id, number: p.new.ticket_number, status: p.new.status };
                        updateHeaderStatus(); _applySupportComposerLock();
                    }).subscribe();
            } catch (e) {}
        } else if (!error) {
            // A Realmate Support conversation with NO ticket (and no query error)
            // = the ticket was removed on the admin side. Keep the thread
            // read-only so the user can still review the full history but can't
            // send new messages. (On a transient error we leave it unlocked
            // rather than risk falsely locking an active chat.)
            _activeSupportTicket = { id: null, number: null, status: 'resolved' };
            updateHeaderStatus();
            _applySupportComposerLock();
        }
    } catch (e) {}
}
function _unsubSupportTicket() {
    if (_supportTicketChannel) { try { _chatSupa.removeChannel(_supportTicketChannel); } catch (e) {} _supportTicketChannel = null; }
}
function _supportTicketClosed() {
    return _activeSupportTicket && _activeSupportTicket.status === 'resolved';
}
// Closed support tickets are read-only: hide the composer, show the notice.
// Suggested replies show only while a support conversation is ACTIVE.
const USER_CS_SUGGESTIONS = ['I’m satisfied', 'Thank you for your help', 'I still need assistance', 'I have another question'];
function _applySupportComposerLock() {
    const composer = document.getElementById('chatComposer');
    const notice = document.getElementById('chatClosedNotice');
    const replies = document.getElementById('chatSuggestReplies');
    const isSupport = _isSupportUser(activeOtherUser);
    const closed = isSupport && _supportTicketClosed();
    if (composer) composer.style.display = closed ? 'none' : '';
    if (notice) notice.style.display = closed ? 'flex' : 'none';
    if (replies) {
        const showReplies = isSupport && !!_activeSupportTicket && !closed;
        replies.style.display = showReplies ? 'flex' : 'none';
        if (showReplies && !replies.dataset.built) {
            replies.innerHTML = '<span class="csr-label">Suggested</span>' +
                USER_CS_SUGGESTIONS.map((s, i) => `<button type="button" class="csr-chip" onclick="sendSuggestedReply(${i})">${s}</button>`).join('');
            replies.dataset.built = '1';
        }
    }
}

// Send a suggested reply as the user through the EXISTING chat send path.
// "I'm satisfied" (index 0) also runs the existing ticket-closing workflow.
async function sendSuggestedReply(i) {
    const text = USER_CS_SUGGESTIONS[i];
    if (!text || _supportTicketClosed()) return;
    // Send directly without activating the text input or on-screen keyboard.
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    const input = document.getElementById('chatComposerInput');
    if (input) { input.value = text; }
    _skipComposerRefocus = true;
    await sendMessage();
    // "I'm satisfied" no longer auto-closes the ticket: it just sends the
    // message, which cues the admin (a banner in their chat pane) to close it.
}
async function _customerCloseSupportTicket() {
    const tid = _activeSupportTicket && _activeSupportTicket.id;
    if (!tid) return;
    try { await _chatSupa.functions.invoke('admin-support', { body: { action: 'customer-close', id: tid } }); } catch (e) {}
    // Reflect the close immediately (realtime confirms it too).
    if (_activeSupportTicket) { _activeSupportTicket.status = 'resolved'; updateHeaderStatus(); _applySupportComposerLock(); }
}

// Real-time profile changes (RMProfileLive, 2026-11-03): a person I chat with
// renamed / changed their photo → update the conversation list and, if their
// chat is open, its header. Shared-profile cards re-read on next render.
window.addEventListener('rm-profile-live', function (e) {
    const d = e && e.detail; if (!d || !d.id) return;
    const id = String(d.id);
    try { _profileRefCache.delete(id); } catch (_) {}
    let hit = false;
    (conversations || []).forEach(c => {
        if (!c || !c.otherUser || String(c.otherUser.id) !== id) return;
        hit = true;
        if (d.full_name) c.otherUser.name = d.full_name;
        c.otherUser.image = _chatAvatarFor(d.full_name || c.otherUser.name, d.avatar_url);
    });
    if (hit) { try { renderConvList(); } catch (_) {} }
    if (activeOtherUser && String(activeOtherUser.id) === id) {
        if (d.full_name) activeOtherUser.name = d.full_name;
        activeOtherUser.image = _chatAvatarFor(activeOtherUser.name, d.avatar_url);
        const av = document.getElementById('chatHeaderAvatar'); if (av) av.src = activeOtherUser.image;
        const nm = document.getElementById('chatHeaderName'); if (nm) nm.textContent = activeOtherUser.name;
    }
});

function refreshOnlineUI() {
    renderConvList();
    if (activeOtherUser) updateHeaderStatus();
}

// ===== LAST SEEN (write only on disconnect/idle/background) =====
function writeLastSeen() {
    if (!currentUser) return;
    chatUpdate('profiles', `id=eq.${currentUser.id}`, { last_seen: new Date().toISOString() });
}

function setupLastSeenEvents() {
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            writeLastSeen();
        } else {
            resetInactivityTimer();
            if (presenceChannel) {
                presenceChannel.track({ user_id: currentUser.id, online_at: new Date().toISOString() });
            }
        }
    });

    window.addEventListener('beforeunload', writeLastSeen);

    window.addEventListener('pagehide', writeLastSeen);

    ['mousemove', 'keydown', 'touchstart', 'scroll'].forEach(evt => {
        document.addEventListener(evt, resetInactivityTimer, { passive: true });
    });

    resetInactivityTimer();
}

function resetInactivityTimer() {
    clearTimeout(inactivityTimer);
    inactivityTimer = setTimeout(() => {
        writeLastSeen();
        if (presenceChannel) presenceChannel.untrack();
    }, INACTIVITY_TIMEOUT);
}

// ===== LOAD CONVERSATIONS =====
async function loadConversations() {
    let myParts = await chatGet('conversation_participants', `select=conversation_id,deleted_at&user_id=eq.${currentUser.id}`);
    if (myParts && myParts.code) {
        myParts = await chatGet('conversation_participants', `select=conversation_id&user_id=eq.${currentUser.id}`);
    }
    if (!myParts.length) { _myConvIds = new Set(); conversations = []; renderConvList(); return; }

    const deletedMap = {};
    myParts.forEach(p => { if (p.deleted_at) deletedMap[p.conversation_id] = p.deleted_at; });

    const ids = myParts.map(p => p.conversation_id);
    _myConvIds = new Set(ids);
    const idStr = ids.map(id => `"${id}"`).join(',');

    const [allParts, profiles_raw, msgs, unread] = await Promise.all([
        chatGet('conversation_participants', `select=conversation_id,user_id&conversation_id=in.(${idStr})`),
        (async () => {
            const otherIds = [];
            const tempParts = await chatGet('conversation_participants', `select=conversation_id,user_id&conversation_id=in.(${idStr})`);
            tempParts.forEach(p => { if (p.user_id !== currentUser.id && !otherIds.includes(p.user_id)) otherIds.push(p.user_id); });
            if (!otherIds.length) return [];
            return chatGet('profiles', `select=id,full_name,avatar_url,job_title,last_seen,show_active_status&id=in.(${otherIds.map(i => `"${i}"`).join(',')})`);
        })(),
        chatGet('messages', `select=*&conversation_id=in.(${idStr})&order=created_at.desc`),
        chatGet('messages', `select=conversation_id&conversation_id=in.(${idStr})&sender_id=neq.${currentUser.id}&is_read=eq.false`)
    ]);

    const profileMap = {};
    profiles_raw.forEach(p => profileMap[p.id] = p);

    const unreadMap = {};
    unread.forEach(m => { unreadMap[m.conversation_id] = (unreadMap[m.conversation_id] || 0) + 1; });

    const lastMsgMap = {};
    msgs.forEach(m => { if (!lastMsgMap[m.conversation_id]) lastMsgMap[m.conversation_id] = m; });

    // Index visible text messages per conversation so search can match message content.
    msgTextByConv = {};
    msgs.forEach(m => {
        if (m.is_unsent) return;
        if (m.message_type !== 'TEXT') return;
        const text = m.message_text || '';
        if (!text || text.startsWith('__LISTING_REF__')) return;
        const cutoff = deletedMap[m.conversation_id];
        if (cutoff && new Date(m.created_at) <= new Date(cutoff)) return;
        (msgTextByConv[m.conversation_id] = msgTextByConv[m.conversation_id] || []).push({ text, created_at: m.created_at });
    });

    conversations = ids.map(cid => {
        const other = allParts.find(p => p.conversation_id === cid && p.user_id !== currentUser.id);
        const prof = other ? profileMap[other.user_id] : null;
        if (!prof) return null;

        const lm = lastMsgMap[cid] || null;
        const deletedAt = deletedMap[cid];
        if (deletedAt && (!lm || new Date(lm.created_at) <= new Date(deletedAt))) return null;

        return {
            id: cid,
            otherUser: {
                id: prof.id,
                name: prof.full_name || 'Unknown',
                image: _chatAvatarFor(prof.full_name, prof.avatar_url),
                job: _chatValidPosition(prof.job_title),
                last_seen: prof.last_seen,
                show_active_status: prof.show_active_status !== false
            },
            lastMessage: lm,
            unreadCount: unreadMap[cid] || 0
        };
    }).filter(Boolean);

    conversations.sort((a, b) => {
        const ta = a.lastMessage ? new Date(a.lastMessage.created_at).getTime() : 0;
        const tb = b.lastMessage ? new Date(b.lastMessage.created_at).getTime() : 0;
        return tb - ta;
    });

    renderConvList();
}

// ===== RENDER CONVERSATION LIST =====
// Builds one conversation row's markup — the swipe-actions panel underneath
// plus the visible item on top. Shared by the full-list render below and by
// _updateConvRow's single-row surgical update, so both stay in sync by
// construction instead of two copies of the same template drifting apart.
// One-line description of a message for the conversation list / peek preview.
// A photo reads as a sentence ("You sent a photo" / "Sent a photo") — never its
// filename. Returns { text, self } where self means the text already names the
// sender, so the caller must not add its own "You: " prefix.
function _msgPreviewText(m, own) {
    const type = (m.message_type || 'TEXT').toUpperCase();
    if (type === 'IMAGE') return { text: own ? 'You sent a photo' : 'Sent a photo', self: true };
    if (type === 'TEXT') return { text: m.message_text || '', self: false };
    return { text: `📎 ${m.file_name || m.message_type}`, self: false };
}

function _convRowHtml(c, matchMsg, lf) {
    const pinned = _getConvFlagSet('pinned');
    const muted = _getConvFlagSet('muted');
    const archived = _getConvFlagSet('archived');
    const manualUnread = _getConvFlagSet('manualUnread');

    const isMuted = muted.has(c.id);
    const isPinned = pinned.has(c.id);
    const isArchived = archived.has(c.id);
    // Muting suppresses the unread treatment entirely (no bold, no badge, no
    // dot) even if there are genuinely unread messages underneath.
    const isUnread = !isMuted && (c.unreadCount > 0 || manualUnread.has(c.id));

    const active = c.id === activeConversationId ? ' active' : '';
    const unreadCls = isUnread ? ' unread' : '';
    const online = (_isSupportUser(c.otherUser) || (c.otherUser.show_active_status && isUserOnline(c.otherUser.id))) ? '<div class="online-dot"></div>' : '';
    const lm = c.lastMessage;
    let preview = '';
    let previewCls = 'chat-conv-last';
    if (matchMsg) {
        preview = matchSnippet(matchMsg.text, lf);
        previewCls += ' chat-conv-match';
    } else if (lm) {
        if (lm.is_unsent) {
            preview = lm.sender_id === currentUser.id ? 'You unsent a message' : 'Message unsent';
        } else {
            const own = lm.sender_id === currentUser.id;
            const p = _msgPreviewText(lm, own);
            preview = (own && !p.self ? 'You: ' : '') + p.text;
        }
    }
    const time = lm ? fmtConvTime(lm.created_at) : '';
    const badge = (isUnread && c.unreadCount > 0) ? `<span class="chat-unread-badge">${c.unreadCount > 99 ? '99+' : c.unreadCount}</span>` : (isUnread ? '<span class="chat-unread-badge">•</span>' : '');
    const pinIcon = isPinned ? '<i class="fas fa-thumbtack chat-conv-pin-icon"></i>' : '';
    const muteIcon = isMuted ? '<i class="fas fa-bell-slash chat-conv-mute-icon"></i>' : '';
    const name = esc(c.otherUser.name);

    return `<div class="chat-conv-row" data-conv-id="${c.id}" role="listitem">
        <!-- Short swipe/drag reveal: a single ••• button opening the
             chat-conv-more-menu contextual menu below. Identical on desktop
             (mouse drag) and mobile (finger swipe) — same panel, same
             threshold, same menu; only the input method differs. -->
        <div class="chat-conv-swipe-reveal" aria-hidden="true">
            <button type="button" class="chat-conv-swipe-more-btn" data-conv-action="more-menu" tabindex="-1" aria-label="Conversation actions"><i class="fas fa-ellipsis-h"></i></button>
        </div>
        <div class="chat-conv-item${active}${unreadCls}" data-conv-id="${c.id}" tabindex="0" role="button" aria-label="Conversation with ${name}${isUnread ? ', unread' : ''}">
            <div class="chat-conv-avatar chat-clickable-avatar" data-conv-action="profile" title="View Profile"><img src="${c.otherUser.image}" alt="">${online}</div>
            <div class="chat-conv-info">
                <div class="chat-conv-name">${pinIcon}${muteIcon}${name}</div>
                <div class="${previewCls}">${esc(preview.length > 44 ? preview.slice(0, 44) + '…' : preview)}</div>
            </div>
            <div class="chat-conv-meta">
                <span class="chat-conv-time">${time}</span>
                ${badge}
            </div>
            <button type="button" class="chat-conv-kbd-trigger" data-conv-action="kbd-menu" aria-label="Conversation actions"><i class="fas fa-ellipsis"></i></button>
        </div>
    </div>`;
}

function renderConvList(filter) {
    const list = document.getElementById('chatConvList');
    const lf = (filter || '').toLowerCase().trim();
    const pinned = _getConvFlagSet('pinned');
    const archived = _getConvFlagSet('archived');

    // Archived = hidden from the inbox, NOT deleted — so it must stay findable.
    // Archived view: only archived. Normal inbox with NO search term: hide
    // archived. Normal inbox WHILE SEARCHING: include archived too, so a person
    // you archived still shows up in results (opening them keeps them archived;
    // only sending a message un-archives — see sendMessage).
    const base = conversations.filter(c => {
        if (window.RMBR && RMBR.isBlocked(c.otherUser && c.otherUser.id, c.otherUser && c.otherUser.name)) return false;
        if (_showingArchived) return archived.has(c.id);
        if (lf) return true;                 // searching the inbox → include archived
        return !archived.has(c.id);          // normal inbox → hide archived
    });

    // When searching, match on the person's name OR on any message content in the
    // conversation. If a message matched (but the name didn't), surface that message
    // as the preview so the user sees why the chat came up.
    let items = base;
    if (lf) {
        items = [];
        base.forEach(c => {
            const nameHit = c.otherUser.name.toLowerCase().includes(lf);
            let msgHit = null;
            const msgs = msgTextByConv[c.id] || [];
            for (const m of msgs) {
                if (m.text.toLowerCase().includes(lf)) { msgHit = m; break; }
            }
            if (nameHit || msgHit) items.push({ conv: c, matchMsg: (!nameHit && msgHit) ? msgHit : null });
        });
    } else {
        items = base.map(c => ({ conv: c, matchMsg: null }));
    }

    // Pinned conversations always float to the top, above unpinned ones;
    // recency order (from loadConversations' sort) is preserved within each group.
    items = [...items].sort((a, b) => (pinned.has(b.conv.id) ? 1 : 0) - (pinned.has(a.conv.id) ? 1 : 0));

    _openSwipeConvId = null; // the DOM is being fully rebuilt — nothing can stay "open"
    _closeConvMoreMenu();    // and a floating ••• menu must not survive the rebuild either

    if (!items.length) {
        list.innerHTML = lf
            ? `<div class="chat-conv-empty"><i class="fas fa-search" style="font-size:28px;color:var(--chat-border);margin-bottom:8px;display:block;"></i>No results</div>`
            : _showingArchived
                ? `<div class="chat-conv-empty"><i class="fas fa-box-archive" style="font-size:32px;color:var(--chat-border);margin-bottom:8px;display:block;"></i>No archived chats</div>`
                : `<div class="chat-conv-empty"><i class="fas fa-comments" style="font-size:32px;color:var(--chat-border);margin-bottom:8px;display:block;"></i>No conversations yet</div>`;
        return;
    }

    list.innerHTML = items.map(({ conv: c, matchMsg }) => _convRowHtml(c, matchMsg, lf)).join('');
}

// Surgical single-row update — used after pin/mute/mark-unread so the rest
// of the (possibly long) conversation list never has to be re-parsed from
// HTML just because one row's icon or badge changed. Pin is the one flag
// that can also change ORDER; _resortConvRows handles that by moving the
// already-rendered DOM nodes (cheap — no HTML regeneration for any other
// row) rather than re-rendering the whole list.
function _updateConvRow(convId) {
    const conv = conversations.find(c => c.id === convId);
    const oldRow = document.querySelector(`.chat-conv-row[data-conv-id="${convId}"]`);
    if (!conv || !oldRow) return;

    const lf = (document.getElementById('chatConvSearch')?.value || '').toLowerCase().trim();
    let matchMsg = null;
    if (lf && !conv.otherUser.name.toLowerCase().includes(lf)) {
        const msgs = msgTextByConv[conv.id] || [];
        matchMsg = msgs.find(m => m.text.toLowerCase().includes(lf)) || null;
    }

    const tmp = document.createElement('div');
    tmp.innerHTML = _convRowHtml(conv, matchMsg, lf);
    oldRow.replaceWith(tmp.firstElementChild);
    _resortConvRows();
}

function _resortConvRows() {
    const list = document.getElementById('chatConvList');
    const pinned = _getConvFlagSet('pinned');
    const rows = [...list.children].filter(el => el.classList.contains('chat-conv-row'));
    if (!rows.length) return;
    // Array.prototype.sort is stable (guaranteed since ES2019), so rows with
    // equal pinned-status keep their existing relative order.
    const sorted = [...rows].sort((a, b) => (pinned.has(b.dataset.convId) ? 1 : 0) - (pinned.has(a.dataset.convId) ? 1 : 0));
    sorted.forEach(el => list.appendChild(el)); // re-appending an already-attached node MOVES it, doesn't duplicate
}

// Return a snippet of text centered on the search hit, prefixed with a chat glyph.
function matchSnippet(text, q) {
    const idx = text.toLowerCase().indexOf(q);
    if (idx < 0) return '💬 ' + text;
    const start = Math.max(0, idx - 12);
    const prefix = start > 0 ? '…' : '';
    return '💬 ' + prefix + text.slice(start);
}

function searchConversations(v) {
    document.getElementById('chatConvSearchClear').style.display = v ? 'block' : 'none';
    renderConvList(v);
}
function clearConvSearch() {
    document.getElementById('chatConvSearch').value = '';
    document.getElementById('chatConvSearchClear').style.display = 'none';
    renderConvList();
}

// ===== SCROLL HELPERS =====
// Is the message list scrolled to (near) the bottom? Used so an incoming message
// only auto-scrolls when the user is already at the latest — never yanking them
// down while they're reading older messages.
function _chatNearBottom(container, px) {
    if (!container) return true;
    return (container.scrollHeight - container.scrollTop - container.clientHeight) <= (px == null ? 140 : px);
}
// Robustly pin the message list to the bottom. Doing it once synchronously isn't
// enough: the list is measured before layout settles and before image/attachment
// bubbles load, so scrollHeight is too small and we land above the latest message.
// Re-assert across a few frames, and again as each image finishes loading.
function _chatScrollBottom(container, watchImages) {
    if (!container) return;
    const go = () => { container.scrollTop = container.scrollHeight; };
    go();
    requestAnimationFrame(go);
    requestAnimationFrame(() => requestAnimationFrame(go));
    setTimeout(go, 80);
    setTimeout(go, 250);
    if (watchImages) {
        container.querySelectorAll('img').forEach((img) => {
            if (!img.complete) img.addEventListener('load', go, { once: true });
        });
    }
}

// ===== OPEN CONVERSATION =====
async function openConversation(convId) {
    const conv = conversations.find(c => c.id === convId);
    if (!conv) return;

    _closeConvMoreMenu(); // never let a row's ••• menu carry over to another chat
    _closeSwipePanel();
    unsubMessages();

    // Clear typing indicator from previous conversation
    clearTimeout(typingTimeout);
    const typingEl = document.getElementById('chatTypingIndicator');
    if (typingEl) { typingEl.classList.remove('active'); typingEl.innerHTML = ''; }

    activeConversationId = convId;
    activeOtherUser = conv.otherUser;
    _clearConvFlag('manualUnread', convId); // opening it always clears a manual "mark as unread"

    document.getElementById('chatEmptyState').style.display = 'none';
    document.getElementById('chatActiveConv').style.display = 'flex';
    document.getElementById('chatHeaderAvatar').src = activeOtherUser.image;
    document.getElementById('chatHeaderName').textContent = activeOtherUser.name;
    // Support is a service account — no profile page, so drop the clickable affordance.
    const _hdrBtn = document.getElementById('chatHeaderAvatarBtn');
    if (_hdrBtn) _hdrBtn.classList.toggle('no-profile', _isSupportUser(activeOtherUser));
    // Reset support-ticket UI; load it (ticket #, Online/Offline, read-only) if this
    // is a Realmate Support conversation.
    _activeSupportTicket = null; _unsubSupportTicket();
    _applySupportComposerLock();
    if (_isSupportUser(activeOtherUser)) _loadSupportTicket(convId);
    updateHeaderStatus();

    if (window.innerWidth <= 768) {
        document.getElementById('chatSidebar').classList.add('hidden');
        document.getElementById('chatMain').classList.add('active');
    }

    renderConvList();

    const container = document.getElementById('chatMessages');
    container.innerHTML = '';

    let msgs = await chatGet('messages', `select=*&conversation_id=eq.${convId}&order=created_at.asc`);
    // A chat I deleted and reopened via startConversation: only what came after.
    if (conv.deletedAt) msgs = msgs.filter(m => new Date(m.created_at) > new Date(conv.deletedAt));

    if (activeConversationId !== convId) return;

    if (!msgs.length) {
        container.insertAdjacentHTML('beforeend', '<div style="text-align:center;padding:40px;color:var(--chat-sub);font-size:13px;">No messages yet. Say hello! 👋</div>');
    } else {
        let lastDate = '';
        msgs.forEach(m => {
            const d = new Date(m.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
            if (d !== lastDate) { lastDate = d; addDateSep(container, d); }
            addMsgBubble(container, m);
        });
        // Open at the LATEST message. Robust against late-loading images/reflow so
        // the user never has to scroll down to see the newest chat.
        _chatScrollBottom(container, true);
    }

    markRead(convId);
    subscribeMessages(convId);
    subscribeTyping(convId);
}

async function openConversationWithUser(userId) {
    const existing = conversations.find(c => c.otherUser && c.otherUser.id === userId);
    if (existing) { await openConversation(existing.id); return; }
    await startConversation(userId);
}

function backToConvList() {
    _returnToShellBack = false;   // reached the list → resume normal in-chat back
    unsubMessages();
    activeConversationId = null;
    activeOtherUser = null;
    document.getElementById('chatSidebar').classList.remove('hidden');
    document.getElementById('chatMain').classList.remove('active');
    document.getElementById('chatActiveConv').style.display = 'none';
    document.getElementById('chatEmptyState').style.display = 'flex';
    document.getElementById('chatMessages').innerHTML = '';
    renderConvList();
}

// Header back arrow (mobile). If this conversation was opened directly from
// outside Chat (e.g. a profile's Message button), a real previous page
// exists in browser history, so Back should leave Chat and return there —
// matching native app behavior. Otherwise (opened by tapping a conversation
// in the in-page list), Back just returns to that list. If there's no real
// history to go back to, fall back to the conversation list rather than a
// hardcoded page.
function handleChatBack() {
    // Opened straight from the Portal "Send Message": Back returns to that exact
    // Portal post via the app shell (which restores the post + scroll), rather
    // than the conversation list the user never came from.
    if (_returnToShellBack && activeConversationId) {
        _returnToShellBack = false;
        try {
            if (window.self !== window.top && window.parent && typeof window.parent.rmBack === 'function') {
                window.parent.rmBack(); return;
            }
        } catch (e) {}
    }
    if (_chatOpenedExternally && window.history.length > 1) {
        window.history.back();
    } else {
        backToConvList();
    }
}

function updateHeaderStatus() {
    const el = document.getElementById('chatHeaderStatus');
    if (!activeOtherUser) return;

    if (_isSupportUser(activeOtherUser)) {
        const t = _activeSupportTicket;
        const num = (t && t.number) ? ` · Ticket No. ${t.number}` : '';
        el.innerHTML = (t && t.status === 'resolved')
            ? `<span class="status-offline">● Offline</span>${num}`
            : `<span class="status-online">● Online</span>${num}`;
        return;
    }

    if (!activeOtherUser.show_active_status) {
        el.textContent = '';
        return;
    }

    if (isUserOnline(activeOtherUser.id)) {
        el.innerHTML = '<span class="status-online">● Online</span>';
    } else if (activeOtherUser.last_seen) {
        el.textContent = `Last seen ${fmtLastSeen(activeOtherUser.last_seen)}`;
    } else {
        el.textContent = 'Offline';
    }
}

// ===== DOM HELPERS =====
function addDateSep(container, text) {
    const div = document.createElement('div');
    div.className = 'chat-date-sep';
    div.innerHTML = `<span>${text}</span>`;
    container.appendChild(div);
}

function renderListingRefCard(container, ref) {
    const { extractLocations } = window;
    const locs = typeof extractLocations === 'function' ? extractLocations(ref.content || '') : [];
    const locText = locs.length ? locs.join(', ') : '';
    const priceMatch = (ref.content || '').match(/(\d+\.?\d*)\s*[Mm](?:illion)?/);
    const price = priceMatch ? `₱${parseFloat(priceMatch[1])}M` : '';

    const catColors = {
        'FOR SALE': '#16a34a', 'FOR RENT': '#2563eb', 'FOR LEASE': '#7c3aed',
        'WILLING TO BUY': '#b45309', 'WILLING TO RENT': '#0e7490', 'WILLING TO LEASE': '#be185d'
    };
    const catColor = catColors[ref.category] || '#64748b';

    const card = document.createElement('div');
    card.className = 'chat-listing-ref';
    card.innerHTML = `
        <div class="clr-label"><i class="fas fa-handshake"></i> Offer Reference</div>
        <div class="clr-body">
            ${ref.img ? `<img class="clr-img" src="${ref.img}" onerror="this.style.display='none'">` : ''}
            <div class="clr-info">
                ${ref.category ? `<span class="clr-cat" style="color:${catColor};border-color:${catColor}20;background:${catColor}10">${ref.category}</span>` : ''}
                ${locText ? `<div class="clr-loc"><i class="fas fa-map-marker-alt"></i>${locText}</div>` : ''}
                ${price    ? `<div class="clr-price">${price}</div>` : ''}
            </div>
        </div>
        <a class="clr-view-btn" href="listing-detail.html?id=${ref.id}" onclick="event.stopPropagation()">
            View Listing <i class="fas fa-arrow-right"></i>
        </a>
    `;
    container.appendChild(card);
}

// ── Offer card ─────────────────────────────────────────────────────────────
// An offer message (__LISTING_REF__{json}) carries the EXACT listing the offer
// is about: its id plus a snapshot of that listing taken when the offer was
// sent (category, post text, cover image; newer offers also the owner). Both
// people in the chat render the same snapshot, so both see the same listing,
// and View listing opens that id. The details are read from the listing's own
// text with the shared engine (RM_MATCH) — nothing is guessed or made up; a
// field the post doesn't state is simply left out. Everything from the message
// is escaped: any member can send a message that starts with __LISTING_REF__.
const OFFER_CAT_TONE = {
    'FOR SALE': 'sale', 'FOR RENT': 'rent', 'FOR LEASE': 'lease',
    'WILLING TO BUY': 'wbuy', 'WILLING TO RENT': 'wrent', 'WILLING TO LEASE': 'wlease'
};
function _offerPeso(n) { return '₱' + Math.round(n).toLocaleString('en-US'); }
function offerRefSummary(ref) {
    const content = String(ref.content || '');
    const category = String(ref.category || '').toUpperCase().trim();
    const M = window.RM_MATCH;
    let p = null;
    try { if (M && M.parseListing) p = M.parseListing({ id: ref.id, category: category, content: content }); } catch (e) {}
    p = p || {};
    // Title: unit + property type as stated, plus a project only when it is a
    // known development (the parser's free-text guesses are not shown).
    const typeM = content.match(/\b(condo(?:minium)?|townhouse|house and lot|house|lot only|lot|office|penthouse|loft|warehouse|commercial space|retail space)\b/i);
    const propType = typeM ? typeM[1].replace(/^condominium$/i, 'condo') : '';
    let project = '';
    try { project = (M && M.extractProject && M.extractProject(content)) || ''; } catch (e) {}
    const unitPart = [p.unit || '', propType ? propType.charAt(0).toUpperCase() + propType.slice(1).toLowerCase() : ''].filter(Boolean).join(' ');
    let title = [unitPart, project].filter(Boolean).join(' · ');
    if (!title) {
        const first = content.split('\n').map(s => s.trim()).find(s => s && s.toUpperCase() !== category) || '';
        title = first.length > 60 ? first.slice(0, 57) + '…' : first;
    }
    const location = (p.locations || []).slice(0, 3).join(' · ');
    const area = content.match(/(\d[\d,.]*)\s*(?:-|–|to)\s*(\d[\d,.]*)\s*(?:sqm|sq\.?\s*m\b|square met)/i)
        || content.match(/(\d[\d,.]*)\s*(?:sqm|sq\.?\s*m\b|square met)/i);
    const size = area ? (area[2] ? `${area[1]}–${area[2]} sqm` : `${area[1]} sqm`) : '';
    // Price / budget, with "/ month" only when the post or the listing says so.
    const isWanted = category.startsWith('WILLING');
    const b = p.budget || {};
    let amount = '';
    if (b.min && b.max && b.max > b.min) amount = `${_offerPeso(b.min)} – ${_offerPeso(b.max)}`;
    else if (p.price || b.max) amount = _offerPeso(p.price || b.max);
    const monthly = /month|monthly|\/\s*mo\b/i.test(ref.price_period || '') || /(?:\/|per|a|every)\s*(?:month|mo\b)|monthly/i.test(content);
    return {
        category, tone: OFFER_CAT_TONE[category] || 'other', title, location, size,
        priceLabel: amount ? (isWanted ? 'Budget' : 'Asking') : '',
        price: amount ? amount + (monthly ? ' / month' : '') : ''
    };
}
function offerRefCardHtml(ref, isOwn) {
    const s = offerRefSummary(ref);
    // Whose listing is it? Newer offers record the owner; for older ones the
    // offer was always sent TO the owner, so the receiving side owns it.
    const mine = ref.owner_id ? String(ref.owner_id) === String(currentUser && currentUser.id) : !isOwn;
    const context = mine ? 'Offer received for your listing' : 'Your offer for this listing';
    const id = /^\d+$/.test(String(ref.id || '')) ? String(ref.id) : '';
    const img = /^https:\/\//.test(String(ref.img || '')) ? ref.img : '';
    const media = img
        ? `<img class="offer-ref-img" src="${escAttr(img)}" alt="" loading="lazy" onerror="this.parentNode.classList.add('no-img');this.remove()">`
        : '';
    return `<div class="offer-ref ${mine ? 'is-received' : 'is-sent'}">
        <div class="offer-ref-head"><i class="fas fa-handshake"></i><span>${esc(context)}</span></div>
        <div class="offer-ref-body">
            <div class="offer-ref-media tone-${s.tone}${img ? '' : ' no-img'}">${media}<i class="fas fa-building"></i></div>
            <div class="offer-ref-info">
                ${s.category ? `<span class="offer-ref-cat tone-${s.tone}">${esc(s.category)}</span>` : ''}
                ${s.title ? `<div class="offer-ref-title">${esc(s.title)}</div>` : ''}
                ${s.location ? `<div class="offer-ref-meta"><i class="fas fa-location-dot"></i>${esc(s.location)}</div>` : ''}
                ${s.size ? `<div class="offer-ref-meta"><i class="fas fa-ruler-combined"></i>${esc(s.size)}</div>` : ''}
            </div>
        </div>
        ${s.price ? `<div class="offer-ref-price"><span>${esc(s.priceLabel)}</span><strong>${esc(s.price)}</strong></div>` : ''}
        ${id ? `<a class="offer-ref-view" href="listing-detail.html?id=${id}" onclick="event.stopPropagation()">View listing <i class="fas fa-arrow-right"></i></a>` : ''}
    </div>`;
}

function addMsgBubble(container, m) {
    const isOwn = m.sender_id === currentUser.id;
    const side = isOwn ? 'own' : 'other';

    const dt = new Date(m.created_at);
    const now = new Date();
    const isToday = dt.toDateString() === now.toDateString();
    const isYesterday = new Date(now - 86400000).toDateString() === dt.toDateString();
    const timeStr = dt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    let fullTimestamp;
    if (isToday) fullTimestamp = `Today at ${timeStr}`;
    else if (isYesterday) fullTimestamp = `Yesterday at ${timeStr}`;
    else fullTimestamp = `${dt.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })} • ${timeStr}`;

    // Unsent message → tombstone. Also catch any message whose content has been
    // stripped (no text AND no file): an unsent row that — on some client/build —
    // didn't get is_unsent flagged would otherwise fall through to an empty TEXT
    // bubble, rendering the original position BLANK. Treat a content-less message
    // as unsent so the tombstone always shows and a blank bubble can never appear.
    // (LISTING_REF stores its JSON in message_text, so it always has content.)
    const _hasContent = (m.message_text && String(m.message_text).trim() !== '') || m.file_url;
    if (m.is_unsent || !_hasContent) {
        const label = isOwn ? 'You unsent a message' : 'This message was unsent';
        const html = `<div class="chat-msg-row ${side}" data-msg-id="${m.id}" onclick="toggleMsgTimestamp(this)"><div class="chat-msg-tap-ts">${fullTimestamp}</div><div><div class="chat-msg-unsent"><i class="fas fa-ban" style="margin-right:4px;font-size:11px;"></i>${label}</div></div></div>`;
        container.insertAdjacentHTML('beforeend', html);
        return;
    }

    let receipt = '';
    if (isOwn) {
        // Get HH:MM of this message
        const msgMinute = new Date(m.created_at).toISOString().slice(0, 16);
        // Hide receipts on previous own messages sharing the same minute
        container.querySelectorAll('.chat-msg-row.own').forEach(row => {
            const prev = row.querySelector('.chat-msg-receipt');
            if (prev && row.dataset.msgMinute === msgMinute) prev.style.display = 'none';
        });
        receipt = m.is_read
            ? '<span class="chat-msg-receipt"><span class="seen">✓✓</span></span>'
            : '<span class="chat-msg-receipt"><span class="delivered">✓✓</span></span>';
    }

    let bubble = '';
    const type = (m.message_type || 'TEXT').toUpperCase();
    if (type === 'LISTING_REF' || (type === 'TEXT' && (m.message_text || '').startsWith('__LISTING_REF__'))) {
        try {
            const rawText = (m.message_text || '').replace('__LISTING_REF__', '');
            bubble = offerRefCardHtml(JSON.parse(rawText || '{}'), isOwn);
        } catch { bubble = `<div class="chat-msg-bubble">📋 Offer</div>`; }
        const html = `<div class="chat-msg-row ${side}" data-msg-id="${m.id}">${bubble}</div>`;
        container.insertAdjacentHTML('beforeend', html);
        return;
    } else if (type === 'TEXT') {
        // A shared profile link (Share Profile → pasted here) shows as a compact
        // profile card for that exact account id; any other text stays a bubble.
        const pref = _profileRefFromText(m.message_text || '');
        if (pref) {
            bubble = (pref.rest ? `<div class="chat-msg-bubble chat-msg-text">${escWithLinks(pref.rest)}</div>` : '') + profileRefCardHtml(pref.id);
        } else {
            bubble = `<div class="chat-msg-bubble chat-msg-text">${escWithLinks(m.message_text || '')}</div>`;
        }
    } else if (type === 'IMAGE') {
        bubble = `<div class="chat-msg-bubble chat-msg-image-bubble"><img class="chat-msg-image" src="${m.file_url}" alt="Image" onclick="event.stopPropagation();toggleMsgTimestamp(this.closest('.chat-msg-row'));openLightbox('${m.file_url}')" loading="lazy"></div>`;
    } else if (type === 'PDF') {
        bubble = fileBubble(m, '📄', true);
    } else if (type === 'DOC' || type === 'DOCX') {
        bubble = fileBubble(m, '📝', false);
    } else if (type === 'XLS' || type === 'XLSX') {
        bubble = fileBubble(m, '📊', false);
    }

    const ctxAttr = `oncontextmenu="event.preventDefault();showCtxMenu(event,this)" data-msg-text="${esc(m.message_text || '')}" data-msg-type="${type}" data-msg-sender="${m.sender_id}"`;

    const msgMinuteAttr = isOwn ? `data-msg-minute="${new Date(m.created_at).toISOString().slice(0,16)}"` : '';
    const html = `<div class="chat-msg-row ${side}" data-msg-id="${m.id}" ${msgMinuteAttr} onclick="toggleMsgTimestamp(this)" ${ctxAttr}><div class="chat-msg-tap-ts">${fullTimestamp}</div><div>${bubble}<div class="chat-msg-meta" style="justify-content:${isOwn ? 'flex-end' : 'flex-start'}">${receipt}</div></div></div>`;

    container.insertAdjacentHTML('beforeend', html);
    if (bubble.indexOf('data-profile-ref') !== -1) _hydrateProfileRefs(container);
}

// ── Shared profile card ────────────────────────────────────────────────────
// Share Profile copies a link to dashboard.html?user_id=<id>. When that link is
// sent in a chat, both people see a compact card for THAT account id (never a
// name or username lookup). The details are read live from profiles by id, so
// the card is the same after a refresh and shows the member's current name,
// photo and admin-granted verification (profiles.verified_as via RMVerified).
const _PROFILE_LINK_RE = /(?:(?:https?|capacitor):\/\/[^\s<]*?\/)?dashboard\.html\?(?:[^\s<#]*?&)?user_id=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[^\s<]*/i;
function _profileRefFromText(text) {
    const m = _PROFILE_LINK_RE.exec(String(text || ''));
    if (!m) return null;
    const rest = (text.slice(0, m.index) + text.slice(m.index + m[0].length)).trim();
    return { id: m[1].toLowerCase(), rest };
}
function profileRefCardHtml(id) {
    return `<div class="offer-ref profile-ref" data-profile-ref="${esc(id)}" onclick="event.stopPropagation(); openSharedProfile('${esc(id)}')">
        <div class="offer-ref-head"><i class="fas fa-user"></i><span>Shared profile</span></div>
        <div class="offer-ref-body">
            <div class="profile-ref-avatar"><i class="fas fa-user"></i></div>
            <div class="offer-ref-info">
                <div class="offer-ref-title profile-ref-name">Loading…</div>
                <div class="offer-ref-meta profile-ref-user"></div>
                <div class="profile-ref-status"></div>
            </div>
        </div>
        <a class="offer-ref-view" href="dashboard.html?user_id=${esc(id)}" onclick="event.preventDefault(); event.stopPropagation(); openSharedProfile('${esc(id)}')">View Profile <i class="fas fa-arrow-right"></i></a>
    </div>`;
}
const _profileRefCache = new Map();   // id → Promise<profile|null>
function _fetchProfileRef(id) {
    if (!_profileRefCache.has(id)) {
        _profileRefCache.set(id, Promise.resolve(_chatSupa.from('profiles')
            .select('id, full_name, username, avatar_url, verified_as, professional_type')
            .eq('id', id).maybeSingle())
            .then(r => (r && r.data) || null)
            .catch(() => { _profileRefCache.delete(id); return null; }));
    }
    return _profileRefCache.get(id);
}
function _hydrateProfileRefs(root) {
    (root || document).querySelectorAll('[data-profile-ref]:not([data-hydrated])').forEach(card => {
        card.setAttribute('data-hydrated', '1');
        const id = card.getAttribute('data-profile-ref');
        _fetchProfileRef(id).then(p => {
            const nameEl = card.querySelector('.profile-ref-name');
            if (!p) { if (nameEl) nameEl.textContent = 'realmate member'; return; }
            const av = card.querySelector('.profile-ref-avatar');
            // Built with DOM APIs (never an HTML string): avatar_url is member-set.
            if (av && p.avatar_url && /^https?:\/\//i.test(p.avatar_url)) {
                const img = document.createElement('img');
                img.alt = ''; img.loading = 'lazy';
                img.onerror = () => img.remove();
                img.src = p.avatar_url;
                av.insertBefore(img, av.firstChild);
            }
            if (nameEl) nameEl.textContent = p.full_name || 'realmate member';
            const u = card.querySelector('.profile-ref-user');
            if (u) u.textContent = p.username ? '@' + p.username : '';
            const st = card.querySelector('.profile-ref-status');
            const vLabel = (p.verified_as && window.RMVerified) ? RMVerified.label(p.verified_as) : '';
            const pro = p.professional_type === 'broker' ? 'Real Estate Broker'
                : p.professional_type === 'salesperson' ? 'Real Estate Salesperson' : '';
            if (st) {
                // Shield + text in the type's colour (green salesperson, blue broker).
                if (vLabel) { st.style.color = RMVerified.color(p.verified_as); st.innerHTML = `<i class="fas fa-shield-halved"></i><span>${esc(vLabel)}</span>`; }
                else if (pro) st.innerHTML = `<span class="profile-ref-pro">${esc(pro)}</span>`;
                else st.innerHTML = '';
            }
        });
    });
}
function openSharedProfile(id) {
    if (!id) return;
    location.href = `dashboard.html?user_id=${encodeURIComponent(id)}`;
}

function fileBubble(m, icon, preview) {
    const sz = fmtSize(m.file_size || 0);
    const url = m.file_url || '';
    const name = m.file_name || 'File';
    const prevBtn = preview ? `<button onclick="window.open('${url}','_blank')">Preview</button>` : '';
    return `<div class="chat-msg-bubble"><div class="chat-msg-file"><span class="chat-msg-file-icon">${icon}</span><div class="chat-msg-file-info"><div class="chat-msg-file-name">${esc(name)}</div><div class="chat-msg-file-size">${sz}</div><div class="chat-msg-file-actions">${prevBtn}<button onclick="downloadFile('${url}','${esc(name)}')">Download</button></div></div></div></div>`;
}

// ===== SEND MESSAGE =====
// The text to send, laid out exactly as the user typed or pasted it (line
// breaks, blank lines, indentation, tabs, spaces). Only leading blank lines and
// trailing whitespace are dropped; whitespace-only input becomes ''.
function chatSendText(raw) {
    return String(raw == null ? '' : raw).replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
}

async function sendMessage() {
    if (_supportTicketClosed()) return; // closed support ticket is read-only
    // In-flight guard: every Send path (button onclick, suggested
    // reply) funnels through here, and btn.disabled is only a visual cue that a
    // second rapid tap/click can beat. This synchronous flag — set below BEFORE
    // any await — makes a duplicate call return immediately, so a file is
    // uploaded and its message created exactly once no matter how fast Send is
    // double-tapped. Reset in finally so failures still allow a retry.
    if (_sendInFlight) return;
    const input = document.getElementById('chatComposerInput');
    const text = chatSendText(input.value);
    const convId = activeConversationId;
    if (!convId || (!text && !attachedFile)) return;

    _sendInFlight = true;
    const btn = document.getElementById('chatSendBtn');
    btn.disabled = true;
    input.value = '';
    autoResizeComposer(input);

    // Sending a new message un-archives the conversation and returns it to the
    // inbox (archive = "hidden until I message again"; opening/reading/searching
    // never unarchive it). Cleared BEFORE the sends so the inbox re-render they
    // trigger (sortAndRenderConvs in doSendText/doSendFile) already places it back
    // by the new message's recency. No-op if it wasn't archived.
    try { _clearConvFlag('archived', convId); } catch (e) {}

    try {
        if (attachedFile) {
            await doSendFile(attachedFile, convId);
            removeAttachedFile();
        }
        if (text) {
            await doSendText(text, convId);
        }
        chatUpdate('conversations', `id=eq.${convId}`, { updated_at: new Date().toISOString() });
    } catch (e) {
        console.error('Send error:', e);
    } finally {
        // Always release the guard + re-enable Send, even on failure, so the user
        // can retry (the attachment is left intact when doSendFile throws — it's
        // only cleared after a successful upload above).
        _sendInFlight = false;
        btn.disabled = false;
        updateSendButton();
    }
    // Suggested-reply sends set this so we don't pop the keyboard back open.
    if (_skipComposerRefocus) { _skipComposerRefocus = false; }
    else { input.focus(); }
}

async function doSendText(text, convId) {
    const msg = await chatInsert('messages', {
        conversation_id: convId,
        sender_id: currentUser.id,
        message_type: 'TEXT',
        message_text: text,
        is_read: false
    });
    if (msg && activeConversationId === convId) {
        const container = document.getElementById('chatMessages');
        if (container.querySelector('div[style*="text-align"]')) container.innerHTML = '';
        // Guard against a double-append: the realtime INSERT echo for our own
        // message can arrive before this local append. Without this the bubble
        // was added twice (then the echo's dedup removed one), which showed as a
        // jump/bounce right after Send.
        if (!container.querySelector(`[data-msg-id="${msg.id}"]`)) {
            const d = new Date(msg.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
            const lastSep = container.querySelectorAll('.chat-date-sep');
            const lastD = lastSep.length ? lastSep[lastSep.length - 1].textContent.trim() : '';
            if (d !== lastD) addDateSep(container, d);
            addMsgBubble(container, msg);
            _chatScrollBottom(container, false);
        }
    }
    const conv = conversations.find(c => c.id === convId);
    if (conv && msg) { conv.lastMessage = msg; sortAndRenderConvs(); }
}

async function doSendFile(file, convId) {
    const ext = file.name.split('.').pop().toLowerCase();
    let messageType = ext.toUpperCase();
    let fileToUpload = file;

    if (ALLOWED_IMAGE_TYPES.includes(file.type)) {
        messageType = 'IMAGE';
        fileToUpload = await compressImage(file, { maxPx: 1200, quality: 0.82 });
    }

    const fname = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const fpath = `chat/${convId}/${fname}`;

    const upRes = await fetch(`${CHAT_URL}/storage/v1/object/chat-files/${fpath}`, {
        method: 'POST',
        headers: _chatHeaders({ 'Content-Type': file.type || 'application/octet-stream' }),
        body: fileToUpload
    });
    if (!upRes.ok) throw new Error('Upload failed');

    const fileUrl = `${CHAT_URL}/storage/v1/object/public/chat-files/${fpath}`;
    const msg = await chatInsert('messages', {
        conversation_id: convId,
        sender_id: currentUser.id,
        message_type: messageType,
        file_url: fileUrl,
        file_name: file.name,
        file_size: file.size,
        is_read: false
    });

    if (msg && activeConversationId === convId) {
        const container = document.getElementById('chatMessages');
        if (container.querySelector('div[style*="text-align"]')) container.innerHTML = '';
        if (!container.querySelector(`[data-msg-id="${msg.id}"]`)) {
            addMsgBubble(container, msg);
            _chatScrollBottom(container, true);   // image/file bubble may load late
        }
    }
    const conv = conversations.find(c => c.id === convId);
    if (conv && msg) { conv.lastMessage = msg; sortAndRenderConvs(); }
}

function sortAndRenderConvs() {
    conversations.sort((a, b) => {
        const ta = a.lastMessage ? new Date(a.lastMessage.created_at).getTime() : 0;
        const tb = b.lastMessage ? new Date(b.lastMessage.created_at).getTime() : 0;
        return tb - ta;
    });
    // A new message arriving (possibly for a totally unrelated conversation)
    // rebuilds the whole list, which would otherwise silently snap shut
    // whatever swipe panel the user currently has open — carry that state
    // across the rebuild instead of dropping it.
    const reopenId = _openSwipeConvId;
    renderConvList(document.getElementById('chatConvSearch')?.value);
    if (reopenId && conversations.some(c => c.id === reopenId)) _openSwipePanel(reopenId);
}

// ===== FILE HANDLING =====
function handleFileAttach(input) {
    const file = input.files[0];
    if (!file) return;
    input.value = '';
    const ext = file.name.split('.').pop().toLowerCase();
    const isImage = ALLOWED_IMAGE_TYPES.includes(file.type);
    const isDoc = ALLOWED_DOC_EXTENSIONS.includes(ext);
    if (!isImage && !isDoc) { showToast('Unsupported file type.', 'error'); return; }
    const max = isImage ? FILE_LIMITS['image'] : (FILE_LIMITS[ext] || 10485760);
    if (file.size > max) { showToast(`File too large. Maximum: ${fmtSize(max)}`, 'error'); return; }
    attachedFile = file;
    document.getElementById('chatFilePreviewName').textContent = `${file.name} (${fmtSize(file.size)})`;
    document.getElementById('chatFilePreview').classList.add('active');
    updateSendButton();
}

function removeAttachedFile() {
    attachedFile = null;
    document.getElementById('chatFilePreview').classList.remove('active');
    updateSendButton();
}

function downloadFile(url, name) {
    const a = document.createElement('a');
    a.href = url; a.download = name; a.target = '_blank'; a.rel = 'noopener';
    document.body.appendChild(a); a.click(); a.remove();
}

// ===== COMPOSER =====
// Return/Enter only adds a new line (the textarea's own behaviour). The ONLY way
// to send is the green Send button (and suggested replies), never the keyboard.
// Grow the composer with its text up to its CSS max-height (6 lines); past that
// it scrolls inside natively, following the caret. The text is measured in a hidden copy so the box being typed
// in is never collapsed: the old 'height = auto' step shrank it to one line on
// every keystroke, which on iPhone lost the caret after Return and the scroll
// position past the limit.
let _composerMeasure = null;
function _composerNeededHeight(el) {
    if (!_composerMeasure) {
        const m = el.cloneNode(false);
        ['id', 'oninput', 'placeholder', 'name'].forEach(a => m.removeAttribute(a));
        m.setAttribute('aria-hidden', 'true');
        m.tabIndex = -1;
        Object.assign(m.style, { position: 'absolute', visibility: 'hidden', pointerEvents: 'none',
            left: '-9999px', top: '0', height: '0', minHeight: '0', maxHeight: 'none', overflow: 'hidden' });
        el.parentNode.appendChild(m);
        _composerMeasure = m;
    }
    _composerMeasure.style.width = el.offsetWidth + 'px';
    _composerMeasure.value = el.value;
    const cs = getComputedStyle(el);
    return _composerMeasure.scrollHeight + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
}
function autoResizeComposer(el) {
    if (el.offsetWidth > 0) {
        const need = _composerNeededHeight(el);
        const max = parseFloat(getComputedStyle(el).maxHeight) || Infinity;
        const h = Math.ceil(Math.min(need, max)) + 'px';
        if (el.style.height !== h) el.style.height = h;
    }
    updateSendButton();
}
function updateSendButton() {
    const inp = document.getElementById('chatComposerInput');
    document.getElementById('chatSendBtn').disabled = !inp.value.trim() && !attachedFile;
}

// ===== TYPING =====
function handleTyping() {
    if (!activeConversationId || !typingChannel) return;
    typingChannel.send({ type: 'broadcast', event: 'typing', payload: { user_id: currentUser.id, name: currentUser.name } });
}

function subscribeTyping(convId) {
    typingChannel = _chatSupa.channel(`typing:${convId}`);
    typingChannel.on('broadcast', { event: 'typing' }, ({ payload }) => {
        if (payload.user_id === currentUser.id || activeConversationId !== convId) return;
        const el = document.getElementById('chatTypingIndicator');
        el.innerHTML = `${esc(payload.name)} is typing<span class="typing-dots"><span></span><span></span><span></span></span>`;
        el.classList.add('active');
        clearTimeout(typingTimeout);
        typingTimeout = setTimeout(() => el.classList.remove('active'), 3000);
    }).subscribe();
}

// ===== READ RECEIPTS =====
async function markRead(convId) {
    const filter = `conversation_id=eq.${convId}&sender_id=neq.${currentUser.id}&is_read=eq.false`;
    // Only is_read: messages has no read_at column (its migration was never
    // run) and nothing reads it, so sending it only produced a 400 before a
    // retry. chatUpdate still logs any failure of this write.
    await chatUpdate('messages', filter, { is_read: true });
    const conv = conversations.find(c => c.id === convId);
    if (conv) { conv.unreadCount = 0; renderConvList(); }
    _notifyChatRead(); // clear the nav badge instantly (don't wait for realtime)
}

// Tell notif-badge (this window AND the app-shell parent) that a chat was just
// read, so the red Chat badge refreshes immediately instead of after the
// realtime round-trip + debounce. The write above has already committed, so the
// recount it triggers sees the messages as read.
function _notifyChatRead() {
    try { window.dispatchEvent(new CustomEvent('rm-chat-read')); } catch (e) {}
    try { if (window.parent && window.parent !== window) window.parent.postMessage({ type: 'rm-chat-read' }, '*'); } catch (e) {}
}

// ===== REALTIME =====
function subscribeMessages(convId) {
    messagesChannel = _chatSupa.channel(`msgs:${convId}`)
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages', filter: `conversation_id=eq.${convId}` },
            (payload) => {
                if (activeConversationId !== convId) return;
                const m = payload.new;
                if (document.querySelector(`[data-msg-id="${m.id}"]`)) return;
                const container = document.getElementById('chatMessages');
                if (container.querySelector('div[style*="text-align"]')) container.innerHTML = '';
                // Keep the view pinned to the latest ONLY if the user is already at
                // the bottom (or it's their own message) — don't yank them down while
                // they're scrolled up reading older messages. (Capture before append.)
                const _stick = _chatNearBottom(container) || m.sender_id === currentUser.id;
                addMsgBubble(container, m);
                if (_stick) _chatScrollBottom(container, true);
                if (m.sender_id !== currentUser.id) markRead(convId);
                const conv = conversations.find(c => c.id === convId);
                if (conv) { conv.lastMessage = m; sortAndRenderConvs(); }
            })
        .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'messages', filter: `conversation_id=eq.${convId}` },
            (payload) => {
                const m = payload.new;
                if (m.is_unsent) {
                    const row = document.querySelector(`[data-msg-id="${m.id}"]`);
                    if (row) {
                        const isOwn = m.sender_id === currentUser.id;
                        const label = isOwn ? 'You unsent a message' : 'This message was unsent';
                        const inner = row.querySelector('div:nth-child(2)');
                        if (inner) inner.innerHTML = `<div class="chat-msg-unsent"><i class="fas fa-ban" style="margin-right:4px;font-size:11px;"></i>${label}</div>`;
                        row.removeAttribute('oncontextmenu');
                    }
                    const conv = conversations.find(c => c.id === convId);
                    if (conv) { conv.lastMessage = m; sortAndRenderConvs(); }
                    return;
                }
                if (m.sender_id === currentUser.id && m.is_read) {
                    const el = document.querySelector(`[data-msg-id="${m.id}"] .chat-msg-receipt`);
                    if (el) el.innerHTML = '<span class="seen">✓✓</span>';
                }
            })
        .subscribe();
}

function unsubMessages() {
    if (messagesChannel) { _chatSupa.removeChannel(messagesChannel); messagesChannel = null; }
    if (typingChannel) { _chatSupa.removeChannel(typingChannel); typingChannel = null; }
}

function setupRealtimeConversations() {
    convChannel = _chatSupa.channel('conv-list')
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'conversation_participants', filter: `user_id=eq.${currentUser.id}` },
            () => loadConversations())
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' },
            (payload) => {
                const m = payload.new;
                if (m.sender_id === currentUser.id) return;
                if (m.conversation_id === activeConversationId) return;
                const conv = conversations.find(c => c.id === m.conversation_id);
                if (conv) {
                    conv.unreadCount = (conv.unreadCount || 0) + 1;
                    conv.lastMessage = m;
                    sortAndRenderConvs();
                } else if (_myConvIds.has(m.conversation_id)) {
                    // A new message arrived in a conversation that's mine but
                    // isn't currently in the list — i.e. one I soft-deleted from
                    // my inbox. A reply resurfaces it (a deleted chat with a
                    // message newer than its deleted_at is no longer hidden by
                    // loadConversations), so rebuild to bring it back.
                    loadConversations();
                }
            })
        // Cross-device sync: if messages get marked read elsewhere (another
        // tab/device, or this same conversation open there), that write's
        // UPDATE event reaches every subscribed client. Each row flipping
        // is_read fires its own event, so decrementing by 1 per event
        // (rather than re-fetching a fresh count) stays accurate even for
        // a bulk "mark all read" affecting many rows at once.
        .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'messages' },
            (payload) => {
                const m = payload.new;
                if (m.sender_id === currentUser.id) return;
                if (!m.is_read) return;
                if (m.conversation_id === activeConversationId) return;
                const conv = conversations.find(c => c.id === m.conversation_id);
                if (conv && conv.unreadCount > 0) {
                    conv.unreadCount -= 1;
                    renderConvList();
                }
            })
        .subscribe();
}

// ===== NEW CHAT =====
function openNewChatModal() {
    document.getElementById('chatNewModal').classList.add('active');
    document.getElementById('chatNewModalSearch').value = '';
    document.getElementById('chatNewModalSearch').focus();
    loadAllUsers();
}

function closeNewChatModal(e) {
    if (e && e.target !== e.currentTarget) return;
    document.getElementById('chatNewModal').classList.remove('active');
}

async function loadAllUsers(filter) {
    const list = document.getElementById('chatNewModalList');
    list.innerHTML = '<div style="text-align:center;padding:20px;color:var(--chat-sub);"><i class="fas fa-spinner fa-spin"></i></div>';
    let q = `select=id,full_name,avatar_url,job_title&id=neq.${currentUser.id}&limit=50`;
    if (filter) q += `&full_name=ilike.*${encodeURIComponent(filter)}*`;
    const users = await chatGet('profiles', q);
    if (!users.length) { list.innerHTML = '<div style="text-align:center;padding:20px;color:var(--chat-sub);font-size:13px;">No users found</div>'; return; }
    list.innerHTML = users.map(u => `
        <div class="chat-new-modal-user" onclick="startConversation('${u.id}')">
            <img src="${_chatAvatarFor(u.full_name, u.avatar_url)}" alt="">
            <div class="chat-new-modal-user-info"><h4>${esc(u.full_name || 'Unknown')}</h4></div>
        </div>`).join('');
}

function searchNewChatUsers(v) {
    clearTimeout(searchNewChatUsers._t);
    searchNewChatUsers._t = setTimeout(() => loadAllUsers(v), 300);
}

// The ONE place a chat is created. Before creating, it asks the SERVER whether
// a one-to-one chat with this person already exists — the local list is not
// enough: it leaves out chats you deleted (until a newer message arrives) and
// chats whose profile fetch failed, and creating from it made a SECOND chat
// with the same person (2026-12-11, staging Eris ↔ Reychan). If the server
// can't be asked, nothing is created. One start per person at a time.
const _chatStarting = {};
async function _chatStrictGet(table, query) {
    try {
        const r = await fetch(`${CHAT_URL}/rest/v1/${table}?${query}`, { headers: _chatHeaders() });
        if (!r.ok) return null;
        const d = await r.json();
        return Array.isArray(d) ? d : null;
    } catch (e) { return null; }
}
// Picks the existing one-to-one chat between me and otherId from participant
// rows: my rows (conversation_id, deleted_at) and every row of those chats.
// Exactly two members, me and them. Prefers one the list already shows, then
// one I haven't deleted, then the newest. Returns { id, deletedAt } or null.
function _chatFindOneToOne(myRows, allRows, meId, otherId, listedIds) {
    const members = {};
    (allRows || []).forEach(p => { (members[p.conversation_id] = members[p.conversation_id] || new Set()).add(p.user_id); });
    const found = (myRows || []).filter(r => {
        const m = members[r.conversation_id];
        return m && m.size === 2 && m.has(meId) && m.has(otherId);
    });
    if (!found.length) return null;
    const rank = r => (listedIds && listedIds.has(r.conversation_id) ? 2 : 0) + (r.deleted_at ? 0 : 1);
    found.sort((a, b) => rank(b) - rank(a));
    return { id: found[0].conversation_id, deletedAt: found[0].deleted_at || null };
}

async function startConversation(userId) {
    const existing = conversations.find(c => c.otherUser && c.otherUser.id === userId);
    if (existing) { closeNewChatModal(); await openConversation(existing.id); return; }
    if (_chatStarting[userId]) return;
    _chatStarting[userId] = true;
    try {
        const myRows = await _chatStrictGet('conversation_participants', `select=conversation_id,deleted_at&user_id=eq.${currentUser.id}`);
        if (!myRows) { showToast('Could not open the chat. Please try again.', 'error'); return; }
        let found = null;
        if (myRows.length) {
            const idStr = myRows.map(r => `"${r.conversation_id}"`).join(',');
            const allRows = await _chatStrictGet('conversation_participants', `select=conversation_id,user_id&conversation_id=in.(${idStr})`);
            if (!allRows) { showToast('Could not open the chat. Please try again.', 'error'); return; }
            found = _chatFindOneToOne(myRows, allRows, currentUser.id, userId, new Set(conversations.map(c => c.id)));
        }
        if (found) {
            closeNewChatModal();
            await loadConversations();
            if (!conversations.some(c => c.id === found.id)) {
                // Deleted on my side (no newer message yet): open the SAME chat,
                // showing only messages after my delete.
                const profs = await _chatStrictGet('profiles', `select=id,full_name,avatar_url,job_title,last_seen,show_active_status&id=eq.${userId}`);
                const prof = profs && profs[0];
                if (!prof) { showToast('Could not open the chat. Please try again.', 'error'); return; }
                conversations.unshift({
                    id: found.id,
                    otherUser: {
                        id: prof.id,
                        name: prof.full_name || 'Unknown',
                        image: _chatAvatarFor(prof.full_name, prof.avatar_url),
                        job: _chatValidPosition(prof.job_title),
                        last_seen: prof.last_seen,
                        show_active_status: prof.show_active_status !== false
                    },
                    lastMessage: null,
                    unreadCount: 0,
                    deletedAt: found.deletedAt
                });
            }
            await openConversation(found.id);
            return;
        }

        const conv = await chatInsert('conversations', { created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
        if (!conv) { showToast('Failed to create conversation. Please try again.', 'error'); return; }

        await chatInsert('conversation_participants', { conversation_id: conv.id, user_id: currentUser.id });
        await chatInsert('conversation_participants', { conversation_id: conv.id, user_id: userId });

        closeNewChatModal();
        await loadConversations();
        await openConversation(conv.id);
    } finally {
        delete _chatStarting[userId];
    }
}

// ===== MESSAGE SEARCH =====
function toggleMsgSearch() {
    const bar = document.getElementById('chatMsgSearchBar');
    bar.classList.toggle('active');
    if (bar.classList.contains('active')) {
        document.getElementById('chatMsgSearchInput').value = '';
        document.getElementById('chatMsgSearchInput').focus();
    } else if (activeConversationId) {
        openConversation(activeConversationId);
    }
}

async function searchMessages(val) {
    if (!val || val.length < 2 || !activeConversationId) return;
    clearTimeout(searchMessages._t);
    searchMessages._t = setTimeout(async () => {
        const msgs = await chatGet('messages', `select=*&conversation_id=eq.${activeConversationId}&message_text=ilike.*${encodeURIComponent(val)}*&order=created_at.asc`);
        const container = document.getElementById('chatMessages');
        if (!msgs.length) { container.innerHTML = '<div style="text-align:center;padding:40px;color:var(--chat-sub);font-size:13px;">No messages found</div>'; return; }
        container.innerHTML = '';
        msgs.forEach(m => addMsgBubble(container, m));
        container.querySelectorAll('.chat-msg-bubble').forEach(b => {
            if (b.querySelector('.chat-msg-file')) return;
            b.innerHTML = b.innerHTML.replace(new RegExp(`(${val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi'), '<span class="chat-search-highlight">$1</span>');
        });
    }, 300);
}

// ===== LIGHTBOX =====
function openLightbox(url) { document.getElementById('chatLightboxImg').src = url; document.getElementById('chatLightbox').classList.add('active'); }
function closeLightbox() { document.getElementById('chatLightbox').classList.remove('active'); document.getElementById('chatLightboxImg').src = ''; }
async function downloadLightboxImage() {
    const url = document.getElementById('chatLightboxImg').src;
    if (!url) return;
    try {
        const res = await fetch(url);
        const blob = await res.blob();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'image_' + Date.now() + '.' + (blob.type.split('/')[1] || 'jpg');
        a.click();
        URL.revokeObjectURL(a.href);
    } catch { window.open(url, '_blank'); }
}

// ===== UTILS =====
function fmtLastSeen(ls) {
    if (!ls) return 'a while ago';
    const s = Math.floor((Date.now() - new Date(ls).getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min${Math.floor(s / 60) > 1 ? 's' : ''} ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} hr${Math.floor(s / 3600) > 1 ? 's' : ''} ago`;
    if (s < 172800) return 'yesterday';
    return new Date(ls).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
function fmtConvTime(ts) {
    const d = new Date(ts), now = new Date(), diff = now - d;
    if (diff < 86400000 && d.getDate() === now.getDate()) return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    if (diff < 604800000) return d.toLocaleDateString('en-US', { weekday: 'short' });
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
function fmtSize(b) { if (b < 1024) return b + ' B'; if (b < 1048576) return (b / 1024).toFixed(1) + ' KB'; return (b / 1048576).toFixed(1) + ' MB'; }
function esc(s) { if (!s) return ''; const d = document.createElement('div'); d.textContent = s; return d.innerHTML; }

// esc() escapes text nodes but NOT the " character, so it's unsafe for an
// attribute value (e.g. an href). escAttr() is the attribute-safe variant.
function escAttr(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/"/g, '&quot;')
        .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Render message text as safe HTML with bare URLs turned into clickable links
// that open in a new tab. Every non-URL segment is fully escaped, and only
// http(s):// and www. URLs are linkified — no other scheme is matched, so a
// "javascript:" payload can never become a link. The href is attribute-encoded
// independently of the visible (text-escaped) label so query-string ampersands
// survive. stopPropagation keeps a link tap from also toggling the timestamp.
function escWithLinks(s) {
    if (!s) return '';
    const urlRe = /((?:https?:\/\/|www\.)[^\s<]+)/gi;
    let out = '', last = 0, m;
    while ((m = urlRe.exec(s)) !== null) {
        out += esc(s.slice(last, m.index));
        let url = m[0], trail = '';
        // Peel trailing sentence punctuation that is grammar, not part of the URL.
        const pm = url.match(/[.,!?;:]+$/);
        if (pm) { trail = pm[0]; url = url.slice(0, -trail.length); }
        // Peel a trailing ')' only when it's unbalanced (no matching '(' in URL).
        while (url.endsWith(')') && (url.split('(').length - 1) < (url.split(')').length - 1)) {
            trail = ')' + trail; url = url.slice(0, -1);
        }
        if (url) {
            const href = /^www\./i.test(url) ? 'https://' + url : url;
            out += `<a class="chat-msg-link" href="${escAttr(href)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">${esc(url)}</a>`;
        } else {
            trail = m[0]; // nothing left after peeling — emit the match as text
        }
        out += esc(trail);
        last = m.index + m[0].length;
    }
    out += esc(s.slice(last));
    return out;
}

// ===== CONTEXT MENU (long press / right click) =====
let ctxTargetRow = null;
let longPressTimer = null;

// Shared viewport-clamped positioning for any fixed-position ctx menu —
// keeps it fully on-screen regardless of where the row/button that opened
// it happens to sit.
function _positionCtxMenu(menu, x, y) {
    menu.classList.add('open');
    const mw = menu.offsetWidth, mh = menu.offsetHeight;
    if (x + mw > window.innerWidth) x = window.innerWidth - mw - 8;
    if (y + mh > window.innerHeight) y = window.innerHeight - mh - 8;
    if (x < 4) x = 4;
    if (y < 4) y = 4;
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
}

function showCtxMenu(e, row) {
    e.preventDefault();
    e.stopPropagation();
    _closeSwipePanel(); // only one context menu/panel open at a time
    ctxTargetRow = row;

    const menu = document.getElementById('chatCtxMenu');
    const msgType = row.getAttribute('data-msg-type');
    const senderId = row.getAttribute('data-msg-sender');

    document.getElementById('ctxCopy').style.display = (msgType === 'TEXT') ? 'flex' : 'none';
    document.getElementById('ctxUnsend').style.display = (senderId === currentUser.id) ? 'flex' : 'none';

    const x = e.clientX || e.touches?.[0]?.clientX || 0;
    const y = e.clientY || e.touches?.[0]?.clientY || 0;
    _positionCtxMenu(menu, x, y);
}

function hideCtxMenu() {
    document.getElementById('chatCtxMenu').classList.remove('open');
    ctxTargetRow = null;
}

// ===== TOAST NOTIFICATIONS =====
// Single source of truth for every success/error message in this module —
// nothing in chat.js calls alert()/confirm()/prompt() anywhere.
let _toastTimer = null;
function showToast(message, type) {
    const container = document.getElementById('chatToastContainer');
    if (!container) return;
    // Only one toast at a time: a new one replaces whatever's showing
    // instead of stacking up indefinitely.
    const existing = container.querySelector('.chat-toast');
    if (existing) existing.remove();
    clearTimeout(_toastTimer);

    const toast = document.createElement('div');
    toast.className = `chat-toast chat-toast-${type === 'error' ? 'error' : 'success'}`;
    const icon = document.createElement('i');
    icon.className = `fas ${type === 'error' ? 'fa-circle-exclamation' : 'fa-circle-check'}`;
    const span = document.createElement('span');
    span.textContent = message; // textContent, never innerHTML — no interpolated markup
    toast.append(icon, span);
    container.appendChild(toast);

    _toastTimer = setTimeout(() => {
        toast.classList.add('leaving');
        setTimeout(() => toast.remove(), 200);
    }, 3000);
}

// ===== CONVERSATION SWIPE-TO-REVEAL ACTIONS =====
// One conversation may have its actions panel open at a time; everything
// else (closing on outside click, closing when another row starts a drag,
// closing when a conversation actually opens) routes through this.
let _openSwipeConvId = null;
let _convMoreMenuConvId = null; // which conv's ••• contextual menu is currently open

// Desktop (mouse drag) and mobile (finger swipe) share this exact same
// reveal panel — one lookup, one threshold, one menu, so there's nothing
// for the two input methods to drift apart on.
function _swipePanelOf(row) {
    return row.querySelector('.chat-conv-swipe-reveal');
}

function _closeSwipePanel(exceptConvId) {
    if (!_openSwipeConvId || _openSwipeConvId === exceptConvId) return;
    const row = document.querySelector(`.chat-conv-row[data-conv-id="${_openSwipeConvId}"]`);
    const item = row?.querySelector('.chat-conv-item');
    if (item) item.style.transform = '';
    _openSwipeConvId = null;
}

function _openSwipePanel(convId, viaKeyboard) {
    _closeSwipePanel();
    const row = document.querySelector(`.chat-conv-row[data-conv-id="${convId}"]`);
    if (!row) return;
    const panel = _swipePanelOf(row);
    const item = row.querySelector('.chat-conv-item');
    const w = panel.offsetWidth;
    item.style.transform = `translateX(-${w}px)`;
    _openSwipeConvId = convId;
    if (viaKeyboard) panel.querySelector('.chat-conv-swipe-more-btn')?.focus();
}

// ===== CONVERSATION "MORE" MENU (opened by clicking/tapping the revealed •••) =====
// Deliberately does NOT close the swipe panel when opening — the spec
// requires the card to stay in its peeked position, with the ••• button
// still visible, while the menu floats above it. Both close together
// afterward (action taken, outside tap, or Escape) via _closeConvMoreMenu.
function _positionMenuNearButton(menu, btn) {
    menu.classList.add('open');
    const r = btn.getBoundingClientRect();
    const mw = menu.offsetWidth, mh = menu.offsetHeight;
    let x = r.right - mw;
    let y = r.bottom + 6;
    if (y + mh > window.innerHeight) y = r.top - mh - 6;
    if (x < 4) x = 4;
    if (x + mw > window.innerWidth) x = window.innerWidth - mw - 4;
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
}

function _openConvMoreMenu(convId, btn) {
    const conv = conversations.find(c => c.id === convId);
    if (!conv) return;

    const pinned = _getConvFlagSet('pinned').has(convId);
    const muted = _getConvFlagSet('muted').has(convId);
    const archived = _getConvFlagSet('archived').has(convId);
    const isUnread = !muted && (conv.unreadCount > 0 || _getConvFlagSet('manualUnread').has(convId));

    document.querySelector('#convMorePin span').textContent = pinned ? 'Unpin Chat' : 'Pin Chat';
    document.querySelector('#convMorePin i').className = `fas fa-thumbtack${pinned ? ' chat-conv-swipe-active' : ''}`;
    document.querySelector('#convMoreReadToggle span').textContent = isUnread ? 'Mark as Read' : 'Mark as Unread';
    document.querySelector('#convMoreMute span').textContent = muted ? 'Unmute Notifications' : 'Mute Notifications';
    document.querySelector('#convMoreMute i').className = `fas fa-bell-slash${muted ? ' chat-conv-swipe-active' : ''}`;
    document.querySelector('#convMoreArchive span').textContent = archived ? 'Unarchive Chat' : 'Archive Chat';

    // Realmate Support is a service account — you can't block it, so hide the
    // Block option in a Support conversation.
    const blockBtn = document.getElementById('convMoreBlock');
    if (blockBtn) blockBtn.style.display = _isSupportUser(conv.otherUser) ? 'none' : '';

    _convMoreMenuConvId = convId;
    _positionMenuNearButton(document.getElementById('chatConvMoreMenu'), btn);
}

function _closeConvMoreMenu() {
    const menu = document.getElementById('chatConvMoreMenu');
    if (menu) menu.classList.remove('open');
    if (_convMoreMenuConvId) {
        _convMoreMenuConvId = null;
        _closeSwipePanel();
    }
}

// Click/tap on a conversation row. Swiping never opens a conversation (the
// drag engine below intercepts and handles real drags before this ever
// runs) — this only fires for an actual tap/click. Per spec: if a panel is
// already open anywhere, the first click just closes it; only a second,
// separate click on a row with nothing open actually opens the conversation.
function _handleConvActivate(convId) {
    if (_openSwipeConvId) { _closeSwipePanel(); return; }
    openConversation(convId);
}

function _convAction(action, convId) {
    const conv = conversations.find(c => c.id === convId);
    if (!conv) return;
    _closeSwipePanel();

    if (action === 'profile') {
        if (_isSupportUser(conv.otherUser)) return; // Support has no profile page
        location.href = `dashboard.html?user_id=${conv.otherUser.id}`;
    } else if (action === 'pin') {
        const nowOn = _toggleConvFlag('pinned', convId);
        _updateConvRow(convId);
        showToast(nowOn ? 'Chat pinned.' : 'Chat unpinned.', 'success');
    } else if (action === 'mute') {
        const nowOn = _toggleConvFlag('muted', convId);
        _updateConvRow(convId);
        showToast(nowOn ? 'Notifications muted.' : 'Notifications unmuted.', 'success');
    } else if (action === 'archive') {
        const nowOn = _toggleConvFlag('archived', convId);
        // Archiving changes which conversations are even in the visible
        // set, so (unlike pin/mute/unread) this genuinely needs a list
        // rebuild — not "unnecessary", the item is actually
        // entering/leaving what's on screen.
        if (activeConversationId === convId) backToConvList();
        renderConvList(document.getElementById('chatConvSearch')?.value);
        showToast(nowOn ? 'Conversation archived successfully.' : 'Conversation unarchived.', 'success');
    } else if (action === 'delete') {
        promptDeleteChat(convId); // existing custom (non-browser) confirmation modal
    } else if (action === 'kbd-menu') {
        _openSwipePanel(convId, true);
    } else if (action === 'toggleread') {
        // The ••• menu's single read-state item — its label AND behavior
        // flip with the conversation's current read state.
        const muted = _getConvFlagSet('muted').has(convId);
        const currentlyUnread = !muted && (conv.unreadCount > 0 || _getConvFlagSet('manualUnread').has(convId));
        if (currentlyUnread) {
            _clearConvFlag('manualUnread', convId);
            markRead(convId); // clears real unread messages too, not just the manual flag
            showToast('Conversation marked as read.', 'success');
        } else {
            _toggleConvFlag('manualUnread', convId);
            _updateConvRow(convId);
            showToast('Conversation marked as unread.', 'success');
        }
    } else if (action === 'report') {
        if (window.RMBR) RMBR.openReport({ type: 'message', contentId: conv.id, userId: conv.otherUser && conv.otherUser.id, userName: conv.otherUser && conv.otherUser.name });
    } else if (action === 'block') {
        if (window.RMBR && conv.otherUser) {
            RMBR.blockUser(conv.otherUser.id, conv.otherUser.name).then(function (ok) {
                if (ok) { if (activeConversationId === convId) backToConvList(); renderConvList(document.getElementById('chatConvSearch') && document.getElementById('chatConvSearch').value); }
            });
        }
    }
}

// The inbox follows the shared block state: a block or unblock made anywhere
// (another tab, the Feed, a profile, another device) re-filters the
// conversations already loaded, and an open conversation with someone who is
// now blocked closes. Nothing is fetched; an unblock brings the conversation
// straight back.
function _chatApplyBlockState() {
    try {
        if (!window.RMBR || !conversations.length) return;   // inbox not loaded yet: it filters when it draws
        const other = activeOtherUser && activeOtherUser.id;
        if (activeConversationId && other && RMBR.isBlocked(other)) backToConvList();
        const s = document.getElementById('chatConvSearch');
        renderConvList(s ? s.value : undefined);
    } catch (e) {}
}
document.addEventListener('rmbr:changed', _chatApplyBlockState);
document.addEventListener('rmbr:ready', _chatApplyBlockState);   // block list arrived after the inbox drew

function openArchivedView() {
    _showingArchived = true;
    document.getElementById('chatArchivedHeader').style.display = 'flex';
    document.getElementById('chatSearchWrap').style.display = 'none';
    clearConvSearch();
    renderConvList();
}

function closeArchivedView() {
    _showingArchived = false;
    document.getElementById('chatArchivedHeader').style.display = 'none';
    document.getElementById('chatSearchWrap').style.display = '';
    renderConvList();
}

// A single set of pointer listeners on the list container (event
// delegation) handles every row's drag — never one listener per row, so
// re-rendering/reordering rows can never leak listeners or attach
// duplicates. Pointer Events unify mouse, touch, pen, and trackpad-drag
// behind one code path (no separate mouse/touch branches to keep in sync).
(function () {
    const SLOP = 8;      // px of movement before a gesture commits to a direction
    const LONG_PRESS_MS = 500;
    let state = null;    // in-flight gesture, or null between gestures
    let longPressTimer = null;

    function rowOf(el) { return el.closest('.chat-conv-row'); }

    document.getElementById('chatConvList').addEventListener('pointerdown', (e) => {
        const actionBtn = e.target.closest('[data-conv-action]');
        // Buttons (swipe-panel actions, avatar, keyboard trigger) handle
        // their own click — don't start a drag/tap gesture from them.
        if (actionBtn) return;
        const item = e.target.closest('.chat-conv-item');
        if (!item) return;
        // Any fresh interaction with a row (a tap, or a swipe — including a
        // swipe-right to dismiss) closes an open ••• menu so it never lingers.
        _closeConvMoreMenu();
        const row = rowOf(item);
        const convId = row.dataset.convId;
        const panel = _swipePanelOf(row);

        state = {
            pointerId: e.pointerId,
            convId,
            item,
            row,
            panelWidth: panel.offsetWidth,
            startX: e.clientX,
            startY: e.clientY,
            startTime: e.timeStamp,
            baseX: _openSwipeConvId === convId ? -panel.offsetWidth : 0,
            direction: null // 'horizontal' | 'vertical' once committed
        };

        if (e.pointerType === 'touch') {
            clearTimeout(longPressTimer);
            longPressTimer = setTimeout(() => {
                if (state && state.direction === null) {
                    openMsgPreview(convId);
                    state = null; // a preview opened; the eventual pointerup shouldn't also act as a tap
                }
            }, LONG_PRESS_MS);
        }
    });

    document.addEventListener('pointermove', (e) => {
        if (!state || e.pointerId !== state.pointerId) return;
        const dx = e.clientX - state.startX;
        const dy = e.clientY - state.startY;

        if (state.direction === null) {
            if (Math.abs(dy) > SLOP && Math.abs(dy) > Math.abs(dx)) {
                // A vertical scroll — let the browser handle it natively
                // (touch-action:pan-y already keeps that path unblocked) and
                // stop tracking this gesture as a swipe entirely.
                clearTimeout(longPressTimer);
                state = null;
                return;
            }
            if (Math.abs(dx) > SLOP && Math.abs(dx) >= Math.abs(dy)) {
                state.direction = 'horizontal';
                clearTimeout(longPressTimer);
                try { state.item.setPointerCapture(state.pointerId); } catch {}
                state.row.classList.add('dragging');
                _closeSwipePanel(state.convId);
            } else {
                return; // still inside the slop zone, direction not decided yet
            }
        }

        if (state.direction === 'horizontal') {
            e.preventDefault();
            const x = Math.max(-state.panelWidth, Math.min(0, state.baseX + dx));
            state.item.style.transform = `translateX(${x}px)`;
        }
    }, { passive: false });

    function finishGesture(e) {
        if (!state || e.pointerId !== state.pointerId) return;
        clearTimeout(longPressTimer);
        const s = state;
        state = null;

        if (s.direction === 'horizontal') {
            s.row.classList.remove('dragging');
            try { s.item.releasePointerCapture(s.pointerId); } catch {}
            const dx = e.clientX - s.startX;
            const finalX = Math.max(-s.panelWidth, Math.min(0, s.baseX + dx));
            // Mobile only: a fast flick decides open/close by direction
            // regardless of distance, same as native messaging apps. Left
            // untouched on desktop so its (much wider) panel keeps its
            // original distance-only threshold exactly as before.
            // A fast flick (mouse or touch) decides open/close by direction
            // regardless of distance travelled, same as native messaging
            // apps; a slower drag falls back to the distance threshold.
            const dt = Math.max(1, (e.timeStamp || Date.now()) - s.startTime);
            const velocity = dx / dt;
            const openIt = Math.abs(velocity) > 0.35
                ? velocity < 0
                : finalX < -s.panelWidth * 0.4;
            s.item.style.transform = openIt ? `translateX(-${s.panelWidth}px)` : '';
            _openSwipeConvId = openIt ? s.convId : null;
        } else if (s.direction === null) {
            // A genuine tap/click — no drag ever happened.
            _handleConvActivate(s.convId);
        }
        // direction === 'vertical' already bailed out in pointermove; nothing to do here.
    }
    document.addEventListener('pointerup', finishGesture);
    document.addEventListener('pointercancel', finishGesture);

    // Delegated click for the swipe-panel action buttons, the clickable
    // avatar, and the keyboard-only actions trigger.
    document.getElementById('chatConvList').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-conv-action]');
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        const row = rowOf(btn);
        if (!row) return;
        // Opening the ••• menu must NOT run through _convAction — every
        // other action there starts with _closeSwipePanel(), which would
        // instantly hide the just-revealed ••• button instead of leaving
        // the card peeked while the menu floats above it.
        if (btn.dataset.convAction === 'more-menu') { _openConvMoreMenu(row.dataset.convId, btn); return; }
        _convAction(btn.dataset.convAction, row.dataset.convId);
    });

    // Keyboard: Enter/Space on a focused row opens it (or closes an open
    // panel first, same rule as a mouse click); Enter/Space on the
    // keyboard-actions trigger is handled by the click listener above,
    // since a button's Enter/Space already synthesizes a click event.
    document.getElementById('chatConvList').addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const item = e.target.closest('.chat-conv-item');
        if (!item || e.target.closest('[data-conv-action]')) return;
        e.preventDefault();
        _handleConvActivate(item.dataset.convId);
    });
})();

// The "more" menu lives outside #chatConvList (a single fixed-position
// element reused across rows, same pattern as #chatCtxMenu) so it needs its
// own click listener rather than the delegated one above.
document.getElementById('chatConvMoreMenu').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-conv-action]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const convId = _convMoreMenuConvId;
    _closeConvMoreMenu();
    if (convId) _convAction(btn.dataset.convAction, convId);
});

document.addEventListener('click', (e) => {
    if (!e.target.closest('.chat-ctx-menu')) hideCtxMenu();
    if (!e.target.closest('.chat-conv-more-menu')) _closeConvMoreMenu();
    if (!e.target.closest('.chat-conv-row')) _closeSwipePanel();
});

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { hideCtxMenu(); _closeConvMoreMenu(); _closeSwipePanel(); closeMsgPreview(); }
});

// Long press for mobile
document.addEventListener('touchstart', (e) => {
    const row = e.target.closest('.chat-msg-row[oncontextmenu]');
    if (!row) return;
    longPressTimer = setTimeout(() => {
        const touch = e.touches[0];
        showCtxMenu({ preventDefault() {}, stopPropagation() {}, clientX: touch.clientX, clientY: touch.clientY }, row);
    }, 500);
}, { passive: true });

document.addEventListener('touchend', () => { clearTimeout(longPressTimer); });
document.addEventListener('touchmove', () => { clearTimeout(longPressTimer); });

// ===== COPY TEXT =====
function ctxCopyText() {
    if (!ctxTargetRow) return;
    const text = ctxTargetRow.getAttribute('data-msg-text') || '';
    navigator.clipboard.writeText(text).catch(() => {});
    hideCtxMenu();
}

// ===== UNSEND MESSAGE =====
let unsendMsgId = null;

function ctxUnsendMsg() {
    if (!ctxTargetRow) return;
    unsendMsgId = ctxTargetRow.getAttribute('data-msg-id');
    hideCtxMenu();
    document.getElementById('unsendModal').classList.add('open');
}

function closeUnsendModal() {
    document.getElementById('unsendModal').classList.remove('open');
    unsendMsgId = null;
}

async function confirmUnsend() {
    if (!unsendMsgId) return;
    const msgId = unsendMsgId;
    closeUnsendModal();

    await chatUpdate('messages', `id=eq.${msgId}&sender_id=eq.${currentUser.id}`, {
        is_unsent: true,
        message_text: null,
        file_url: null,
        file_name: null,
        file_size: null
    });

    const row = document.querySelector(`[data-msg-id="${msgId}"]`);
    if (row) {
        const inner = row.querySelector('div:nth-child(2)');
        if (inner) inner.innerHTML = '<div class="chat-msg-unsent"><i class="fas fa-ban" style="margin-right:4px;font-size:11px;"></i>You unsent a message</div>';
        row.removeAttribute('oncontextmenu');
    }

    if (activeConversationId) {
        const conv = conversations.find(c => c.id === activeConversationId);
        if (conv && conv.lastMessage && conv.lastMessage.id === msgId) {
            conv.lastMessage.is_unsent = true;
            conv.lastMessage.message_text = null;
            sortAndRenderConvs();
        }
    }
}

// ===== DELETE CHAT (for me only) =====
let deleteChatId = null;

function promptDeleteChat(convId) {
    deleteChatId = convId;
    document.getElementById('deleteChatModal').classList.add('open');
}

function closeDeleteChatModal() {
    document.getElementById('deleteChatModal').classList.remove('open');
    deleteChatId = null;
}

async function confirmDeleteChat() {
    if (!deleteChatId) return;
    const convId = deleteChatId;
    closeDeleteChatModal();

    const ok = await chatUpdate('conversation_participants',
        `conversation_id=eq.${convId}&user_id=eq.${currentUser.id}`,
        { deleted_at: new Date().toISOString() }
    );

    if (!ok) {
        showToast('Unable to delete conversation. Please try again.', 'error');
        return;
    }

    conversations = conversations.filter(c => c.id !== convId);
    _closeSwipePanel();

    if (activeConversationId === convId) {
        backToConvList();
    }

    renderConvList();
    showToast('Conversation deleted.', 'success');
}

// ===== MESSAGE TIMESTAMPS (tap to reveal) =====
function toggleMsgTimestamp(row) {
    const ts = row.querySelector('.chat-msg-tap-ts');
    if (!ts) return;
    const wasOpen = ts.classList.contains('visible');

    document.querySelectorAll('.chat-msg-tap-ts.visible').forEach(el => el.classList.remove('visible'));

    if (!wasOpen) {
        ts.classList.add('visible');
        // The timestamp adds height below the message. For the last message it
        // would land under the input bar, so nudge it into view — block:'nearest'
        // only scrolls when it's actually clipped, leaving other messages put.
        requestAnimationFrame(() => {
            try { ts.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (_) { ts.scrollIntoView(false); }
        });
    }
}

document.addEventListener('click', (e) => {
    if (!e.target.closest('.chat-msg-row')) {
        document.querySelectorAll('.chat-msg-tap-ts.visible').forEach(el => el.classList.remove('visible'));
    }
});

// ===== CHAT SETTINGS (Active Status) =====
function toggleChatSettings() {
    const panel = document.getElementById('chatSettingsPanel');
    panel.classList.toggle('open');
}

async function loadChatActiveStatus() {
    const toggle = document.getElementById('chatActiveToggle');
    if (!toggle || !currentUser) return;
    try {
        const data = await chatGet('profiles', `select=show_active_status&id=eq.${currentUser.id}`);
        toggle.checked = (data && data[0] && data[0].show_active_status !== false);
    } catch (e) {
        toggle.checked = true;
    }
}

async function saveChatActiveStatus(enabled) {
    if (!currentUser) return;
    chatUpdate('profiles', `id=eq.${currentUser.id}`, { show_active_status: enabled });

    if (!enabled && presenceChannel) {
        presenceChannel.untrack();
    } else if (enabled && presenceChannel) {
        presenceChannel.track({ user_id: currentUser.id, online_at: new Date().toISOString() });
    }
}

// ===== MOBILE MESSAGE PREVIEW (long-press) =====
// Read-only: never marks the conversation read, never touches the unread
// badge/counters. Opening it for real ("Open Conversation" below) is the
// only thing that goes through the normal openConversation() -> markRead() path.
let _previewConvId = null;

async function openMsgPreview(convId) {
    const conv = conversations.find(c => c.id === convId);
    if (!conv) return;
    _previewConvId = convId;
    document.getElementById('chatPreviewAvatar').src = conv.otherUser.image;
    document.getElementById('chatPreviewName').textContent = conv.otherUser.name;
    const box = document.getElementById('chatPreviewMessages');
    box.innerHTML = '<div class="chat-preview-empty"><i class="fas fa-spinner fa-spin"></i></div>';
    document.getElementById('chatPreviewModal').classList.add('open');

    const msgs = await chatGet('messages', `select=*&conversation_id=eq.${convId}&order=created_at.desc&limit=5`);
    if (_previewConvId !== convId) return; // closed, or a different preview opened, while this was in flight
    if (!msgs.length) {
        box.innerHTML = '<div class="chat-preview-empty">No messages yet.</div>';
        return;
    }
    box.innerHTML = msgs.reverse().map(m => {
        const own = m.sender_id === currentUser.id;
        const text = m.is_unsent
            ? (own ? 'You unsent a message' : 'Message unsent')
            : _msgPreviewText(m, own).text;
        return `<div class="chat-preview-msg${own ? ' own' : ''}">${esc(text)}</div>`;
    }).join('');
}

function closeMsgPreview() {
    document.getElementById('chatPreviewModal').classList.remove('open');
    _previewConvId = null;
}

function chatPreviewOpenConversation() {
    const convId = _previewConvId;
    closeMsgPreview();
    if (convId) openConversation(convId);
}

function goToActiveOtherProfile() {
    if (!activeOtherUser || _isSupportUser(activeOtherUser)) return; // Support has no profile page
    location.href = `dashboard.html?user_id=${activeOtherUser.id}`;
}

// ===== MOBILE KEYBOARD HANDLING (iOS Safari) =====
// Tell the app shell (parent frame) the keyboard opened/closed, so it can hide
// its bottom nav and let this iframe use the full height — otherwise the nav
// stays put (it lives in the parent, out of reach of our CSS) and a dead gap
// sits between the messages and the composer while typing.
function _notifyShellKeyboard(open) {
    try {
        if (window.parent && window.parent !== window) {
            window.parent.postMessage({ type: 'rm-keyboard', open: !!open }, '*');
        }
    } catch (e) {}
}

function setupMobileKeyboard() {
    if (window.innerWidth > 768) return;

    const container = document.querySelector('.chat-container');
    const composer = document.getElementById('chatComposerInput');
    if (!container || !composer) return;

    const vv = window.visualViewport;
    // FILL vs CLAMP. Inside the native app the visible area above the keyboard is
    // already the right height — the app shell shrinks the embedded iframe (see
    // the rm-keyboard bridge), and Capacitor's native resize shrinks a top-level
    // webview — so the container just fills it with NO pixel height. Setting an
    // explicit visualViewport height there overshoots by the safe-area inset and
    // leaves a gap between the composer and the keyboard (the reported bug: the
    // support chat opens top-level, so it isn't rm-embedded, but is still native).
    // A plain web browser overlays the keyboard, so there we clamp to the visible
    // viewport. window.Capacitor is injected by the native runtime (absent on the
    // Render web build); rm-embedded marks the in-shell iframe.
    const fillMode = !!window.Capacitor || document.documentElement.classList.contains('rm-embedded');
    let keyboardOpen = false;

    function fitToViewport() {
        if (!keyboardOpen) return;
        if (fillMode) container.style.height = '';
        else if (vv) container.style.height = vv.height + 'px';
    }

    function openKeyboardState() {
        if (keyboardOpen) return;
        keyboardOpen = true;
        container.classList.add('keyboard-open');
        fitToViewport();
        _notifyShellKeyboard(true);
        scrollMessagesToBottom();
    }
    function closeKeyboardState() {
        if (!keyboardOpen) return;
        keyboardOpen = false;
        // Were we at the latest message before the keyboard began dismissing?
        // Capture BEFORE the height reset changes the metrics, and preserve an
        // intentional scroll-up (only re-pin if we were already at the bottom).
        const _msgs = document.getElementById('chatMessages');
        const _stick = _chatNearBottom(_msgs, 200);
        container.classList.remove('keyboard-open');
        container.style.height = '';
        _notifyShellKeyboard(false);
        // As the keyboard dismisses (Done/Check tap), the viewport grows back and
        // can leave the latest message covered — re-pin to the bottom across the
        // close animation so the newest chat stays fully visible.
        if (_stick) scrollMessagesToBottom();
    }

    // Drive off focus/blur, NOT a viewport-height ratio: under Capacitor's
    // native keyboard resize the whole webview shrinks, so innerHeight and
    // visualViewport shrink together and a ratio test never sees the keyboard.
    // Focus/blur fire in every resize mode.
    composer.addEventListener('focus', () => {
        openKeyboardState();
        // Re-fit once the keyboard animation settles.
        setTimeout(() => { fitToViewport(); scrollMessagesToBottom(); }, 300);
    });
    composer.addEventListener('blur', () => {
        setTimeout(() => {
            // If focus bounced right back to the composer (Send re-focuses it, or
            // a button briefly stole focus), the keyboard never actually closed —
            // don't toggle the layout, which showed as a bounce right after Send.
            if (document.activeElement === composer) return;
            closeKeyboardState();
        }, 100);
    });

    // When available, keep the height in sync as the keyboard finishes animating
    // or the accessory bar toggles.
    if (vv) vv.addEventListener('resize', fitToViewport);
}

function scrollMessagesToBottom() {
    const msgs = document.getElementById('chatMessages');
    if (!msgs) return;
    // Re-assert across the keyboard open/close animation (~300ms): a single pin
    // runs before the viewport finishes resizing and lands above the latest.
    const go = () => { msgs.scrollTop = msgs.scrollHeight; };
    requestAnimationFrame(go);
    setTimeout(go, 150);
    setTimeout(go, 350);
}

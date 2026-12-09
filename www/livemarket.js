const supabaseUrl = window.RM_ENV.url;
const supabaseKey = window.RM_ENV.anonKey;
// Direct requests carry the signed-in user's identity (rmAuthHeaders in
// auth-guard.js, loaded first on every page); the public key when signed out.
function _lmAuthHeaders(extra) {
    return (typeof rmAuthHeaders === 'function')
        ? rmAuthHeaders(supabaseUrl, supabaseKey, extra)
        : Object.assign({ apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` }, extra || {});
}
const _sb = supabase.createClient(supabaseUrl, supabaseKey);

// ── AI Match Engine — shared core (see match-engine.js / window.RM_MATCH) ──
// The text-parse + scoring core was extracted VERBATIM into match-engine.js so
// the exact same scoring runs on every page (the global match-alert.js needs it
// too — matches must be detected from any page, not just the Portal). They're
// pulled back in here under their original names so every existing caller below
// is unchanged. match-engine.js MUST load before livemarket.js.
const {
    PARTNER_MAP, KNOWN_PROJECTS, COMPANY_NAMES, COMPANY_NAME_SET, FEATURE_KEYWORDS,
    LEARNED_KEY, LOCATION_KEYWORDS, LOCATION_ZONES, ADJACENT_ZONES, _UNIT_RANK,
    _hlUseMention, _hlSubject, _bedTokensForMatch, _bedTokensSubject, unitTypesForMatch,
    levenshtein, separatorInsensitivePattern, extractLocations, getLocationZone, locationProximity, fuzzyMatchProject,
    extractProjectFull, extractProject, extractFeatures, extractBudgetRange,
    extractPriceRange, extractPrice, _unitToken, _unitRank, _smallerUnit, extractUnit,
    getLearnedProjects, parseListing, computeMatchScore
} = window.RM_MATCH;

// Career positions were removed from Realmate. This resolver is kept as an
// inert seam (always returns no position) so the call sites that once showed a
// position render nothing, without having to touch each template.
function lmValidPosition(job) { return ''; }

async function logout() {
    await _sb.auth.signOut({ scope: 'local' });
    localStorage.clear();
    location.href = "index.html";
}

// ── Live Market ⇄ Listing Detail: preserve the EXACT scroll on Back ──────────
// Opening a listing navigates THIS page to listing-detail.html. The Portal holds
// an open realtime WebSocket, which stops iOS WKWebView from bfcache-restoring
// this page — so "Back" (history.back) RELOADS Live Market and would otherwise
// dump the user at the very top. We stash the scroll on the way out and restore
// it once the grid has rendered tall enough to reach it, so Back returns to the
// exact same post/scroll — even for a post near the bottom of the list. Works
// whether the browser bfcaches (already restored) or reloads (we restore).
// The app shell frees a backgrounded Portal and reloads it when the user comes
// back, passing the scroll to return to (data-rm-resume-y). Read it now — the
// shell clears it once the frame has loaded — and apply it once the list has
// rendered (init). The Portal owns this restore, so the shell doesn't race it.
// Portal page only — the Profile page loads this file too and keeps the
// shell's restore.
const _lmIsPortalPage = /\/livemarket\.html$/.test(location.pathname);
const _lmShellResumeY = (function () {
    if (!_lmIsPortalPage) return null;
    try {
        const v = window.frameElement && window.frameElement.getAttribute('data-rm-resume-y');
        return v ? Math.max(0, parseInt(v, 10) || 0) : null;
    } catch (e) { return null; }
})();
if (_lmIsPortalPage) window.__rmRestoresOwnScroll = true;

function _lmScrollNow() {
    var w = window.scrollY || window.pageYOffset || 0;
    var mc = document.querySelector('.main-content');
    return Math.max(w, mc ? mc.scrollTop : 0);
}
function _lmScrollTo(y) {
    try { window.scrollTo(0, y); } catch (e) {}
    var mc = document.querySelector('.main-content');
    if (mc) { try { mc.scrollTop = y; } catch (e) {} }
}
function _lmMaxScrollable() {
    var w = (document.documentElement.scrollHeight || 0) - (window.innerHeight || 0);
    var mc = document.querySelector('.main-content');
    var m = mc ? (mc.scrollHeight - mc.clientHeight) : 0;
    return Math.max(w, m);
}
function lmOpenListing(id) {
    // Opened from a USER'S PROFILE listings (Feed→profile→listings, or Portal→View
    // Profile→listings)? Remember that origin + scroll so Back returns to the SAME
    // profile listings at the SAME position — not the profile top or the previous tab.
    // Only set on the profile page, so Portal-grid and AI-Match back flows are untouched.
    try {
        if (/dashboard\.html/i.test(location.pathname)) {
            const pu = new URLSearchParams(location.search).get('user_id') || (window._viewUserId || window._spUserId || '');
            let y = window.pageYOffset || document.documentElement.scrollTop || 0;
            const mc = document.querySelector('.main-content');
            if (mc && mc.scrollTop > y) y = mc.scrollTop;
            sessionStorage.setItem('ldProfileReturn', JSON.stringify({ userId: String(pu || ''), y: y, t: Date.now() }));
        }
    } catch (e) {}
    // Inside a listing's AI-Match view, Back must return to THAT match view landing
    // on the exact post we opened. Record which card in rm_matchCtx so the view's
    // own scroll-to (showAllMatches _toMatch) targets it, and DON'T also stash the
    // feed raw-Y (it would fight that scroll in the rebuilt view). Own listing
    // (id === listingId) keeps the entry anchor so we land at the view's top.
    var inMatch = false;
    try {
        var ctx = JSON.parse(sessionStorage.getItem('rm_matchCtx') || 'null');
        if (ctx && ctx.listingId != null) {
            inMatch = true;
            // Opening a MATCH → return to that match card. Opening the user's OWN
            // post (id === listingId) → clear scrollToId so Back lands at the top
            // of the engine (the own post), NEVER on an AI match card.
            ctx.scrollToId = (String(id) === String(ctx.listingId)) ? null : String(id);
            sessionStorage.setItem('rm_matchCtx', JSON.stringify(ctx));
        }
    } catch (e) {}
    var url = 'listing-detail.html?id=' + encodeURIComponent(id);
    // Portal feed → a listing, inside the app shell: open the detail as a SEPARATE
    // tab (via the shell) so the Portal frame stays ALIVE. Back is then an instant
    // reveal of the Portal at its exact scroll — NO iOS reload, so none of the
    // reload + scroll-restore "bounce up/down / eventually stops routing" fragility.
    // (rmBack: the 'me' frame's __root becomes listing-detail.html, so onSubpage is
    // false → it reveals prevTab = Portal.) The AI-Match case keeps its own in-place
    // flow below; standalone/desktop (no shell) also falls through to in-place nav.
    if (!inMatch) {
        try {
            if (window.parent && window.parent !== window && typeof window.parent.rmOpen === 'function') {
                window.parent.rmOpen('me', url);
                return;
            }
        } catch (e) {}
        // Standalone/desktop fallback: in-place navigation + save scroll for Back.
        try { sessionStorage.setItem('lmReturnScroll', JSON.stringify({ y: _lmScrollNow(), t: Date.now() })); } catch (e) {}
    }
    location.href = url;
}
(function _lmRestoreScrollOnReturn() {
    var raw = null;
    try { raw = sessionStorage.getItem('lmReturnScroll'); sessionStorage.removeItem('lmReturnScroll'); } catch (e) { return; }
    if (!raw) return;
    // Only restore when we genuinely came BACK from a listing detail. A stash can
    // survive an unrelated detour — open a listing (stash set), wander to Feed /
    // Saved, then click Portal again: that fresh load must NOT inherit the old
    // position. Consuming it there made the 4s re-assert loop below yank the page
    // to a stale scroll and fight the user (the desktop "bounce / laggy" scrolling
    // down from Saved → Portal). The stash is already removed above, so it can't
    // leak to a later load either; we just don't ACT on it unless the referrer is
    // the listing detail (a real return).
    try {
        var _ref = document.referrer || '';
        if (_ref.indexOf('listing-detail.html') === -1) return;
    } catch (e) { return; }
    var data; try { data = JSON.parse(raw); } catch (e) { return; }
    if (!data || !data.y || (Date.now() - (data.t || 0)) > 300000) return;  // only a recent round-trip
    var y = data.y, start = Date.now();
    // livemarket runs SEVERAL applyFilters() re-renders while it loads (data
    // arrives, realtime echoes, rmbr:ready…), any of which can reset the scroll
    // AFTER we first land on y. So don't stop at the first success — keep
    // re-asserting the saved position (only when we've drifted off it, so we
    // never fight the user) for a short window until it stays put.
    var stopUserScroll = function () {};
    var timer = setInterval(function () {
        // Batched rendering: the page may not be tall enough to reach the saved
        // position yet — keep rendering pages until it is (or we run out).
        if (typeof _lcRenderNextBatch === 'function' && _lcRenderPool && _lcRenderedCount < _lcRenderPool.length && _lmMaxScrollable() < y - 4) _lcRenderNextBatch();
        if (_lmMaxScrollable() >= y - 4 && Math.abs(_lmScrollNow() - y) > 4) _lmScrollTo(y);
        if (Date.now() - start > 4000) {
            if (_lmMaxScrollable() >= y - 4) _lmScrollTo(y);   // final landing
            clearInterval(timer); stopUserScroll();
        }
    }, 50);
    // As soon as the user scrolls, stop re-asserting so we don't fight them (bounce).
    stopUserScroll = _lmStopRestoreOnUserScroll(function () { clearInterval(timer); });
})();
// If the page IS bfcache-restored (scroll already intact), drop the stash so it
// can't wrongly reposition a later fresh reload (e.g. a pull-to-refresh).
window.addEventListener('pageshow', function (e) {
    if (e && e.persisted) { try { sessionStorage.removeItem('lmReturnScroll'); } catch (er) {} }
});

// ── Category helpers ──────────────────────────────
const CAT_CLASS = {
    "FOR SALE": "cat-sale", "FOR RENT": "cat-rent", "FOR LEASE": "cat-lease",
    "WILLING TO BUY": "cat-wbuy", "WILLING TO RENT": "cat-wrent", "WILLING TO LEASE": "cat-wlease"
};

function catTag(cat) {
    return `<span class="cat-tag ${CAT_CLASS[cat] || ''}"><span class="cat-dot"></span>${cat}</span>`;
}

// ── Status label helpers ──────────────────────────
// When a post is marked done, the completion word on the diagonal ribbon depends
// on what kind of post it was: a For Sale unit is "Sold", a For Rent unit
// "Rented", a For Lease unit "Leased", a Willing to Buy post "Bought", and
// Willing to Rent/Lease "Rented"/"Leased". Willing (demand-side) posts get a
// GREEN ribbon; supply-side For Sale/Rent/Lease posts get a RED ribbon.
const COMPLETION_LABELS = {
    "FOR SALE": "Sold", "FOR RENT": "Rented", "FOR LEASE": "Leased",
    "WILLING TO BUY": "Bought", "WILLING TO RENT": "Rented", "WILLING TO LEASE": "Leased"
};
function completionLabel(category) {
    return COMPLETION_LABELS[(category || '').toUpperCase().trim()] || 'Sold';
}
function isWillingCategory(category) {
    return (category || '').toUpperCase().trim().startsWith('WILLING');
}

function buildFMVBadge(fmvResult) {
    // FMV is ADMIN-ONLY (Nexus spec §9 / §22): the user-facing FMV badge is
    // intentionally suppressed. The robust Nexus FMV lives in the Admin panel.
    // Reversible: set window.NEXUS_USER_FMV = true to re-expose FMV to users.
    if (!window.NEXUS_USER_FMV) return '';
    if (!fmvResult) return '';
    try {
        const { fmvFormatted, diffStr } = formatFMV(fmvResult);
        return `<div class="fmv-badge ${fmvResult.verdictClass}">
            <i class="fas fa-chart-bar"></i>
            FMV ~${fmvFormatted}
            <span class="fmv-diff">${diffStr}</span>
            <span class="fmv-verdict">${fmvResult.verdict}</span>
        </div>`;
    } catch(e) { return ''; }
}

function safeText(str) {
    return (str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\n/g, '<br>');
}

// Portal auto-repost (2026-12-08, user request): every post comes back to the
// top of the Portal every 3 days. A post counts as "reposted" at day 3, 6, 9 …
// after it was created; the Portal sorts by that time, so an older post jumps
// back up. Worked out from created_at alone, so every viewer sees the same order
// with no database change, no scheduled job and no new match alert. A completed
// (sold) post is never reposted. The ONE source for the Portal's post time —
// the sorts in applyFilters() and the card's time line both read it.
const PORTAL_REPOST_DAYS = 3;
function portalPostedAt(listing, now) {
    const t = new Date(listing && listing.created_at).getTime();
    if (!isFinite(t)) return 0;
    if (listing.status === 'sold') return t;
    const period = PORTAL_REPOST_DAYS * 86400000;
    const age = (now == null ? Date.now() : now) - t;
    if (age < period) return t;
    return t + Math.floor(age / period) * period;
}
// The card's time line: "2h ago", or "Reposted · 2h ago" once a post has been
// brought back to the top.
function portalTimeLabel(listing) {
    const at = portalPostedAt(listing);
    const t = new Date(listing && listing.created_at).getTime();
    if (!at || !isFinite(t) || at === t) return timeAgo(listing && listing.created_at);
    return 'Reposted · ' + timeAgo(new Date(at).toISOString());
}

function timeAgo(dateStr) {
    const diff = Date.now() - new Date(dateStr);
    const m = Math.floor(diff / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ago`;
    const d = Math.floor(h / 24);
    if (d < 7) return `${d}d ago`;
    return new Date(dateStr).toLocaleDateString('en-PH', { month: 'short', day: 'numeric' });
}

const _lbStore = {};
// A broken featured image falls back to the placeholder; a broken thumbnail
// removes itself so the strip never shows empty boxes.
function lcFeatErr(img) {
    const p = img.parentElement; img.style.display = 'none';
    if (p && !p.querySelector('.lc-featured-ph')) {
        p.classList.add('lc-featured-empty');
        const d = document.createElement('div');
        d.className = 'lc-featured-ph'; d.innerHTML = '<i class="fas fa-image"></i>';
        p.appendChild(d);
    }
}
function lcThumbErr(img) { const b = img.closest('.lc-thumb'); if (b) b.remove(); }

// ── Portal cover photo ────────────────────────────
// A Portal post shows exactly ONE image: the user's chosen Cover Photo. The cover
// designation lives in its own column (cover_image_url); for older posts saved
// before that column existed we fall back to the first uploaded image. All other
// photos are kept and only surface on the Listing Detail page.
function coverImageUrl(listing) {
    const cover = (listing.cover_image_url || '').trim();
    if (cover) return cover;
    const imgs = (listing.image_urls?.length ? listing.image_urls : (listing.image_url ? [listing.image_url] : []))
        .filter(u => u && typeof u === 'string' && u.trim());
    return imgs[0] || '';
}
// If the cover fails to load, drop the whole cover block so the post stays clean.
function lcCoverErr(img) { const w = img.closest('.lc-cover'); if (w) w.remove(); }

// Photos column: an ADAPTIVE two-part layout. The top is a vertical stack of
// one-or-more large images; the rest fall into a horizontally scrollable
// thumbnail strip below. How many images are shown large is decided at runtime
// by adaptPhotoLayout() so the photo column's height tracks the Property
// Information beside it (short info → 1 large photo, tall info → 2, 3, …).
// data-idx on every element is the ORIGINAL image index, so the lightbox
// (and thumbnail⇄large swaps) stay correct regardless of the split.
// (The category pill lives in the card's top section now, not over the image.)
function imagesHtml(listing) {
    const imgs = (listing.image_urls?.length ? listing.image_urls : (listing.image_url ? [listing.image_url] : []))
        .filter(u => u && typeof u === 'string' && u.trim());
    const key = listing.id || ('k' + Math.random().toString(36).slice(2));
    _lbStore[key] = imgs;
    if (!imgs.length) {
        return `<div class="lc-photos" data-lbkey="${key}">
            <div class="lc-featured-stack">
                <div class="lc-featured lc-featured-empty">
                    <div class="lc-featured-ph"><i class="fas fa-image"></i></div>
                </div>
            </div>
        </div>`;
    }
    // Start with a single large image; adaptPhotoLayout() grows the stack once
    // the card is laid out and the info height is known.
    return `<div class="lc-photos" data-lbkey="${key}" data-large="1">${photoInnerHtml(imgs, 1)}</div>`;
}

// Interior of .lc-photos for a given split: the first `largeCount` images as a
// stacked column of big photos, the remainder as a thumbnail strip.
function photoInnerHtml(imgs, largeCount) {
    largeCount = Math.max(1, Math.min(largeCount, imgs.length));
    const large = imgs.slice(0, largeCount).map((u, i) =>
        `<div class="lc-featured" data-idx="${i}">
            <img loading="lazy" decoding="async" class="lc-featured-img" src="${u}" onerror="lcFeatErr(this)">
        </div>`).join('');
    const rest = imgs.slice(largeCount);
    const thumbs = rest.length
        ? `<div class="lc-thumbs">${rest.map((u, j) => {
            const idx = largeCount + j;
            return `<button class="lc-thumb" data-idx="${idx}" aria-label="Show photo ${idx + 1}"><img loading="lazy" decoding="async" src="${u}" onerror="lcThumbErr(this)"></button>`;
          }).join('')}</div>`
        : '';
    return `<div class="lc-featured-stack" data-active="0">${large}</div>${thumbs}`;
}

// Wire the photo column: clicking a large image opens the lightbox at that
// photo (and marks its slot "active"); clicking a thumbnail swaps it into the
// currently-active large slot (the displaced large photo drops back into the
// strip). Re-called after every adaptive rebuild.
function attachPhotoHandlers(imgWrap, key) {
    const store = _lbStore[key] || [];
    const stack = imgWrap.querySelector('.lc-featured-stack');
    const larges = imgWrap.querySelectorAll('.lc-featured');
    larges.forEach((slot, pos) => {
        if (slot.classList.contains('lc-featured-empty')) return;
        slot.addEventListener('click', e => {
            e.stopPropagation();
            if (stack) stack.dataset.active = String(pos);
            openLightbox(key, parseInt(slot.dataset.idx || '0', 10));
        });
    });
    imgWrap.querySelectorAll('.lc-thumb').forEach(thumb => {
        thumb.addEventListener('click', e => {
            e.stopPropagation();
            const activePos = parseInt(stack?.dataset.active || '0', 10);
            const slot = larges[activePos] || larges[0];
            if (!slot) return;
            const slotImg = slot.querySelector('.lc-featured-img');
            const thumbImg = thumb.querySelector('img');
            const li = parseInt(slot.dataset.idx || '0', 10);
            const ti = parseInt(thumb.dataset.idx || '0', 10);
            if (!slotImg || !thumbImg || !store[ti] || !store[li]) return;
            slotImg.src = store[ti]; slot.dataset.idx = String(ti);
            thumbImg.src = store[li]; thumb.dataset.idx = String(li);
        });
    });
}

// Decide how many large images best fill the Property Information height, and
// rebuild the photo column if that count changed. Each large image is 4:3, so
// its height is known from the column width (no need to wait for image loads).
function adaptPhotoLayout(card) {
    const imgWrap = card.querySelector('.lc-photos');
    const info = card.querySelector('.lc-col-info');
    if (!imgWrap || !info) return;
    const key = imgWrap.dataset.lbkey;
    const imgs = _lbStore[key] || [];
    if (imgs.length <= 1) return; // nothing to redistribute
    const stack = imgWrap.querySelector('.lc-featured-stack');
    const w = stack ? stack.clientWidth : 0;
    if (!w) return;
    const imgH = w * 3 / 4;   // .lc-featured aspect-ratio is 4 / 3
    const GAP = 10;           // must match .lc-featured-stack gap
    const thumbEl = imgWrap.querySelector('.lc-thumbs');
    const THUMB = thumbEl ? thumbEl.offsetHeight + 12 : 74; // strip height reserve
    const target = info.offsetHeight;
    // Round to the nearest number of large images that fills the info height.
    let n = Math.max(1, Math.round((target + GAP) / (imgH + GAP)));
    // If some photos will remain as thumbnails, that strip eats into the height
    // budget — recompute leaving room for it.
    if (n < imgs.length) {
        n = Math.max(1, Math.round((target - THUMB + GAP) / (imgH + GAP)));
    }
    n = Math.max(1, Math.min(n, imgs.length));
    if (n === parseInt(imgWrap.dataset.large || '1', 10)) return;
    imgWrap.innerHTML = photoInnerHtml(imgs, n);
    imgWrap.dataset.large = String(n);
    attachPhotoHandlers(imgWrap, key);
}

let _lbImgs = [], _lbIdx = 0;
// Zoom / pan state for the current lightbox image.
let _lbScale = 1, _lbTx = 0, _lbTy = 0;

function _lbApplyTransform() {
    const img = document.getElementById('lmLbImg');
    if (!img) return;
    img.style.transform = `translate(${_lbTx}px, ${_lbTy}px) scale(${_lbScale})`;
    img.classList.toggle('is-zoomed', _lbScale > 1);
}
function _lbResetZoom() { _lbScale = 1; _lbTx = 0; _lbTy = 0; _lbApplyTransform(); }

function _lbShow(idx) {
    _lbIdx = (idx + _lbImgs.length) % _lbImgs.length;
    const img = document.getElementById('lmLbImg');
    _lbResetZoom();
    img.src = _lbImgs[_lbIdx];
    document.getElementById('lmLbCounter').textContent = `${_lbIdx + 1} / ${_lbImgs.length}`;
}

function openLightbox(key, idx) {
    _lbImgs = _lbStore[key] || [];
    if (!_lbImgs.length) return;
    const lb = document.getElementById('lmLightbox');
    document.getElementById('lmLbPrev').style.display = _lbImgs.length > 1 ? 'flex' : 'none';
    document.getElementById('lmLbNext').style.display = _lbImgs.length > 1 ? 'flex' : 'none';
    _lbShow(idx);
    lb.classList.add('open');
    _initLightboxGestures();
}
function closeLightbox() { _lbResetZoom(); document.getElementById('lmLightbox').classList.remove('open'); }
function lbNav(dir) { _lbShow(_lbIdx + dir); }

document.addEventListener('keydown', e => {
    if (!document.getElementById('lmLightbox')?.classList.contains('open')) return;
    if (e.key === 'ArrowLeft') lbNav(-1);
    else if (e.key === 'ArrowRight') lbNav(1);
    else if (e.key === 'Escape') closeLightbox();
});

// Gesture support: pinch-zoom + double-tap zoom + pan on mobile, wheel + double
// -click zoom on desktop, and horizontal swipe to navigate when not zoomed.
// Wired once, lazily, the first time the lightbox opens.
let _lbGesturesReady = false;
function _initLightboxGestures() {
    if (_lbGesturesReady) return;
    const img = document.getElementById('lmLbImg');
    const stage = document.getElementById('lmLightbox');
    if (!img || !stage) return;
    _lbGesturesReady = true;

    const pts = new Map();
    let startDist = 0, startScale = 1, startTx = 0, startTy = 0;
    let panStartX = 0, panStartY = 0, swipeStartX = 0, moved = false;

    const dist = () => { const a = [...pts.values()]; return Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y); };

    img.addEventListener('pointerdown', e => {
        e.preventDefault();
        img.setPointerCapture(e.pointerId);
        pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
        moved = false;
        if (pts.size === 2) { startDist = dist(); startScale = _lbScale; }
        else { panStartX = e.clientX - _lbTx; panStartY = e.clientY - _lbTy; swipeStartX = e.clientX; }
    });

    img.addEventListener('pointermove', e => {
        if (!pts.has(e.pointerId)) return;
        pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
        moved = true;
        if (pts.size === 2) {
            const s = Math.min(5, Math.max(1, startScale * (dist() / (startDist || 1))));
            _lbScale = s; if (s === 1) { _lbTx = 0; _lbTy = 0; } _lbApplyTransform();
        } else if (_lbScale > 1) {
            _lbTx = e.clientX - panStartX; _lbTy = e.clientY - panStartY; _lbApplyTransform();
        }
    });

    const up = e => {
        if (!pts.has(e.pointerId)) return;
        const wasZoomed = _lbScale > 1, only = pts.size === 1;
        const dx = e.clientX - swipeStartX;
        pts.delete(e.pointerId);
        if (pts.size < 2) startDist = 0;
        // Swipe to navigate only when not zoomed and it was a single-pointer drag
        if (only && !wasZoomed && moved && Math.abs(dx) > 60 && _lbImgs.length > 1) {
            lbNav(dx < 0 ? 1 : -1);
        }
    };
    img.addEventListener('pointerup', up);
    img.addEventListener('pointercancel', up);

    // Double-click / double-tap toggles zoom
    img.addEventListener('dblclick', e => {
        e.preventDefault();
        if (_lbScale > 1) _lbResetZoom();
        else { _lbScale = 2.5; _lbApplyTransform(); }
    });

    // Desktop wheel zoom
    stage.addEventListener('wheel', e => {
        if (!stage.classList.contains('open')) return;
        e.preventDefault();
        _lbScale = Math.min(5, Math.max(1, _lbScale - Math.sign(e.deltaY) * 0.25));
        if (_lbScale === 1) { _lbTx = 0; _lbTy = 0; }
        _lbApplyTransform();
    }, { passive: false });
}

function avatarFallback(name) {
    return `https://ui-avatars.com/api/?name=${encodeURIComponent(name || 'User')}&background=32cd32&color=fff`;
}

// PARTNER_MAP moved to match-engine.js (window.RM_MATCH), aliased at top.

// ── Pinned listings (ACCOUNT-LEVEL, realtime-synced) ─────────────────────
// Pins live per-account in the `pinned_listings` table (PK user_id+listing_id,
// so no duplicate rows), NOT per-device. A signed-in user has ONE shared pinned
// set across desktop, mobile and every other session. localStorage is kept only
// as a FIRST-PAINT cache — loadPinnedIds() always overwrites it with the backend
// truth, so a stale device can never win. A realtime subscription keeps every
// device in sync with no refresh and no polling.
//   Requires pinned-listings-migration.sql.
let _pinnedIds = (function () {
    try { return new Set(JSON.parse(localStorage.getItem('rm_pinned') || '[]').map(String)); }
    catch { return new Set(); }
})();
let _pinUserId = null;
let _pinsChannel = null;

// Synchronous source of truth for all render paths (card render, applyFilters,
// menu label). Reads the in-memory Set — seeded from localStorage for instant
// first paint, then corrected by the backend fetch.
function getPinnedIds() { return [..._pinnedIds]; }

function _persistPinCache() {
    try { localStorage.setItem('rm_pinned', JSON.stringify([..._pinnedIds])); } catch (e) {}
}

// Reflect a single pin-state change in the UI: flip the on-card "Pinned" badge on
// every rendered copy of the card (Portal grid + open AI Match Engine view) and,
// if a Pinned toggle is active, re-filter so the card appears/disappears live.
// Shared by the local toggle and by realtime events from other devices.
function _applyPinUI(id, pinned) {
    id = String(id);
    document.querySelectorAll('[id="lc-' + id + '"]').forEach(c => c.classList.toggle('is-pinned', pinned));
    if (marketPinned || myListingsPinned || aiMatchesPinned) applyFilters();
}

// Pull the account's pins from the backend (source of truth) and start the
// realtime subscription. Called once during init; safe to call again.
async function loadPinnedIds() {
    try {
        const { data: auth } = await _sb.auth.getUser();
        _pinUserId = auth?.user?.id || null;
    } catch (e) { _pinUserId = null; }
    if (!_pinUserId) return;                         // not signed in — nothing to sync
    try {
        const { data, error } = await _sb.from('pinned_listings')
            .select('listing_id').eq('user_id', _pinUserId);
        if (error) throw error;
        // Backend wins: replace the whole cache (drops any stale local-only pins).
        _pinnedIds = new Set((data || []).map(r => String(r.listing_id)));
        _persistPinCache();
        // Re-sync every already-rendered card's badge to the fresh truth, then
        // re-filter if a Pinned view is currently active.
        document.querySelectorAll('[id^="lc-"]').forEach(c => {
            const cid = c.id.slice(3);
            c.classList.toggle('is-pinned', _pinnedIds.has(cid));
        });
        if (marketPinned || myListingsPinned || aiMatchesPinned) applyFilters();
    } catch (e) {
        console.warn('[Portal] pin load failed — run pinned-listings-migration.sql', e);
    }
    subscribePortalPins();
}

// Realtime: a pin/unpin on ANY of this account's devices updates the others live.
// Scoped to the authenticated user (filter user_id=eq.<me>) so User A never
// receives User B's pin changes. Own writes echo back here too, but the Set
// membership guard makes them no-ops (no duplicate cards, no flicker).
function subscribePortalPins() {
    if (_pinsChannel || !_pinUserId || typeof _sb === 'undefined' || !_sb.channel) return;
    try {
        _pinsChannel = _sb.channel('portal-pins')
            .on('postgres_changes',
                { event: 'INSERT', schema: 'public', table: 'pinned_listings', filter: `user_id=eq.${_pinUserId}` },
                payload => {
                    const id = String(payload.new.listing_id);
                    if (_pinnedIds.has(id)) return;          // de-dupe repeat/own events
                    _pinnedIds.add(id); _persistPinCache(); _applyPinUI(id, true);
                })
            .on('postgres_changes',
                { event: 'DELETE', schema: 'public', table: 'pinned_listings', filter: `user_id=eq.${_pinUserId}` },
                payload => {
                    const id = String(payload.old.listing_id);
                    if (!_pinnedIds.has(id)) return;
                    _pinnedIds.delete(id); _persistPinCache(); _applyPinUI(id, false);
                })
            .subscribe(status => {
                if (status === 'CHANNEL_ERROR') console.warn('[Portal] pins realtime unavailable — run pinned-listings-migration.sql');
            });
    } catch (e) { console.warn('subscribePortalPins failed', e); }
}

// Pin / unpin a listing for the account. Optimistic: the current device updates
// instantly, then the backend write persists it and realtime propagates it to
// the user's other devices. The (user_id, listing_id) PK / upsert prevents
// duplicate rows even under rapid pin/unpin; a failed write rolls the UI back so
// it always matches the true backend state.
async function togglePin(listingId, btn) {
    const id = String(listingId);
    const pinning = !_pinnedIds.has(id);
    // Optimistic local update — instant feedback on this device.
    if (pinning) _pinnedIds.add(id); else _pinnedIds.delete(id);
    _persistPinCache();
    if (btn) btn.innerHTML = `<i class="fas fa-thumbtack ${pinning ? 'pinned-icon' : ''}"></i><span>${pinning ? 'Unpin' : 'Pin'}</span>`;
    _applyPinUI(id, pinning);

    if (!_pinUserId) {
        try { const { data: auth } = await _sb.auth.getUser(); _pinUserId = auth?.user?.id || null; } catch (e) {}
    }
    if (!_pinUserId) return;   // not signed in (shouldn't happen in Portal) — local only

    try {
        if (pinning) {
            // Upsert keeps (user_id, listing_id) unique — never a duplicate pin row.
            const { error } = await _sb.from('pinned_listings')
                .upsert({ user_id: _pinUserId, listing_id: id }, { onConflict: 'user_id,listing_id', ignoreDuplicates: true });
            if (error) throw error;
        } else {
            const { error } = await _sb.from('pinned_listings')
                .delete().eq('user_id', _pinUserId).eq('listing_id', id);
            if (error) throw error;
        }
    } catch (e) {
        // Roll back so the UI matches the backend (the source of truth).
        console.warn('[Portal] pin write failed, reverting', e);
        if (pinning) _pinnedIds.delete(id); else _pinnedIds.add(id);
        _persistPinCache();
        _applyPinUI(id, !pinning);
    }
}

// ── Listing card kebab menu (pin / dismiss / delete) ──
// While a card menu is open, LOCK the page from scrolling so the menu (a fixed
// overlay pinned to the kebab button) stays anchored and the post underneath
// can't move out from under it. overflow:hidden stops wheel/programmatic scroll;
// the non-passive touchmove blocker stops iOS touch/momentum scroll (except
// inside the menu itself, in case it ever needs to scroll). Restored on close.
// ONE page-scroll lock for everything that covers the page (2026-12-09: shared by
// the post menu sheet, Post a Listing / Edit Post and Edit Profile — user: "the back
// should not be scrollable"). Each open cover registers the area INSIDE it that may
// still scroll; every other scroll gesture is cancelled.
// Prevent scrolling by cancelling the scroll GESTURES, not by toggling
// overflow:hidden on <html>/<body>. Toggling overflow on a scrolled page
// reflows the sticky top bar, nudging it down when the sheet opens on the
// topmost post. Blocking touchmove (mobile) + wheel (desktop) locks the page
// without any layout change.
const _rmScrollLocks = {};   // cover name → selector of the area inside it that may scroll
function _rmBlockPageScroll(ev) {
    const t = ev.target;
    if (t && t.closest) {
        for (const k in _rmScrollLocks) if (t.closest(_rmScrollLocks[k])) return;
    }
    if (ev.cancelable) ev.preventDefault();
}
function rmLockPageScroll(name, allowSelector) {
    const first = !Object.keys(_rmScrollLocks).length;
    _rmScrollLocks[name] = allowSelector;
    if (!first) return;
    document.addEventListener('touchmove', _rmBlockPageScroll, { passive: false });
    document.addEventListener('wheel', _rmBlockPageScroll, { passive: false });
}
function rmUnlockPageScroll(name) {
    if (!(name in _rmScrollLocks)) return;
    delete _rmScrollLocks[name];
    if (Object.keys(_rmScrollLocks).length) return;
    document.removeEventListener('touchmove', _rmBlockPageScroll, { passive: false });
    document.removeEventListener('wheel', _rmBlockPageScroll, { passive: false });
}
// The post menu sheet: scrolling inside the menu itself is still allowed.
function _lcLockScroll() { rmLockPageScroll('lcMenu', '.lc-menu'); }
function _lcUnlockScroll() { rmUnlockPageScroll('lcMenu'); }

// ── Post 3-dot menu → Facebook-style BOTTOM SHEET ────────────────────────
// The kebab menu opens as a full-width sheet that slides up from the bottom over
// a dimmed backdrop (like the "Save post / Report" sheet on Facebook), instead of
// a small dropdown pinned to the button. The card's transform used to trap a
// fixed dropdown and it was easy to clip/misplace; a bottom sheet is always fully
// visible, has big tap targets, and freezes the page behind it. The menu's EXISTING
// items (with their onclick handlers) are moved into the sheet — options and
// behaviour are unchanged.
function _lcEnsureSheet() {
    let ov = document.getElementById('lcSheetOverlay');
    if (ov) return ov;
    const st = document.createElement('style');
    st.textContent =
        '#lcSheetOverlay{position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0);display:none;align-items:flex-end;justify-content:center;transition:background .22s ease;}'
      + '#lcSheetOverlay.lc-sheet-open{background:rgba(0,0,0,.45);}'
      + '#lcSheet{background:var(--white,#fff);border-radius:22px 22px 0 0;width:100%;max-width:540px;padding:6px 12px calc(20px + env(safe-area-inset-bottom));box-shadow:0 -8px 34px rgba(15,23,42,.22);transform:translateY(101%);transition:transform .26s cubic-bezier(.2,.8,.2,1);}'
      + '#lcSheetOverlay.lc-sheet-open #lcSheet{transform:translateY(0);}'
      + '#lcSheetGrip{width:40px;height:5px;background:#d7dde5;border-radius:5px;margin:10px auto 6px;}'
      + '#lcSheetBody .lc-menu{display:block !important;position:static !important;border:0;box-shadow:none;min-width:0;background:transparent;overflow:visible;padding:4px 0;}'
      + '#lcSheetBody .lc-menu-item{padding:17px 12px;font-size:16px;gap:16px;border-radius:12px;}'
      + '#lcSheetBody .lc-menu-item i{font-size:18px;width:22px;}'
      + '#lcSheetBody .lc-menu-item:active{background:#eef2f7;}'
      + 'html[data-theme="dark"] #lcSheet{background:#1e293b;}'
      + 'html[data-theme="dark"] #lcSheetBody .lc-menu-item:active{background:#0f172a;}'
      // Desktop: keep the bottom sheet (slides up from the bottom), but center it
      // over the Portal CONTENT area — offset past the 240px left sidebar so it lines
      // up with the navbar, instead of being centered on the whole viewport.
      + '@media (min-width:769px){'
      +   '#lcSheetOverlay{padding-left:240px;}'
      + '}';
    document.head.appendChild(st);
    ov = document.createElement('div');
    ov.id = 'lcSheetOverlay';
    ov.innerHTML = '<div id="lcSheet"><div id="lcSheetGrip"></div><div id="lcSheetBody"></div></div>';
    ov.addEventListener('click', function (e) { if (e.target === ov) closeLcMenu(); });
    document.body.appendChild(ov);
    return ov;
}

// Close the open sheet: slide it down, fade the backdrop, then return the menu to
// its card and restore scrolling. Idempotent (safe to call when nothing is open).
function _lcCloseMenu(menu) {
    const ov = document.getElementById('lcSheetOverlay');
    if (!ov || ov.style.display === 'none') { _lcUnlockScroll(); return; }
    const body = document.getElementById('lcSheetBody');
    const m = (menu && menu.parentNode === body) ? menu : (body ? body.querySelector('.lc-menu') : null);
    ov.classList.remove('lc-sheet-open');
    ov.__lcId = null;
    setTimeout(function () {
        if (m) {
            m.classList.remove('open');
            if (m.__lcHome && m.__lcHome.isConnected) m.__lcHome.appendChild(m);
            else if (m.parentNode === body) m.remove();   // card re-rendered → drop orphan
            m.__lcHome = null;
        }
        ov.style.display = 'none';
    }, 260);
    _lcUnlockScroll();
}

function toggleLcMenu(id, e) {
    if (e) e.stopPropagation();
    const menu = document.getElementById('lcmenu-' + id);
    if (!menu) return;
    const ov = document.getElementById('lcSheetOverlay');
    // Tapping the same post's kebab while its sheet is open toggles it closed.
    if (ov && ov.style.display !== 'none' && String(ov.__lcId) === String(id)) { closeLcMenu(); return; }
    document.querySelectorAll('.lc-menu.open').forEach(_lcCloseMenu);   // close any other
    const sheet = _lcEnsureSheet();
    const box = document.getElementById('lcSheetBody');
    menu.__lcHome = menu.parentNode;
    menu.classList.add('open');
    box.appendChild(menu);                 // move the REAL menu (keeps its item handlers)
    sheet.__lcId = id;
    sheet.style.display = 'flex';
    _lcLockScroll();
    requestAnimationFrame(function () { requestAnimationFrame(function () { sheet.classList.add('lc-sheet-open'); }); });
}
function closeLcMenu(id) {
    _lcCloseMenu(id != null ? document.getElementById('lcmenu-' + id) : null);
}
function togglePinMenu(listingId, item) {
    togglePin(listingId, null);
    const pinned = getPinnedIds().includes(String(listingId));
    if (item) item.innerHTML = `<i class="fas fa-thumbtack"></i> <span>${pinned ? 'Unpin' : 'Pin'}</span>`;
    closeLcMenu(listingId);
}

// (Removed setListingStatus — the "In Negotiation" status toggle was taken off
//  Portal posts, so nothing sets the negotiation status anymore. Sold is handled
//  by the markListingSold flow below.)

// ── Sold workflow ───────────────────────────────────
// Marking a listing Sold is PERMANENT: a SOLD ribbon shows for 24 hours, then
// the listing is auto-deleted everywhere. Before it disappears a permanent Sold
// record is kept for the Admin panel. Shared by the Portal and the Dashboard
// (both render listing cards via buildListingCard), so the flow lives here.
const SOLD_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

// Bottom-sheet confirmation before a sale is committed (matches deleteListing).
function confirmMarkSold(listingId, btn) {
    // Subtle UI tap feedback when the Sold/Leased/Rented/Bought button is pressed.
    if (window.RMSound) RMSound.play('tap');
    // Category-aware completion word — Sold / Rented / Leased / Bought — so the
    // sheet copy matches the post type (e.g. a Willing to Buy post reads "Bought").
    const _l = (typeof allListings !== 'undefined' ? allListings : []).find(l => String(l.id) === String(listingId));
    const word = completionLabel(_l ? _l.category : '');
    let overlay = document.getElementById('markSoldOverlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'markSoldOverlay';
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:9999;display:flex;align-items:flex-end;justify-content:center;';
        overlay.innerHTML = `
            <div style="background:#fff;border-radius:20px 20px 0 0;padding:24px 20px 36px;width:100%;max-width:480px;box-shadow:0 -4px 30px rgba(0,0,0,0.15);">
                <div style="width:40px;height:4px;background:#e2e8f0;border-radius:4px;margin:0 auto 20px;"></div>
                <div style="text-align:center;margin-bottom:20px;">
                    <div style="width:52px;height:52px;border-radius:50%;background:#f0fdf4;border:2px solid #86efac;display:flex;align-items:center;justify-content:center;margin:0 auto 12px;">
                        <i class="fas fa-check-circle" style="color:#16a34a;font-size:20px;"></i>
                    </div>
                    <div id="markSoldTitle" style="font-size:16px;font-weight:800;color:#0f172a;margin-bottom:8px;"></div>
                    <div id="markSoldDesc" style="font-size:13px;color:#64748b;line-height:1.55;"></div>
                </div>
                <button id="markSoldConfirmBtn" style="width:100%;height:44px;border-radius:12px;border:none;background:#16a34a;color:#fff;font-size:14px;font-weight:700;cursor:pointer;font-family:inherit;margin-bottom:10px;"></button>
                <button id="markSoldCancelBtn" style="width:100%;height:44px;border-radius:12px;border:1.5px solid #e2e8f0;background:#fff;color:#64748b;font-size:14px;font-weight:600;cursor:pointer;font-family:inherit;">Cancel</button>
            </div>`;
        overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
        document.body.appendChild(overlay);
        document.getElementById('markSoldCancelBtn').onclick = () => overlay.remove();
    }
    // The sheet is cached and reused, so refresh the category-aware copy each open.
    document.getElementById('markSoldTitle').textContent = `Mark this listing as ${word}?`;
    document.getElementById('markSoldDesc').innerHTML = `This action is <strong>permanent and cannot be undone.</strong><br>A <strong>${word}</strong> ribbon will appear on the listing for the next 24 hours. After 24 hours, the listing will be automatically deleted from realmate.`;
    const confirmBtn = document.getElementById('markSoldConfirmBtn');
    confirmBtn.disabled = false;
    confirmBtn.innerHTML = `Confirm ${word}`;
    confirmBtn.onclick = async () => {
        confirmBtn.disabled = true;
        confirmBtn.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i> Confirming…';
        const ok = await markListingSold(listingId);
        overlay.remove();
        if (!ok) { lmToast(`Failed to mark as ${word}`, 'fa-triangle-exclamation'); return; }
        lmToast(`Listing marked as ${word}`, 'fa-circle-check');
    };
}

// Commit the sale: save the permanent Admin record FIRST, then flip the listing
// to sold with a sold_at timestamp so the 24h countdown/auto-delete can run.
async function markListingSold(listingId) {
    const listing = allListings.find(l => String(l.id) === String(listingId));
    const soldAt = new Date().toISOString();

    // 1) Permanent Admin record — written before anything is destructive, so the
    //    history survives even if the delete happens on another device later.
    if (listing) await saveSoldRecord(listing, soldAt);

    // 2) Flip status. Include sold_at when the column exists; fall back to a
    //    status-only update so the ribbon still works before the migration runs.
    let { error } = await _sb.from('listings').update({ status: 'sold', sold_at: soldAt }).eq('id', listingId);
    if (error && /sold_at/i.test(error.message || '')) {
        ({ error } = await _sb.from('listings').update({ status: 'sold' }).eq('id', listingId));
    }
    if (error) return false;

    if (listing) { listing.status = 'sold'; listing.sold_at = soldAt; }
    // Nudge the other view (Profile ↔ Portal iframes) to re-sync this status now.
    try { localStorage.setItem('rm_listing_changed', JSON.stringify({ id: String(listingId), t: Date.now() })); } catch (e) {}

    if (document.getElementById('listingsGrid')) {
        applyFilters();
    } else {
        rerenderListingCardInPlace(listingId);
    }
    startSoldCountdowns();
    // The just-completed listing is now excluded from matching — re-record the
    // authoritative match set so this owner's Portal/Matches badges update at once.
    try { window.RMMatchAlert?.recordMatches([...buildMatchMap().keys()].map(String)); } catch (e) {}
    return true;
}

// Persist a permanent Sold record for the Admin panel. Idempotent per listing
// (upsert on listing_id), and never blocks the sale if the table isn't ready.
async function saveSoldRecord(listing, soldAt) {
    try {
        const del = new Date(new Date(soldAt).getTime() + SOLD_TTL_MS).toISOString();
        const { error } = await _sb.from('sold_records').upsert({
            listing_id: String(listing.id),
            seller:     listing.user_name || null,
            seller_id:  listing.user_id || null,
            category:   listing.category || null,
            content:    listing.content || null,
            image_urls: listing.image_urls || null,
            original:   listing,          // full snapshot of the original posting
            sold_at:    soldAt,
            delete_at:  del
        }, { onConflict: 'listing_id' });
        if (error) console.warn('[Sold] could not save admin record:', error.message);
    } catch (e) {
        console.warn('[Sold] could not save admin record:', e);
    }
}

// True once a sold listing has passed its 24h window and should be gone.
function isSoldExpired(listing) {
    if (listing.status !== 'sold' || !listing.sold_at) return false;
    return Date.now() - new Date(listing.sold_at).getTime() >= SOLD_TTL_MS;
}

// Hide expired sold listings from this viewer the moment they pass 24h. The
// deletion itself (stamp sold_records.deleted_at, delete the listing, archive
// on failure) runs on the server every few minutes:
// public.sweep_expired_sold_listings() via pg_cron (sold-sweep-server-migration.sql).
// The permanent Sold record was already written at confirmation time.
async function sweepExpiredSoldListings() {
    const expired = (allListings || []).filter(isSoldExpired);
    if (!expired.length) return;
    allListings = allListings.filter(l => !isSoldExpired(l));
}

// Live 24h countdown shown on every sold card (updates once a minute). When a
// card ticks past zero it triggers a sweep so it disappears without a reload.
function formatSoldRemaining(soldAt) {
    const ms = new Date(soldAt).getTime() + SOLD_TTL_MS - Date.now();
    if (ms <= 0) return '0h 0m';
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    return `${h}h ${m}m`;
}
function refreshSoldCountdowns() {
    const nodes = document.querySelectorAll('.sold-indicator[data-sold-at]');
    let anyExpired = false;
    nodes.forEach(node => {
        const soldAt = node.getAttribute('data-sold-at');
        const span = node.querySelector('.sold-countdown');
        if (!soldAt) { if (span) span.textContent = '24h 0m'; return; }
        if (new Date(soldAt).getTime() + SOLD_TTL_MS - Date.now() <= 0) anyExpired = true;
        if (span) span.textContent = formatSoldRemaining(soldAt);
    });
    if (anyExpired) {
        sweepExpiredSoldListings().then(() => {
            if (document.getElementById('listingsGrid')) applyFilters();
            else if (typeof reloadDashboardListings === 'function') reloadDashboardListings();
        });
    }
}
function startSoldCountdowns() {
    refreshSoldCountdowns();
    if (!window._soldCountdownTimer) {
        window._soldCountdownTimer = setInterval(refreshSoldCountdowns, 60000);
    }
}

// Replace a single already-rendered listing card with a fresh one built from
// the current in-memory listing (used off the Portal, e.g. the profile tab).
function rerenderListingCardInPlace(listingId) {
    const old = document.getElementById('lc-' + listingId);
    if (!old) return;
    const listing = allListings.find(l => String(l.id) === String(listingId));
    if (!listing) return;
    const count = (typeof matchCountMap !== 'undefined' && matchCountMap)
        ? (matchCountMap.get(String(listingId)) || 0) : 0;
    const fresh = buildListingCard(listing, null, null, count);
    old.replaceWith(fresh);
    requestAnimationFrame(() => fitCompletionSashes(fresh.parentElement || document));
}

// ── Swipe-to-reveal card actions ──────────────────
const SWIPE_BTN_WIDTH = 64;

function resetSwipe(el) {
    const content = el.closest('.listing-card')?.querySelector('.lc-swipe-content');
    if (content) { content.style.transition = 'transform 0.2s ease'; content.style.transform = 'translateX(0)'; }
}

function closeAllSwipes(except = null) {
    document.querySelectorAll('.lc-swipe-content').forEach(c => {
        if (c !== except) { c.style.transition = 'transform 0.2s ease'; c.style.transform = 'translateX(0)'; }
    });
}
document.addEventListener('click', (e) => {
    if (!e.target.closest('.lc-swipe-content') && !e.target.closest('.lc-swipe-actions')) closeAllSwipes();
    // The open menu now lives on <body> (portaled out of its card), so also treat
    // clicks inside .lc-menu as "inside" — otherwise this would close it before a
    // menu item's own handler runs.
    if (!e.target.closest('.lc-menu-wrap') && !e.target.closest('.lc-menu')) document.querySelectorAll('.lc-menu.open').forEach(_lcCloseMenu);
});

function attachSwipeHandlers(card) {
    const content = card.querySelector('.lc-swipe-content');
    const actions = card.querySelector('.lc-swipe-actions');
    if (!content || !actions) return;
    const maxSwipe = actions.querySelectorAll('.lc-swipe-btn').length * SWIPE_BTN_WIDTH;
    if (maxSwipe === 0) return;

    let startX = 0, startY = 0, currentX = 0, dragging = false, decided = false, isHorizontal = false;

    content.addEventListener('pointerdown', (e) => {
        if (e.target.closest('a,button,input,textarea')) return;
        startX = e.clientX; startY = e.clientY;
        const match = /translateX\((-?\d+(?:\.\d+)?)px\)/.exec(content.style.transform || '');
        currentX = match ? parseFloat(match[1]) : 0;
        dragging = true; decided = false; isHorizontal = false;
        content.style.transition = 'none';
    });

    content.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (!decided) {
            if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
            decided = true;
            isHorizontal = Math.abs(dx) > Math.abs(dy);
            if (isHorizontal) content.setPointerCapture(e.pointerId);
        }
        if (!isHorizontal) return;
        e.preventDefault();
        let next = currentX + dx;
        next = Math.max(-maxSwipe, Math.min(0, next));
        content.style.transform = `translateX(${next}px)`;
    });

    function endDrag(e) {
        if (!dragging) return;
        dragging = false;
        if (!isHorizontal) return;
        const dx = e.clientX - startX;
        const match = /translateX\((-?\d+(?:\.\d+)?)px\)/.exec(content.style.transform || '');
        const current = match ? parseFloat(match[1]) : 0;
        content.style.transition = 'transform 0.2s ease';
        const shouldOpen = current < -maxSwipe / 3 || dx < -40;
        content.style.transform = shouldOpen ? `translateX(${-maxSwipe}px)` : 'translateX(0)';
        if (shouldOpen) closeAllSwipes(content);
    }
    content.addEventListener('pointerup', endDrag);
    content.addEventListener('pointercancel', endDrag);
}

// Lightweight in-app toast (replaces browser alert()).
function lmToast(msg, icon) {
    let t = document.getElementById('lmToast');
    if (!t) {
        t = document.createElement('div');
        t.id = 'lmToast';
        t.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%) translateY(12px);display:inline-flex;align-items:center;gap:8px;max-width:calc(100vw - 32px);background:#0f172a;color:#fff;font-family:Inter,sans-serif;font-size:13px;font-weight:600;padding:11px 18px;border-radius:999px;box-shadow:0 12px 30px -8px rgba(15,23,42,0.55);opacity:0;transition:opacity .25s ease,transform .25s ease;z-index:100000;pointer-events:none;';
        document.body.appendChild(t);
    }
    const iconColor = /exclamation|triangle|xmark|times/.test(icon || '') ? '#f87171' : '#4ade80';
    t.innerHTML = (icon ? `<i class="fas ${icon}" style="color:${iconColor};"></i>` : '') + `<span>${msg}</span>`;
    requestAnimationFrame(() => { t.style.opacity = '1'; t.style.transform = 'translateX(-50%) translateY(0)'; });
    clearTimeout(window._lmToastT);
    window._lmToastT = setTimeout(() => { t.style.opacity = '0'; t.style.transform = 'translateX(-50%) translateY(12px)'; }, 2600);
}

// In-app delete confirmation (bottom sheet) — replaces browser confirm()/alert().
function deleteListing(listingId) {
    let overlay = document.getElementById('deleteListingOverlay');
    if (!overlay) {
        if (!document.getElementById('deleteListingOverlayCss')) {
            const dst = document.createElement('style');
            dst.id = 'deleteListingOverlayCss';
            // Desktop: keep it a bottom sheet but center over the Portal content area
            // (offset past the 240px left sidebar), matching the kebab menu sheet.
            dst.textContent = '@media (min-width:769px){#deleteListingOverlay{padding-left:240px;}}';
            document.head.appendChild(dst);
        }
        overlay = document.createElement('div');
        overlay.id = 'deleteListingOverlay';
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:9999;display:flex;align-items:flex-end;justify-content:center;';
        overlay.innerHTML = `
            <div id="deleteListingSheet" style="background:#fff;border-radius:20px 20px 0 0;padding:24px 20px 36px;width:100%;max-width:480px;box-shadow:0 -4px 30px rgba(0,0,0,0.15);">
                <div style="width:40px;height:4px;background:#e2e8f0;border-radius:4px;margin:0 auto 20px;"></div>
                <div style="text-align:center;margin-bottom:20px;">
                    <div style="width:52px;height:52px;border-radius:50%;background:#fff5f5;border:2px solid #fca5a5;display:flex;align-items:center;justify-content:center;margin:0 auto 12px;">
                        <i class="fas fa-trash" style="color:#ef4444;font-size:18px;"></i>
                    </div>
                    <div style="font-size:16px;font-weight:800;color:#0f172a;margin-bottom:6px;">Delete this listing?</div>
                    <div style="font-size:13px;color:#64748b;line-height:1.5;">This listing will be removed from the market. <strong>This cannot be undone.</strong></div>
                </div>
                <button id="deleteListingConfirmBtn" style="width:100%;height:44px;border-radius:12px;border:none;background:#ef4444;color:#fff;font-size:14px;font-weight:700;cursor:pointer;font-family:inherit;margin-bottom:10px;">Yes, Delete</button>
                <button id="deleteListingCancelBtn" style="width:100%;height:44px;border-radius:12px;border:1.5px solid #e2e8f0;background:#fff;color:#64748b;font-size:14px;font-weight:600;cursor:pointer;font-family:inherit;">Cancel</button>
            </div>`;
        overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
        document.body.appendChild(overlay);
        document.getElementById('deleteListingCancelBtn').onclick = () => overlay.remove();
    }
    const confirmBtn = document.getElementById('deleteListingConfirmBtn');
    confirmBtn.disabled = false;
    confirmBtn.innerHTML = 'Yes, Delete';
    confirmBtn.onclick = async () => {
        confirmBtn.disabled = true;
        confirmBtn.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i> Deleting…';
        const { error } = await _sb.from('listings').update({ archived: true }).eq('id', listingId);
        if (error) {
            overlay.remove();
            lmToast('Failed to delete listing', 'fa-triangle-exclamation');
            return;
        }
        allListings = (allListings || []).filter(l => String(l.id) !== String(listingId));
        if (typeof myListings !== 'undefined' && Array.isArray(myListings)) myListings = myListings.filter(l => String(l.id) !== String(listingId));
        overlay.remove();
        // Drop the card in WHICHEVER view this ran in (Portal grid or Profile list),
        // then re-render both local views so the originating page updates instantly.
        document.querySelectorAll('[id="lc-' + listingId + '"]').forEach(c => c.remove());
        if (document.getElementById('listingsGrid')) applyFilters();
        if (typeof reloadDashboardListings === 'function') { try { reloadDashboardListings(); } catch (e) {} }
        lmToast('Listing deleted', 'fa-circle-check');
        // Broadcast so the SAME listing drops from the other view live (Portal ↔
        // Profile), no manual refresh. livemarket.js runs in both, and the
        // listener below removes it + re-renders whichever view is showing.
        try { localStorage.setItem('rm_listing_deleted', JSON.stringify({ id: String(listingId), t: Date.now() })); } catch (e) {}
    };
}

// Live Portal ↔ Profile listing-deletion sync (same-origin storage event fires
// in the OTHER shell iframe/tab). Drops the listing from the in-memory pools,
// removes its card, and re-renders whichever listing view this page shows.
window.addEventListener('storage', function (e) {
    if (e.key !== 'rm_listing_deleted' || !e.newValue) return;
    try {
        var d = JSON.parse(e.newValue); if (!d || !d.id) return;
        var id = String(d.id);
        if (typeof allListings !== 'undefined' && Array.isArray(allListings)) allListings = allListings.filter(function (l) { return String(l.id) !== id; });
        if (typeof myListings !== 'undefined' && Array.isArray(myListings)) myListings = myListings.filter(function (l) { return String(l.id) !== id; });
        document.querySelectorAll('[id="lc-' + id + '"]').forEach(function (card) { card.remove(); });
        if (typeof applyFilters === 'function' && document.getElementById('listingsGrid')) applyFilters();
        if (typeof reloadDashboardListings === 'function') { try { reloadDashboardListings(); } catch (_) {} }
    } catch (_) {}
});

// Live Portal <-> Profile listing-EDIT sync: the same listing edited in one view
// updates in the other with no manual refresh. Re-fetch the authoritative row,
// merge it into the in-memory pools, and re-render whichever view this page shows.
window.addEventListener('storage', function (e) {
    if (e.key !== 'rm_listing_edited' || !e.newValue) return;
    try {
        var d = JSON.parse(e.newValue); if (!d || !d.id) return;
        var id = String(d.id);
        _sb.from('listings').select('*').eq('id', id).maybeSingle().then(function (r) {
            if (!r || !r.data) return;
            var merge = function (arr) {
                if (!Array.isArray(arr)) return;
                var i = arr.findIndex(function (l) { return String(l.id) === id; });
                if (i !== -1) arr[i] = Object.assign({}, arr[i], r.data);
            };
            if (typeof allListings !== 'undefined') merge(allListings);
            if (typeof myListings !== 'undefined') merge(myListings);
            if (typeof applyFilters === 'function' && document.getElementById('listingsGrid')) applyFilters();
            if (typeof reloadDashboardListings === 'function') { try { reloadDashboardListings(); } catch (_) {} }
        });
    } catch (_) {}
});

// (Removed buildStatusBadge / buildStatusButtons — the "In Negotiation" pill and
//  the old post-status button row are no longer shown on Portal posts. Completion
//  is handled by the bottom status button in buildActionBar.)

function buildOfferRow(listing) {
    const localUser = JSON.parse(localStorage.getItem('user'));
    if (!listing.user_id || listing.is_anonymous || (localUser && listing.user_name === localUser.name)) return '';
    const img   = (listing.image_urls || [])[0] || '';
    const safeN = (listing.user_name  || '').replace(/'/g, "\\'");
    const safeI = img.replace(/'/g, "\\'");
    const safeCat = (listing.category || '').replace(/'/g, "\\'");
    const safeId  = listing.id;
    const safeUid = listing.user_id;
    // Once a listing is sold it's off the market — no more offers. Show a
    // read-only Sold indicator in place of the Send Offer button.
    if (listing.status === 'sold') {
        return `<div class="listing-offer-row" onclick="event.stopPropagation()">
            <button class="listing-view-btn" onclick="lmOpenListing('${safeId}')">
                <i class="fas fa-arrow-up-right-from-square"></i> View Listing
            </button>
            <div class="sold-indicator sold-indicator-static${isWillingCategory(listing.category) ? ' sold-indicator-willing' : ''}">
                <i class="fas fa-check-circle"></i> <span>${completionLabel(listing.category)}</span>
            </div>
        </div>`;
    }
    return `<div class="listing-offer-row" onclick="event.stopPropagation()">
        <button class="listing-view-btn" onclick="lmOpenListing('${safeId}')">
            <i class="fas fa-arrow-up-right-from-square"></i> View Listing
        </button>
        <button class="listing-offer-btn" onclick="showOfferPopup('${safeId}','${safeUid}','${safeN}','${safeI}','${safeCat}',this)">
            <i class="fas fa-handshake"></i> Send Offer
        </button>
    </div>`;
}

// Preloaded offer counts — populated before cards render
window._offerCountMap = {};
// Every (listing_id|user_id) we've already counted. Offers are unique per user
// per listing (PK), so this set makes counting idempotent: a realtime INSERT and
// the sender's own local bump for the same offer are deduped instead of double-
// counted. Rebuilt from scratch on every preload.
window._offerRowKeys = new Set();
function _offerKey(listingId, userId) { return String(listingId) + '|' + String(userId); }

// Register one offer. Returns true only the FIRST time this exact offer is seen,
// bumping the per-listing count; subsequent calls for the same offer are no-ops.
function registerOffer(listingId, userId) {
    if (listingId == null || userId == null) return false;
    const key = _offerKey(listingId, userId);
    if (window._offerRowKeys.has(key)) return false;
    window._offerRowKeys.add(key);
    const k = String(listingId);
    window._offerCountMap[k] = (window._offerCountMap[k] || 0) + 1;
    return true;
}

async function preloadOfferCounts() {
    try {
        const resp = await fetch(
            `${supabaseUrl}/rest/v1/listing_offers?select=listing_id,user_id`,
            { headers: _lmAuthHeaders() }
        );
        const rows = await resp.json();
        if (!Array.isArray(rows)) return;
        window._offerCountMap = {};
        window._offerRowKeys = new Set();
        rows.forEach(r => registerOffer(r.listing_id, r.user_id));
    } catch(e) { console.warn('preloadOfferCounts error', e); }
}

// Live-update every rendered instance of a listing's offer count (the Market
// Intelligence "Offers Received" stat, the action-bar "🔥 N Offers Received"
// label, and the compact offer badge) in place — no card rebuild, no page
// reload. A listing can appear more than once (Live Market grid, Matches deep
// view, "your listing" card), so update them all.
function updateOfferUIForListing(listingId) {
    const id = String(listingId);
    const count = window._offerCountMap[id] || 0;
    document.querySelectorAll(`[id="lc-${id}"]`).forEach(card => {
        const stat = card.querySelector('.lc-market-intel .lc-stat-interactive');
        if (stat) {
            const num = stat.querySelector('.lc-stat-num');
            if (num) num.textContent = count;
            const lbl = stat.querySelector('.lc-stat-label');
            if (lbl) lbl.innerHTML = `<i class="fas fa-handshake"></i>Offer${count !== 1 ? 's' : ''} Received`;
        }
        const fire = card.querySelector('.lc-offers-fire');
        if (fire) fire.innerHTML = `<i class="fas fa-fire"></i> ${count} Offer${count !== 1 ? 's' : ''} Received`;
        const badgeNum = card.querySelector('.listing-offer-badge .offer-count-num');
        if (badgeNum) badgeNum.textContent = count;
    });
}

// Portal realtime: a new row in listing_offers means someone just sent an offer.
// Update the count/badge everywhere and, if the Offers Received sheet is open on
// that listing, slide the new offer in — all without a page reload. Uses the same
// postgres_changes system as chat/listings; requires listing_offers to be in the
// supabase_realtime publication (see listing-offers-realtime-migration.sql).
let _offersChannel = null;
function subscribePortalOffers() {
    if (_offersChannel || typeof _sb === 'undefined' || !_sb.channel) return;
    try {
        _offersChannel = _sb.channel('portal-offers')
            .on('postgres_changes',
                { event: 'INSERT', schema: 'public', table: 'listing_offers' },
                payload => {
                    const row = payload && payload.new;
                    if (!row) return;
                    // Idempotent: ignore if we already counted this exact offer
                    // (e.g. the sender's own client already bumped it locally).
                    const isNew = registerOffer(row.listing_id, row.user_id);
                    updateOfferUIForListing(row.listing_id);
                    if (isNew) appendOfferToModalIfOpen(row.listing_id, row.user_id, row.created_at);
                })
            .subscribe(status => {
                if (status === 'CHANNEL_ERROR') {
                    console.warn('[Portal] listing_offers realtime not available — run listing-offers-realtime-migration.sql');
                }
            });
    } catch (e) { console.warn('subscribePortalOffers failed', e); }
}

// Portal realtime: a listing was UPDATEd somewhere (most importantly, its owner
// marked it Sold/Bought/Rented/Leased). Merge the new server row into our
// in-memory pools and re-render so a now-completed listing drops out of AI
// Matches — and its match counts update — for EVERY viewer, with no page refresh.
// Requires listings in the supabase_realtime publication (listings-realtime-migration.sql).
let _listingsChannel = null;
function subscribePortalListings() {
    if (_listingsChannel || typeof _sb === 'undefined' || !_sb.channel) return;
    try {
        _listingsChannel = _sb.channel('portal-listings')
            .on('postgres_changes',
                { event: '*', schema: 'public', table: 'listings' },
                // Listen to INSERT + UPDATE (+ DELETE) so a match ADDED (new post) or
                // REMOVED (completed/archived/edited) updates the AI counters in real
                // time. handleListingRealtimeUpdate merges data + syncs counts only —
                // never a full grid rebuild. DELETE has no `new`, so pass `old` too.
                payload => handleListingRealtimeUpdate((payload && (payload.new || payload.old)), payload && payload.eventType))
            .subscribe(status => {
                if (status === 'CHANNEL_ERROR') {
                    console.warn('[Portal] listings realtime not available — run listings-realtime-migration.sql');
                }
            });
    } catch (e) { console.warn('subscribePortalListings failed', e); }
}

// Surgically refresh the AI-match counters after a data change WITHOUT a disruptive
// full grid rebuild (a blanket applyFilters() on every realtime echo is the old
// "Portal refreshes while I'm browsing" bug). Recompute the counts, then re-render
// ONLY the owner cards whose count actually changed, in place (scroll preserved), so
// the number on a post always matches what the engine would show. Returns the fresh
// matchMap (for match-alert bookkeeping). Fully defensive — any failure is swallowed
// so it can never break the Portal (counts still correct on the next render).
function syncMatchCountsUI() {
    var matchMap = null;
    try {
        var prev = new Map(matchCountMap);
        matchMap = buildMatchMap();                       // recomputes matchCountMap too
        var grid = document.getElementById('listingsGrid');
        var ledgerVisible = grid && (document.getElementById('ledgerView') || {}).style &&
                            document.getElementById('ledgerView').style.display !== 'none';
        if (ledgerVisible && Array.isArray(myListings)) {
            var fmvMap = (typeof _lcRenderCtx !== 'undefined' && _lcRenderCtx) ? _lcRenderCtx.fmvMap : null;
            myListings.forEach(function (l) {
                var id = String(l.id);
                var now = matchCountMap.get(id) || 0;
                if ((prev.get(id) || 0) === now) return;   // unchanged → leave the card alone
                var oldCard = document.getElementById('lc-' + id);
                if (!oldCard || !oldCard.parentNode) return;
                var fmv = fmvMap ? fmvMap.get(l.id) : null;
                var label = matchMap ? matchMap.get(l.id) : null;
                try { oldCard.replaceWith(buildListingCard(l, label || null, fmv || null, now)); } catch (e) {}
            });
        }
    } catch (e) { console.warn('[Portal] match count sync failed', e); }
    return matchMap;
}

function handleListingRealtimeUpdate(row, eventType) {
    if (!row || row.id == null) return;
    // Hard DELETE: drop the listing from the pool so it stops counting as a match,
    // then sync the counters live.
    if (eventType === 'DELETE') {
        var removed = false;
        [allListings, myListings].forEach(function (arr) {
            if (!Array.isArray(arr)) return;
            var i = arr.findIndex(function (l) { return String(l.id) === String(row.id); });
            if (i !== -1) { arr.splice(i, 1); removed = true; }
        });
        if (document.getElementById('ledgerView')?.style.display !== 'none') document.getElementById('lc-' + row.id)?.remove();
        if (removed) { try { var mmD = syncMatchCountsUI(); if (mmD) window.RMMatchAlert?.recordMatches([...mmD.keys()].map(String)); } catch (e) {} }
        return;
    }
    // Merge the authoritative server fields (status, sold_at, archived, content,
    // pinned, …) onto our cached copy so matching + rendering see the change.
    let changed = false;
    const patch = (arr) => {
        if (!Array.isArray(arr)) return;
        const i = arr.findIndex(l => String(l.id) === String(row.id));
        if (i !== -1) { arr[i] = { ...arr[i], ...row }; changed = true; }
    };
    patch(allListings);
    patch(myListings);

    // Visibility Controls: this listing must NEVER enter / stay in this viewer's pool
    // if its owner hid it from them (same rule loadLedger applies at fetch time).
    // Enforced on the realtime path too so a brand-new OR just-edited hidden listing
    // can't slip in live. The owner's own client always keeps its posts (myListings).
    const _hiddenFromMe = (l) => {
        try {
            return window.RMVisibility && window._lmMyId
                && String(l.user_id) !== String(window._lmMyId)
                && !window.RMVisibility.visibleToViewer(l, window._lmMyId, window._lmUnlockedOwners);
        } catch (e) { return false; }
    };
    if (_hiddenFromMe(row)) {
        // Drop it from the pool + remove any rendered card, and re-sync counters so a
        // live "Hide from User" makes the post vanish for this viewer without a refresh.
        let dropped = false;
        [allListings, myListings].forEach(function (arr) {
            if (!Array.isArray(arr)) return;
            var i = arr.findIndex(function (l) { return String(l.id) === String(row.id); });
            if (i !== -1) { arr.splice(i, 1); dropped = true; }
        });
        document.querySelectorAll('[id="lc-' + row.id + '"]').forEach(function (c) { c.remove(); });
        if (dropped) { try { var mmH = syncMatchCountsUI(); if (mmH) window.RMMatchAlert?.recordMatches([...mmH.keys()].map(String)); } catch (e) {} }
        return;
    }

    // A listing we don't have yet (INSERT of a brand-new post): add it to the pool so
    // it can count as a match immediately (the AI counter updates live below). We do
    // NOT render its card here — that appears on the next pull-to-refresh, keeping the
    // no-auto-rebuild rule that fixed the "Portal refreshes while browsing" bug.
    if (!changed) {
        if (!row.archived && Array.isArray(allListings)) { allListings.unshift(row); changed = true; }
        else return; // an archived row we never had — nothing to do
    }

    // #1 (Portal randomly refreshing): do NOT auto-re-render the Portal on a
    // realtime echo. A full applyFilters() (grid) or showAllMatches() (engine)
    // rebuild fired whenever ANY listing changed ANYWHERE — another user editing a
    // listing, or the 24h Sold sweep archiving one — which is exactly the "Portal
    // refreshing on its own while I'm just browsing/scrolling" the user hit. The
    // in-memory merge above already keeps the data correct for the next
    // pull-to-refresh, and the owner's OWN Sold action still updates locally via
    // markListingSold(). Only two NON-disruptive things happen here now:
    //   • a now-archived (deleted / expired-sold) card is surgically dropped so it
    //     doesn't linger, and
    //   • the red match-badge counts are re-recorded (no visible grid rebuild).
    if (row.archived) {
        // Archive = soft-delete. REMOVE it from the in-memory pools (not just mark
        // archived) so it's gone from state and a later applyFilters()/filter change
        // can never re-insert it. Then drop the card + re-sync the Profile view.
        [allListings, myListings].forEach(function (arr) {
            if (!Array.isArray(arr)) return;
            var i = arr.findIndex(function (l) { return String(l.id) === String(row.id); });
            if (i !== -1) arr.splice(i, 1);
        });
        document.querySelectorAll('[id="lc-' + row.id + '"]').forEach(function (c) { c.remove(); });
        if (typeof reloadDashboardListings === 'function') { try { reloadDashboardListings(); } catch (e) {} }
    }
    // Recompute + surgically refresh the AI-match counters live (no full grid rebuild),
    // then re-record the match-alert set from the fresh matchMap.
    try { var mm = syncMatchCountsUI(); if (mm) { window.RMMatchAlert?.recordMatches([...mm.keys()].map(String)); _lmRecordAiMatches(mm); } } catch (e) {}
}

function buildOfferBadge(listing) {
    if (!listing.user_id || listing.is_anonymous) return '';
    const n = window._offerCountMap[String(listing.id)] || 0;
    if (n === 0) return '';
    return `<span class="listing-offer-badge" onclick="event.stopPropagation()">
        <i class="fas fa-handshake"></i> <span class="offer-count-num">${n}</span> Offer${n !== 1 ? 's' : ''}
    </span>`;
}

// Division 3 — Market Intelligence: premium stat cards for offers received and AI
// matches found. Same visibility rules as the old inline badges (a metric only
// shows when it's > 0) and the matches card keeps its click-through to
// showAllMatches(); no offer/match data logic changes.
function buildMarketIntel(listing, matchCount, isOwner) {
    if (!listing.user_id || listing.is_anonymous) return '';
    const offers  = window._offerCountMap[String(listing.id)] || 0;
    const matches = matchCount || 0;
    // Both cards are ALWAYS shown (even at 0) so every listing has a consistent
    // layout and users can see at a glance that there are no offers/matches yet.
    // Clickable for EVERYONE: opens the list of users who sent an offer for this
    // listing (empty state when there are none).
    const offerCard = `
        <div class="lc-stat lc-stat-interactive" onclick="event.stopPropagation(); showOffersReceived('${listing.id}')">
            <span class="lc-stat-num">${offers}</span>
            <span class="lc-stat-label"><i class="fas fa-handshake"></i>Offer${offers !== 1 ? 's' : ''} Received</span>
        </div>`;
    // The match count is visible to EVERYONE, but only the owner can open the
    // actual matches — so it's a clickable button only for the owner (and only
    // when there's something to show); everyone else sees a passive tile.
    // Use the SAME robot widget as everywhere else the AI Match Engine appears so
    // the whole Portal reads as one feature (see robotWidget() / .ai-robot).
    const matchLabel = `<span class="lc-stat-label">${robotWidget()}AI Match${matches !== 1 ? 'es' : ''} Found</span>`;
    const matchCard = (isOwner && matches > 0)
        ? `<button class="lc-stat lc-stat-match" onclick="event.stopPropagation(); showAllMatches('${listing.id}');">
            <span class="lc-stat-num">${matches}</span>
            ${matchLabel}
        </button>`
        : `<div class="lc-stat lc-stat-match-static" onclick="event.stopPropagation()">
            <span class="lc-stat-num">${matches}</span>
            ${matchLabel}
        </div>`;
    return `<div class="lc-market-intel">${offerCard}${matchCard}</div>`;
}

function showOfferPopup(listingId, ownerId, ownerName, img, category, btn) {
    window._offerListingId = listingId;
    window._offerOwnerId   = ownerId;
    window._offerOwnerName = ownerName;
    window._offerImg       = img;
    window._offerCategory  = category;
    window._offerBtn       = btn;

    let overlay = document.getElementById('offerPopupOverlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'offerPopupOverlay';
        overlay.innerHTML = `
            <div id="offerPopupBackdrop" onclick="closeOfferPopup()"></div>
            <div id="offerPopupSheet">
                <div id="offerPopupHandle"></div>
                <div id="offerPopupIcon"><i class="fas fa-handshake"></i></div>
                <div id="offerPopupTitle">Send Offer</div>
                <div id="offerPopupSub">Send an offer to start a conversation with this seller about the listing.</div>
                <div id="offerPopupActions">
                    <button id="offerConfirmBtn" onclick="confirmOffer()">
                        <i class="fas fa-handshake"></i> Send Offer
                    </button>
                    <button id="offerCancelBtn" onclick="closeOfferPopup()">Cancel</button>
                </div>
            </div>`;
        document.body.appendChild(overlay);

        const sheet = document.getElementById('offerPopupSheet');
        let startY = 0, curY = 0, dragging = false;
        sheet.addEventListener('touchstart', e => {
            if (e.target.closest('button')) return;
            startY = e.touches[0].clientY; dragging = true; curY = 0;
            sheet.style.transition = 'none';
        }, { passive: true });
        sheet.addEventListener('touchmove', e => {
            if (!dragging) return;
            curY = e.touches[0].clientY - startY;
            if (curY > 0) sheet.style.transform = `translateY(${curY}px)`;
        }, { passive: true });
        sheet.addEventListener('touchend', () => {
            if (!dragging) return;
            dragging = false; sheet.style.transition = ''; sheet.style.transform = '';
            if (curY > 80) closeOfferPopup();
        });
    }

    const confirmBtn = document.getElementById('offerConfirmBtn');
    confirmBtn.disabled = false;
    confirmBtn.innerHTML = '<i class="fas fa-handshake"></i> Send Offer';
    confirmBtn.style.background = '';
    overlay.classList.add('op-open');
    document.body.style.overflow = 'hidden';
}

function closeOfferPopup() {
    document.getElementById('offerPopupOverlay')?.classList.remove('op-open');
    document.body.style.overflow = '';
}

// ── Offers Received modal ─────────────────────────
// Anyone can open this to see who has sent an offer on a listing. Each entry
// shows the offerer's photo, name, position, company and when they offered,
// plus View Profile / Open Chat. Newest offer first; empty state when none.
function _offersDateTime(iso) {
    if (!iso) return '';
    try {
        return new Date(iso).toLocaleString('en-PH',
            { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    } catch { return ''; }
}
function closeOffersReceived() {
    document.getElementById('offersRxOverlay')?.classList.remove('orx-open');
    document.body.style.overflow = '';
    window._offersRxListingId = null;
}

// One offer row's markup — shared by the initial render and the realtime
// prepend so both look identical. `data-offer-uid` lets the realtime path skip
// an offer that's already on screen.
function _offerCardHtml(o, p) {
    p = p || {};
    const name = p.full_name || 'realmate User';
    const img = p.avatar_url || avatarFallback(name);
    const pos = lmValidPosition(p.job_title);
    const company = p.division || '';
    const when = _offersDateTime(o.created_at);
    const nameJs = String(name).replace(/'/g, "\\'");
    const uid = o.user_id || '';
    return `
            <div class="offers-rx-card" data-offer-uid="${uid}">
                <img loading="lazy" decoding="async" class="offers-rx-avatar" src="${img}" onerror="this.src='${avatarFallback(name)}'">
                <div class="offers-rx-info">
                    <div class="offers-rx-name">${escapeHtmlSafe(name)}</div>
                    ${pos ? `<div class="offers-rx-pos">${escapeHtmlSafe(pos)}</div>` : ''}
                    ${company ? `<div class="offers-rx-meta"><i class="fas fa-building"></i>${escapeHtmlSafe(company)}</div>` : ''}
                    ${when ? `<div class="offers-rx-meta"><i class="fas fa-clock"></i>${when}</div>` : ''}
                    <div class="offers-rx-actions">
                        <button class="offers-rx-btn offers-rx-profile" onclick="offersViewProfile('${uid}')"><i class="fas fa-user"></i> View Profile</button>
                        <button class="offers-rx-btn offers-rx-chat" onclick="offersOpenChat('${uid}','${nameJs}')"><i class="fas fa-comment-dots"></i> Open Chat</button>
                    </div>
                </div>
            </div>`;
}

// Realtime: when an offer arrives for the listing whose sheet is currently open,
// slide it in at the top (newest first) instead of making the owner reopen it.
async function appendOfferToModalIfOpen(listingId, userId, createdAt) {
    const overlay = document.getElementById('offersRxOverlay');
    if (!overlay || !overlay.classList.contains('orx-open')) return;
    if (String(window._offersRxListingId) !== String(listingId)) return;
    const body = document.getElementById('offersRxBody');
    if (!body) return;
    // If the sheet is showing the empty state (or still loading), a full reload
    // is simplest and correct.
    if (body.querySelector('.offers-rx-empty') || body.querySelector('.offers-rx-msg')) {
        showOffersReceived(listingId);
        return;
    }
    // Skip if this offerer's card is already shown.
    if (body.querySelector(`.offers-rx-card[data-offer-uid="${userId}"]`)) return;
    let p = {};
    try {
        const h = _lmAuthHeaders();
        const r = await fetch(
            `${supabaseUrl}/rest/v1/profiles?select=id,full_name,avatar_url,job_title,division&id=eq.${encodeURIComponent(userId)}`,
            { headers: h });
        const arr = await r.json();
        if (Array.isArray(arr) && arr[0]) p = arr[0];
    } catch (e) {}
    // Re-check it wasn't added while we were fetching, then prepend.
    if (String(window._offersRxListingId) === String(listingId) &&
        !body.querySelector(`.offers-rx-card[data-offer-uid="${userId}"]`)) {
        body.insertAdjacentHTML('afterbegin', _offerCardHtml({ user_id: userId, created_at: createdAt }, p));
    }
}
function offersViewProfile(userId) {
    if (userId) location.href = `dashboard.html?user_id=${encodeURIComponent(userId)}`;
}
function offersOpenChat(userId, name) {
    // Reuse chat.html's handoff: opens the existing 1:1 conversation with this
    // user, or creates one if none exists yet.
    try { sessionStorage.setItem('openChatWith', JSON.stringify({ userId, name })); } catch (e) {}
    rmGoChat();
}
async function showOffersReceived(listingId) {
    let overlay = document.getElementById('offersRxOverlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'offersRxOverlay';
        overlay.innerHTML = `
            <div id="offersRxBackdrop" onclick="closeOffersReceived()"></div>
            <div id="offersRxSheet">
                <div id="offersRxHandle"></div>
                <div id="offersRxHead">
                    <div id="offersRxTitle"><i class="fas fa-handshake"></i> Offers Received</div>
                    <button id="offersRxClose" onclick="closeOffersReceived()" aria-label="Close"><i class="fas fa-xmark"></i></button>
                </div>
                <div id="offersRxBody"></div>
            </div>`;
        document.body.appendChild(overlay);
        // Swipe-down to dismiss on mobile (same feel as the offer sheet).
        const sheet = document.getElementById('offersRxSheet');
        let startY = 0, curY = 0, dragging = false;
        sheet.addEventListener('touchstart', e => {
            if (e.target.closest('button') || e.target.closest('#offersRxBody')) return;
            startY = e.touches[0].clientY; dragging = true; curY = 0; sheet.style.transition = 'none';
        }, { passive: true });
        sheet.addEventListener('touchmove', e => {
            if (!dragging) return;
            curY = e.touches[0].clientY - startY;
            if (curY > 0) sheet.style.transform = `translateX(-50%) translateY(${curY}px)`;
        }, { passive: true });
        sheet.addEventListener('touchend', () => {
            if (!dragging) return;
            dragging = false; sheet.style.transition = ''; sheet.style.transform = '';
            if (curY > 90) closeOffersReceived();
        });
    }

    // Remember which listing the sheet is showing so realtime offer inserts can
    // decide whether to slide themselves in.
    window._offersRxListingId = String(listingId);

    const body = document.getElementById('offersRxBody');
    body.innerHTML = `<div class="offers-rx-msg"><i class="fas fa-circle-notch fa-spin"></i><p>Loading offers…</p></div>`;
    overlay.classList.add('orx-open');
    document.body.style.overflow = 'hidden';

    try {
        const h = _lmAuthHeaders();
        const offResp = await fetch(
            `${supabaseUrl}/rest/v1/listing_offers?select=user_id,created_at&listing_id=eq.${encodeURIComponent(listingId)}&order=created_at.desc`,
            { headers: h });
        const offers = await offResp.json();

        if (!Array.isArray(offers) || !offers.length) {
            body.innerHTML = `<div class="offers-rx-msg offers-rx-empty">
                <i class="fas fa-inbox"></i>
                <p>No offers have been received for this listing yet.</p>
            </div>`;
            return;
        }

        // Resolve each offerer's live profile (name, photo, position, company).
        const ids = [...new Set(offers.map(o => o.user_id).filter(Boolean))];
        const byId = {};
        if (ids.length) {
            const idList = ids.map(id => `"${id}"`).join(',');
            const profResp = await fetch(
                `${supabaseUrl}/rest/v1/profiles?select=id,full_name,avatar_url,job_title,division&id=in.(${idList})`,
                { headers: h });
            const profs = await profResp.json();
            (Array.isArray(profs) ? profs : []).forEach(p => { byId[p.id] = p; });
        }

        body.innerHTML = offers.map(o => _offerCardHtml(o, byId[o.user_id])).join('');
    } catch (e) {
        console.warn('showOffersReceived error', e);
        body.innerHTML = `<div class="offers-rx-msg offers-rx-empty">
            <i class="fas fa-triangle-exclamation"></i>
            <p>Couldn't load offers. Please try again.</p>
        </div>`;
    }
}

async function confirmOffer() {
    const btn = document.getElementById('offerConfirmBtn');
    btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i> Sending...';

    const listingId = window._offerListingId;
    const ownerId   = window._offerOwnerId;
    const ownerName = window._offerOwnerName;
    const img       = window._offerImg;
    const category  = window._offerCategory;

    try {
        const { data: authData } = await _sb.auth.getUser();
        const myId = authData?.user?.id;
        if (!myId) throw new Error('Not authenticated');

        // Defense in depth: the Send Offer button is already hidden on sold
        // listings, but re-check the live status so a stale card (marked sold
        // in another tab/session after this one loaded) can't still send one.
        const { data: statusRow } = await _sb.from('listings').select('status').eq('id', listingId).single();
        if (statusRow?.status === 'sold') {
            btn.innerHTML = '<i class="fas fa-check-circle"></i> This listing is sold';
            btn.style.background = '#64748b';
            setTimeout(closeOfferPopup, 1500);
            return;
        }

        // Record offer (unique per user per listing — 1 row per user enforced by PRIMARY KEY)
        try {
            await _sb.from('listing_offers').upsert(
                { listing_id: listingId, user_id: myId },
                { onConflict: 'listing_id,user_id', ignoreDuplicates: true }
            );
            // Bump the in-memory count (idempotent — the realtime INSERT for this
            // same offer will be deduped) and refresh the badge in place.
            registerOffer(listingId, myId);
            updateOfferUIForListing(listingId);
            // Behavioural intelligence (dormant unless enabled): offer sent.
            try { window.RMTrack && RMTrack.emit('offer', { listing_id: listingId, target_user_id: ownerId, metadata: { category } }); } catch(e){}
        } catch(offerErr) { console.warn('listing_offers table error (run migration?):', offerErr); }

        btn.innerHTML = '<i class="fas fa-check"></i> Offer Sent!';
        btn.style.background = '#16a34a';

        // Get listing data for reference card
        const { data: listingData } = await _sb.from('listings').select('*').eq('id', listingId).single();

        // Find or create the conversation and insert LISTING_REF message — await before navigating
        const SUPA_URL = supabaseUrl;
        const SUPA_KEY = supabaseKey;
        const h = _lmAuthHeaders({ 'Content-Type': 'application/json', 'Prefer': 'return=representation' });

        let convId = null;
        try {
            const myPartsResp = await fetch(`${SUPA_URL}/rest/v1/conversation_participants?select=conversation_id&user_id=eq.${myId}`, { headers: h });
            const myParts = await myPartsResp.json();
            const myConvIds = (Array.isArray(myParts) ? myParts : []).map(p => p.conversation_id);

            if (myConvIds.length) {
                const idStr = myConvIds.map(id => `"${id}"`).join(',');
                const otherPartsResp = await fetch(`${SUPA_URL}/rest/v1/conversation_participants?select=conversation_id&user_id=eq.${ownerId}&conversation_id=in.(${idStr})`, { headers: h });
                const otherParts = await otherPartsResp.json();
                if (Array.isArray(otherParts) && otherParts.length) convId = otherParts[0].conversation_id;
            }

            if (!convId) {
                const now = new Date().toISOString();
                const convResp = await fetch(`${SUPA_URL}/rest/v1/conversations`, { method: 'POST', headers: h, body: JSON.stringify({ created_at: now, updated_at: now }) });
                const convData = await convResp.json();
                convId = (Array.isArray(convData) ? convData[0] : convData)?.id;
                if (!convId) throw new Error('No conv id returned');
                await fetch(`${SUPA_URL}/rest/v1/conversation_participants`, { method: 'POST', headers: h, body: JSON.stringify({ conversation_id: convId, user_id: myId }) });
                await fetch(`${SUPA_URL}/rest/v1/conversation_participants`, { method: 'POST', headers: h, body: JSON.stringify({ conversation_id: convId, user_id: ownerId }) });
            }

            // The exact listing the offer is about (its id) plus a snapshot of it for
            // the chat card. owner_id lets each side label the card ("your offer" /
            // "offer received") from the listing itself rather than who sent it.
            const refPayload = JSON.stringify({ id: listingId, img, category, content: listingData?.content || '', created_at: listingData?.created_at || '',
                owner_id: listingData?.user_id || ownerId || null, price_period: listingData?.price_period || null });
            // Insert LISTING_REF card first
            await fetch(`${SUPA_URL}/rest/v1/messages`, {
                method: 'POST', headers: h,
                body: JSON.stringify({ conversation_id: convId, sender_id: myId, message_type: 'TEXT', message_text: `__LISTING_REF__${refPayload}`, is_read: false })
            });
            // Automated offer message from the offerer
            const localUser = JSON.parse(localStorage.getItem('user') || '{}');
            const senderName = localUser.name || 'Someone';
            const autoMsg = `Hi ${ownerName}! I'd like to make an offer on your ${category || 'property'} listing. Please let me know if you're open to discussing. 🤝`;
            await fetch(`${SUPA_URL}/rest/v1/messages`, {
                method: 'POST', headers: h,
                body: JSON.stringify({ conversation_id: convId, sender_id: myId, message_type: 'TEXT', message_text: autoMsg, is_read: false })
            });
            // Insert offer notification for the listing owner. The columns are
            // sender_id / recipient_id — the old `sender_user_id` field does not
            // exist, so every offer notification was rejected (400) unnoticed.
            const _offerNotif = await fetch(`${SUPA_URL}/rest/v1/notifications`, {
                method: 'POST', headers: h,
                body: JSON.stringify({
                    recipient_user_name: ownerName,
                    recipient_id: ownerId,
                    sender_user_name: senderName,
                    sender_id: myId,
                    sender_profile_picture: localUser.image || localUser.img || localUser.avatar || '',
                    type: 'offer',
                    message: `${senderName} sent you an offer on your ${category || 'property'} listing.`,
                    is_read: false,
                    created_at: new Date().toISOString()
                })
            });
            if (!_offerNotif.ok) console.warn('[offer] notification insert failed:', _offerNotif.status, await _offerNotif.text().catch(() => ''));
        } catch(refErr) {
            console.warn('LISTING_REF insert error', refErr);
        }

        // Show success briefly, then navigate
        await new Promise(r => setTimeout(r, 700));
        closeOfferPopup();
        sessionStorage.setItem('openChatWith', JSON.stringify({ userId: ownerId, name: ownerName }));
        rmGoChat();

    } catch(e) {
        console.warn('confirmOffer error', e);
        btn.disabled = false;
        btn.innerHTML = '<i class="fas fa-handshake"></i> Send Offer';
        btn.style.background = '';
    }
}

// ── AI text extraction helpers ──────────────────────
function _xSqm(t) { const m = t.match(/(\d[\d,.]*)\s*(?:sqm|sq\.?\s*m)/i); return m ? m[1].replace(/,/g, '') + ' sqm' : null; }
function _xLot(t) { const m = t.match(/lot\s*area[:\s]*(\d[\d,.]*)/i); return m ? m[1].replace(/,/g, '') + ' sqm' : null; }
function _xBed(t) { const u = extractUnit(t); if (u === 'Studio') return 'Studio'; if (u) return u.replace('BR', ' Bedroom'); return null; }
function _xBath(t) { const m = t.match(/(\d+)\s*(?:bath|bathroom|t&b|toilet)/i); return m ? m[1] : null; }
function _xPark(t) { if (/\bwith\s*parking\b/i.test(t)) return 'Yes'; if (/\bno\s*parking\b/i.test(t)) return 'No'; if (/\b(\d+)\s*parking/i.test(t)) return t.match(/(\d+)\s*parking/i)[1]; return null; }
function _xTower(t) { const m = t.match(/tower\s*(\w+)/i); return m ? 'Tower ' + m[1] : null; }
function _xFurn(t) { const l = t.toLowerCase(); if (/\bfull(?:y)?\s*furnished\b/.test(l)) return 'Fully Furnished'; if (/\bsemi[\s-]*furnished\b/.test(l)) return 'Semi-Furnished'; if (/\bunfurnished\b|\bbare\b/.test(l)) return 'Bare'; if (/\bfurnished\b/.test(l)) return 'Furnished'; return null; }
function _xDev(t) { const l = t.toLowerCase(); const d = [['alveo land','Alveo Land'],['ayala land','Ayala Land'],['smdc','SMDC'],['dmci','DMCI'],['megaworld','Megaworld'],['rockwell','Rockwell'],['federal land','Federal Land'],['filinvest','Filinvest'],['avida','Avida'],['amaia','Amaia']]; for (const [k,n] of d) { if (l.includes(k)) return n; } return null; }
function _xFloor(t) { const m = t.match(/(\d+)(?:th|st|nd|rd)\s*floor/i); return m ? m[0] : null; }
function _xType(t) { const l = t.toLowerCase(); if (/\bresidential\s*lot\b/.test(l)) return 'Residential Lot'; if (/\bcommercial\s*lot\b/.test(l)) return 'Commercial Lot'; if (/\bcondo(?:minium)?\b/.test(l)) return 'Condominium'; if (/\btownhouse\b/.test(l)) return 'Townhouse'; if (/\bhouse\s*(?:and|&)\s*lot\b/.test(l)) return 'House & Lot'; if (/\boffice\b/.test(l)) return 'Office'; return null; }
function _xTurnover(t) { if (/\brfo\b|\bready\s*for\s*occupancy\b/i.test(t)) return 'Ready for Occupancy'; if (/\bpre[\s-]*selling\b/i.test(t)) return 'Pre-Selling'; if (/\bturnover\b/i.test(t)) return 'Turnover Ready'; return null; }

// Strips every field we surface as structured data (location, project, developer,
// price, unit type/size, bedrooms, and the extra spec details) out of the raw post
// text, leaving only the free-form description. Shared by the compact card text
// (enhanceListingText) and the photo-card detail view (buildListingDetails) so the
// description never repeats data already shown above it. Returns the leftover body
// plus any word attached to the price (e.g. "negotiable") for the price display.
// The part of a caption that defines the listing's identity: its FIRST property
// section when a post lists several (match-engine.js splitProperties). All
// structured fields are read from this; the full caption is still what's shown.
function _lmPrimaryText(t) {
    try { return (window.RM_MATCH && RM_MATCH.primaryText) ? RM_MATCH.primaryText(t || '') : (t || ''); }
    catch (_) { return t || ''; }
}

function stripListingFields(raw) {
    let body = raw || '';
    const locations = extractLocations(raw);
    const projectFull = extractProjectFull(raw);
    const project = projectFull ? projectFull.project : null;
    const projectOriginal = projectFull ? (projectFull.originalPhrase || project) : null;
    const price = extractPrice(raw);

    if (project) {
        // Separator-insensitive strip so a canonical "The Columns Ayala Avenue"
        // also removes a posted "the columns - ayala avenue" from the body.
        body = body.replace(new RegExp(separatorInsensitivePattern(project), 'gi'), '');
        // Also strip the original misspelled phrase if it differs from the corrected name
        if (projectOriginal && projectOriginal.toLowerCase() !== project.toLowerCase()) {
            body = body.replace(new RegExp(projectOriginal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '');
        }
    }

    // Remove location keywords + "area" suffix from body
    if (locations.length) {
        const keys = Object.keys(LOCATION_KEYWORDS || {}).sort((a, b) => b.length - a.length);
        keys.forEach(k => {
            body = body.replace(new RegExp(k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*area', 'gi'), '');
            body = body.replace(new RegExp(k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '');
        });
        body = body.replace(/\barea\b/gi, '');
    }

    // Remove price + attached words (e.g. "18M budget", "19M negotiable")
    let priceContext = '';
    if (price) {
        // Qualifier words that cling to a price ("only", "negotiable", "net"…).
        // We grab the first one so it rides along with the highlighted price, and
        // let the price match swallow the whole trailing phrase (incl. redundant
        // price keywords) so nothing like "only" is left dangling in the body.
        const QUAL = 'only|negotiable|neg|net|all[\\s-]?in|cash|flat|fixed|firm|and\\s*up|or\\s*(?:less|below)';
        const grabQual = (m) => {
            if (priceContext) return;
            const q = m.match(new RegExp('\\b(' + QUAL + ')\\b', 'i')) || m.match(/\(([^)]+)\)/);
            if (q) priceContext = q[1];
        };
        // Trailing bit a price can absorb: attached keyword/qualifier words AND a
        // parenthesised qualifier like "(negotiable)" or "(as is)".
        const TRAIL = '(?:[\\s(]+(?:budget|asking|price|' + QUAL + ')\\)?)*(?:\\s*\\([^)]*\\))?';
        // Remove range patterns first e.g. "BUDGET 30-40M", "35k to 40k (negotiable)"
        body = body.replace(new RegExp('\\b(?:budget|asking|price|php|₱)?\\s*\\d+\\.?\\d*\\s*m?\\s*(?:-|to|or)\\s*\\d+\\.?\\d*\\s*m(?:illion)?\\b' + TRAIL, 'gi'), m => (grabQual(m), ''));
        body = body.replace(new RegExp('\\b(?:budget|asking|price|php|₱)?\\s*\\d+\\.?\\d*\\s*k?\\s*(?:-|to|or)\\s*\\d+\\.?\\d*\\s*k\\b' + TRAIL, 'gi'), m => (grabQual(m), ''));
        // Remove leading price keywords left behind e.g. "BUDGET", "ASKING"
        body = body.replace(/\b(?:budget|asking price|asking)\b/gi, '');
        // Single amount + optional trailing qualifier and/or parenthesised
        // qualifier. Only absorb a *recognized* qualifier word — not any word —
        // so an unrelated next word (e.g. "40M\nFull furnished") is left in the
        // body instead of being glued onto the price.
        const TAIL = '(?:\\s+(?:budget|asking|price|' + QUAL + '))?(?:\\s*\\([^)]*\\))?';
        const pricePatterns = [
            new RegExp('₱?\\s*\\d{1,3}(,\\d{3})+(\\.\\d+)?' + TAIL, 'g'),
            new RegExp('(\\d+\\.?\\d*)\\s*[Mm](?:illion)?' + TAIL, 'gi'),
            new RegExp('(\\d+\\.?\\d*)\\s*[Kk]\\b' + TAIL, 'g'),
            new RegExp('\\b\\d{7,9}' + TAIL, 'g'),
        ];
        for (const pat of pricePatterns) {
            const match = body.match(pat);
            if (match) {
                match.forEach(m => {
                    const extra = m.replace(/₱?\s*\d[\d,.]*\s*[MmKk]?(?:illion)?/i, '').trim();
                    if (extra && !priceContext) priceContext = extra;
                    body = body.replace(m, '');
                });
            }
        }
    }

    // Clean up leftover artifacts
    body = body.replace(/\n\s*\n/g, '\n').replace(/^\s*[,\-–—·•:;\n]+/gm, '').replace(/[,\-–—·•:;]\s*$/gm, '').replace(/\n{2,}/g, '\n').trim();

    // Extract developer and remove from body
    const developer = _xDev(raw);
    if (developer) {
        const devPatterns = [['alveo land'],['ayala land'],['smdc'],['dmci'],['megaworld'],['rockwell'],['federal land'],['filinvest'],['avida'],['amaia']];
        devPatterns.forEach(([k]) => { body = body.replace(new RegExp(k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ''); });
    }

    // Extract unit type and size, remove from body
    const unitType = _xType(raw);
    const bedrooms = _xBed(raw);
    const sqm = _xSqm(raw);
    if (unitType) body = body.replace(/\b(residential\s*lot|commercial\s*lot|condo(?:minium)?|townhouse|house\s*(?:and|&)\s*lot|office\s*space|office)\b/gi, '');
    if (bedrooms) {
        // Remove full range pattern first e.g. "Studio OR 1BR", "2-BEDROOM OR 3-BEDROOM"
        body = body.replace(/(?:studio|\d[\s-]*(?:br|bedroom\w*))\s+or\s+(?:studio|\d[\s-]*(?:br|bedroom\w*))/gi, '');
        // Then remove any remaining single bedroom mentions
        body = body.replace(/\b(studio|1[\s-]*br|2[\s-]*br|3[\s-]*br|4[\s-]*br|\d+[\s-]*bedroom\w*|one\s*bedroom|two\s*bedroom|three\s*bedroom|four\s*bedroom)\b/gi, '');
    }
    if (sqm) body = body.replace(/\d[\d,.]*\s*(?:sqm|sq\.?\s*m|square\s*met\w*)/gi, '');

    // Extract extra details and remove from body
    if (_xBath(raw)) body = body.replace(/\b\d+\s*(?:bath|bathroom|t&b|toilet)\w*/gi, '');
    if (_xPark(raw)) body = body.replace(/\b(with\s*parking|no\s*parking|\d+\s*parking)\b/gi, '');
    if (_xFurn(raw)) body = body.replace(/\b(full(?:y)?\s*furnished|semi[\s-]*furnished|unfurnished|bare|furnished)\b/gi, '');
    if (_xTower(raw)) body = body.replace(/\btower\s*\w+\b/gi, '');
    if (_xFloor(raw)) body = body.replace(/\b\d+(?:th|st|nd|rd)\s*floor\b/gi, '');
    if (_xTurnover(raw)) body = body.replace(/\b(rfo|ready\s*for\s*occupancy|pre[\s-]*selling|turnover\s*ready)\b/gi, '');

    // Final body cleanup. Also drops brackets left empty after a field inside
    // them was stripped (e.g. "(35k to 40k only)" → "()"), collapses doubled
    // separators/spaces, and trims stray leading/trailing punctuation.
    body = body
        .replace(/[([{][\s,;:·•\-–—]*[)\]}]/g, '')
        .replace(/([,;:·•])\s*(?=[,;:·•])/g, '')
        .replace(/\n\s*\n/g, '\n')
        .replace(/^\s*[,\-–—·•:;\n]+/gm, '')
        .replace(/[,\-–—·•:;]\s*$/gm, '')
        .replace(/\n{2,}/g, '\n')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\s+([,.;:])/g, '$1')
        .trim();

    return { body, priceContext };
}

function enhanceListingText(listing) {
    const raw = _lmPrimaryText(listing.content);

    const locations = extractLocations(raw);
    const projectFull = extractProjectFull(raw);
    const project = projectFull ? projectFull.project : null;
    const priceRange = extractPriceRange(raw);
    const price = extractPrice(raw);
    const developer = _xDev(raw);

    const { body, priceContext } = stripListingFields(raw);

    const unitType = _xType(raw);
    const bedrooms = _xBed(raw);
    const sqm = _xSqm(raw);
    const unitParts = [];
    if (bedrooms) unitParts.push(bedrooms);
    else if (unitType) unitParts.push(unitType);
    if (sqm) unitParts.push(sqm);

    // Extra detail lines
    const bath = _xBath(raw);
    const park = _xPark(raw);
    const furn = _xFurn(raw);
    const tower = _xTower(raw);
    const floor = _xFloor(raw);
    const turnover = _xTurnover(raw);
    const extras = [];
    if (bath) extras.push(bath + ' Bathroom' + (bath > 1 ? 's' : ''));
    if (park) extras.push(park === 'Yes' ? 'With Parking' : park === 'No' ? 'No Parking' : park + ' Parking');
    if (furn) extras.push(furn);
    if (tower) extras.push(tower);
    if (floor) extras.push(floor);
    if (turnover) extras.push(turnover);

    // Build compact text — no blank lines
    let result = '';
    if (locations.length) result += `<span class="lc-hl-location">${locations.join(', ')}</span>`;
    if (developer) result += `<span class="lc-hl-developer">${developer}</span>`;
    if (project) result += `<span class="lc-hl-project">${project}</span>`;
    if (unitParts.length) result += `<span class="lc-hl-unit">${unitParts.join(' — ')}</span>`;
    if (priceRange) result += `<span class="lc-hl-price">₱${priceRange.low}${priceRange.unit} – ₱${priceRange.high}${priceRange.unit}${priceContext ? ' ' + priceContext : ''}</span>`;
    else if (price) result += `<span class="lc-hl-price">₱${price.toLocaleString()}${priceContext ? ' ' + priceContext : ''}</span>`;
    if (extras.length) result += `<span class="lc-hl-extras">${extras.join('<br>')}</span>`;
    if (body) result += `<span class="lc-hl-body">${safeText(body)}</span>`;

    return result || safeText(raw);
}

// Full peso amount, never abbreviated (e.g. ₱18,500,000). Handles both a single
// price and a range, expanding M/K shorthand to the full number.
function formatFullPrice(price, priceRange) {
    if (priceRange) {
        const mult = priceRange.unit === 'M' ? 1_000_000 : priceRange.unit === 'K' ? 1_000 : 1;
        const lo = Math.round(priceRange.low * mult), hi = Math.round(priceRange.high * mult);
        return `₱${lo.toLocaleString('en-PH')} – ₱${hi.toLocaleString('en-PH')}`;
    }
    if (price) return `₱${Math.round(price).toLocaleString('en-PH')}`;
    return '';
}

// Right-column structured listing information + the full original caption.
// Reuses the same AI extractors as enhanceListingText() — no parsing logic is
// changed here; this only lays the extracted fields out for the two-column card.
function buildListingDetails(listing) {
    const raw = _lmPrimaryText(listing.content);
    const locations = extractLocations(raw);
    const projectFull = extractProjectFull(raw);
    const project = projectFull ? projectFull.project : null;
    const developer = _xDev(raw);
    const priceRange = extractPriceRange(raw);
    const price = extractPrice(raw);

    const unitType = _xType(raw);
    const bedrooms = _xBed(raw);
    const sqm = _xSqm(raw);
    const bath = _xBath(raw);
    const park = _xPark(raw);
    const furn = _xFurn(raw);
    const tower = _xTower(raw);
    const floor = _xFloor(raw);
    const turnover = _xTurnover(raw);

    let html = '';
    if (locations.length) html += `<div class="ld-location">${locations.join(', ')}</div>`;
    if (project) html += `<div class="ld-project">${project}</div>`;
    if (developer) html += `<div class="ld-developer">by ${developer}</div>`;
    // Strip once — reuse for the caption below and to append any price qualifier
    // (e.g. "(negotiable)") onto the highlighted price instead of leaving it in text.
    const { body: strippedBody, priceContext } = stripListingFields(raw);
    const priceStr = formatFullPrice(price, priceRange);
    if (priceStr) html += `<div class="ld-price">${priceStr}${priceContext ? ' ' + priceContext : ''}</div>`;

    // Specs as text lines (no icons/labels). Bedrooms (or unit type) sits beside
    // the size on one line — same grouping rule as the compact highlight view, so
    // photo posts read like the image-less ones. The rest go one per line.
    const chips = [];
    const unitLine = [(bedrooms || unitType), sqm].filter(Boolean).join(' — ');
    if (unitLine)  chips.push(unitLine);
    if (bath)      chips.push(bath + (bath > 1 ? ' Bathrooms' : ' Bathroom'));
    if (park)      chips.push(park === 'Yes' ? 'With Parking' : park === 'No' ? 'No Parking' : park + ' Parking');
    if (floor)     chips.push(floor);
    if (furn)      chips.push(furn);
    if (tower)     chips.push(tower);
    if (turnover)  chips.push(turnover);

    if (chips.length) {
        html += `<div class="ld-chips">${chips.map(v =>
            `<span class="ld-chip">${v}</span>`
        ).join('')}</div>`;
    }

    // Description below the specs uses the same field-stripping as the compact card
    // so it doesn't repeat the project name, unit type, price, etc. shown above.
    const caption = safeText(strippedBody);
    if (caption.trim()) {
        html += `<p class="ld-desc">${caption}</p>`;
    }
    return html || safeText(raw);
}

// ── Portal post highlights ────────────────────────
// Brand-agnostic highlights for a Portal post: only the three universally useful
// facts — Location, Unit Type, Price — each AI-extracted from the raw post no
// matter how it was written. Nothing here rewrites the seller's text; the
// original is shown verbatim by buildRawPost(). Reuses the existing extractors,
// so no parsing/matching logic changes.
// Property Highlights were removed from Portal cards to keep posts clean and
// simple; the full highlights still render on the Listing Detail page. The
// underlying extractors (_hlUnitType, _hlPrice, displayLocations) are kept below
// because the Match Engine and other callers still rely on them.

// ── Intelligent Unit Type detection (shared by the card + Match Engine) ──
// A type keyword only counts when it names the property ACTUALLY being sold —
// not a suggested use, investment angle, or future development ("suitable for a
// townhouse", "ideal for condominium development", "can be converted into an
// office"). This mirrors the Listing Detail engine so Portal + Dashboard label
// the same property, and so a residential lot is never matched as a townhouse.
//
// True when the type keyword at [s,e] describes a POSSIBLE USE (judged within
// its own sentence) rather than the asset being offered.
// _hlUseMention and _hlSubject moved to match-engine.js (window.RM_MATCH), aliased at top.
// Bedroom count for the highlight — first non-use mention (digit form preferred).
function _hlBedCountSubject(text) {
    const w = { one: 1, two: 2, three: 3, four: 4, five: 5 };
    for (const re of [/\b([1-5])\s*-?\s*(?:br|bedrooms?)\b/gi,
                      /\b(one|two|three|four|five)[\s-]*bed\s*rooms?\b/gi]) {
        let m;
        while ((m = re.exec(text))) {
            if (_hlUseMention(text, m.index, m.index + m[0].length)) continue;
            const v = m[1].toLowerCase();
            return /^\d$/.test(v) ? parseInt(v, 10) : w[v];
        }
    }
    return null;
}

// Display-only Unit Type for the highlight — resolves the raw post to ONE value
// from the fixed vocabulary (Studio, N Bedroom(s), Penthouse, Townhouse,
// House and Lot, the Lots, Commercial/Office Space, Building, Office Building,
// Industrial Lot). Distinctive structure types win over a bedroom count; the
// generic "office"/"building" words are last so they don't hijack a residential
// unit that merely mentions "building amenities" or a "home office". Possible
// uses never win. Never touches the shared extractors used by the Match Engine.
function _hlUnitType(raw) {
    const text = (raw || '').replace(/\r/g, '');
    if (_hlSubject(text, /\bpent[\s-]*house\b/))                 return 'Penthouse';
    if (_hlSubject(text, /\btown[\s-]*house\b/))                 return 'Townhouse';
    if (_hlSubject(text, /\bhouse\s*(?:and|&|\+)?\s*lot\b/))     return 'House and Lot';
    if (_hlSubject(text, /\bresidential\s*lot\b/))               return 'Residential Lot';
    if (_hlSubject(text, /\bcommercial\s*lot\b/))                return 'Commercial Lot';
    if (_hlSubject(text, /\bindustrial\s*lot\b/))                return 'Industrial Lot';
    if (_hlSubject(text, /\bcommercial\s*space\b/))              return 'Commercial Space';
    if (_hlSubject(text, /\boffice\s*building\b/))               return 'Office Building';
    if (_hlSubject(text, /\boffice\s*(?:space|unit|condo\w*)\b/)) return 'Office Space';
    if (_hlSubject(text, /\bstudio\b/))                          return 'Studio';
    const bed = _hlBedCountSubject(text);
    if (bed) return bed === 1 ? '1 Bedroom' : `${bed} Bedrooms`;
    if (_hlSubject(text, /\boffice\b/))                          return 'Office Space';
    if (_hlSubject(text, /\bbuilding\b/))                        return 'Building';
    return '';
}

// Bedroom count 1–5 from digit ("2BR", "2 bedroom") or word ("two-bedroom") form.
function _hlBedCount(l) {
    let m = l.match(/\b([1-5])\s*-?\s*(?:br|bedrooms?)\b/);
    if (m) return parseInt(m[1], 10);
    const w = { one: 1, two: 2, three: 3, four: 4, five: 5 };
    m = l.match(/\b(one|two|three|four|five)[\s-]*bed\s*rooms?\b/);
    if (m) return w[m[1]];
    return null;
}

// Full formatted price for the highlight. Prefers the existing (sale-oriented)
// extractors; falls back to rent/lease amounts they skip (e.g. "125,000/month")
// so the amount always shows. Display-only — no matching logic changes.
function _hlPrice(raw) {
    const priceRange = extractPriceRange(raw);
    const price = extractPrice(raw);
    // Only the amount — no trailing qualifiers like "negotiable" / "gross".
    const out = formatFullPrice(price, priceRange);
    if (out) return out;

    // Rent/lease: a plain thousands figure tied to a period (/month, per month…).
    const m = (raw || '').match(/(?:php|₱|p)?\s*(\d{1,3}(?:,\d{3})+|\d{4,6})\s*(k)?\s*(?:\/|per\s+|a\s+)?\s*(month|mo|monthly|year|yr|annum)\b/i);
    if (m) {
        let amt = parseFloat(m[1].replace(/,/g, ''));
        if (m[2]) amt *= 1000;
        const per = /^(mo|month)/i.test(m[3]) ? '/ month' : '/ year';
        return `₱${Math.round(amt).toLocaleString('en-PH')} ${per}`;
    }
    return '';
}

// The seller's ORIGINAL raw post, shown exactly as entered — every word, line
// break, space and emoji preserved (escaped for safety; the container carries
// white-space: pre-wrap). Never rewritten or enhanced.
function buildRawPost(listing) {
    return `<div class="lc-raw-post">${escapeHtmlSafe(listing.content || '')}</div>`;
}

// ── Listing card ──────────────────────────────────
// matchLabel: { myCategory, myContent } when this card matches one of the user's own listings
// The AI Match Engine's robot face — the single animated widget used across the
// Portal wherever an AI match is indicated (the owner's header button, the
// "matches your listing" banner, the "AI Matches Found" stat, the AI Match
// Engine button, and the AI Analysis title). Sized purely by CSS (font-size on
// .ai-robot); its blink / antenna / visor-scan animations live in livemarket.css.
function robotWidget() {
    return `<span class="ai-robot" aria-hidden="true"><svg viewBox="12 12 76 76">`
        + `<line class="ant" x1="50" y1="9" x2="50" y2="22"/><circle class="tip" cx="50" cy="8" r="4"/>`
        + `<line class="ear" x1="22" y1="46" x2="15" y2="46"/><line class="ear" x1="78" y1="46" x2="85" y2="46"/>`
        + `<rect class="head" x="22" y="24" width="56" height="52" rx="13"/>`
        + `<rect class="visor" x="30" y="40" width="40" height="17" rx="6"/>`
        + `<rect class="scan" x="31" y="41" width="4" height="15" rx="2"/>`
        + `<circle class="eye" cx="42" cy="48.5" r="4.4"/><circle class="eye" cx="58" cy="48.5" r="4.4"/>`
        + `<rect class="mouth" x="41" y="65" width="18" height="3" rx="1.5"/></svg></span>`;
}

// The AI brain widget — a pulsing brain with firing synapse sparks. The one AI
// widget for Engine Analysis, the "Matches your listing" banner pill, the AI
// Match Engine button, the owner's AI Matches counter and the AI Matches tab
// (white on the green gradient, green on light backgrounds).
function brainWidget() {
    return `<span class="ai-brain" aria-hidden="true"><i class="fas fa-brain"></i>`
        + `<span class="ai-brain-spark s1"></span><span class="ai-brain-spark s2"></span></span>`;
}

// Set of listing ids to green-flash because the user just arrived from an AI-match
// PUSH notification. Applied in buildListingCard so the highlight is re-applied on
// every grid re-render (applyFilters rebuilds cards), then cleared after a few
// seconds by the push consume below. null = nothing to flash.
var _pushFlashIds = null;
// listing id → listing, for a card's member tap (openCardSeller reads it).
const _lcCardListings = new Map();

function buildListingCard(listing, matchLabel = null, fmvResult = null, matchCount = 0, opts = {}) {
    const localUser = JSON.parse(localStorage.getItem('user') || 'null');
    const card = document.createElement('div');
    card.className = 'listing-card' + (matchLabel ? ' is-match' : '');
    card.id = 'lc-' + listing.id;
    if (_pushFlashIds && _pushFlashIds.has(String(listing.id))) card.classList.add('match-flash');

    // Portal posts show a SINGLE cover photo (or none — demand-side posts like
    // Willing to Buy/Lease often carry no image). The remaining photos are kept on
    // the listing and only appear on the Listing Detail page.
    const coverUrl = coverImageUrl(listing);

    const matchScore = matchLabel?.matchScore || 0;
    const matchPct = Math.min(99, Math.round((matchScore / 100) * 100));
    const matchGrade = _matchGrade(matchPct);
    const matchReasons = matchLabel?.matchReasons || [];
    const isDismissedByMe = getDismissedMatches().has(String(listing.id));
    const matchBanner = (matchLabel && !isDismissedByMe) ? `
        <div class="match-banner" onclick="event.stopPropagation(); openMatchForListing('${listing.id}')" style="cursor:pointer;">
            <div class="match-banner-text">Matches your listing · <span class="match-banner-cat">${matchLabel.myCategory}</span></div>
            <span class="match-pct-badge">${brainWidget()}${matchPct}% ${matchGrade}</span>
            <i class="fas fa-chevron-right match-banner-arrow"></i>
        </div>` : '';

    // Diagonal completion sash across the WHOLE card, running corner-to-corner
    // bottom-left → top-right. Its exact angle + length are set per-card by
    // fitCompletionSashes() (JS) from the card's real size, so it hits the true
    // corners at any card height — with or without a cover photo. The word follows
    // the post type (SOLD / RENTED / LEASED / BOUGHT); Willing (demand-side) posts
    // get a GREEN sash, supply-side For Sale/Rent/Lease a RED one.
    const statusRibbon = listing.status === 'sold'
        ? `<div class="sold-ribbon${isWillingCategory(listing.category) ? ' sold-ribbon-willing' : ''}"><span>${completionLabel(listing.category).toUpperCase()}</span></div>`
        : '';

    const isPinned = getPinnedIds().includes(String(listing.id));
    if (isPinned) card.classList.add('is-pinned');   // shows the on-card Pinned badge
    const isOwner = localUser && listing.user_name === localUser.name;
    // Dismiss = hide any other user's post from my feed (not just matches)
    const canDismiss = localUser && listing.user_name !== localUser.name;

    // Seller identity: on the Portal a tap opens that member's profile directly
    // (no menu); other pages keep their own menu — see openCardSeller/openCardSelf.
    const isSelf = localUser && String(listing.user_id) === String(localUser.id);
    const userClick = listing.is_anonymous || !listing.user_id ? '' :
        isSelf
            ? `onclick="event.stopPropagation();openCardSelf();return false;" style="cursor:pointer;"`
            : `onclick="event.stopPropagation();openCardSeller(this);return false;" data-listing-id="${escapeHtmlSafe(String(listing.id))}" style="cursor:pointer;"`;
    // The member details for that tap are read from this listing object (never
    // pasted into the inline handler — a name with a quote could break out of it).
    _lcCardListings.set(String(listing.id), listing);

    // opts.hideMenu removes the 3-dot menu entirely (used for the AI Match Engine
    // "Your Listing" card — the menu belongs on the Portal listing, not there).
    const kebabMenu = opts.hideMenu ? '' : buildCardMenu(listing, { isOwner, canDismiss, isPinned });

    // Visibility indicator — ONLY on the owner's own card, ONLY when this post hides
    // from ≥1 user. An eye-with-slash; tapping it opens a small "who's excluded"
    // popup. Never rendered for other viewers (gated on isOwner), so no one else
    // learns a post is restricted or from whom.
    const _hiddenCount = (isOwner && window.RMVisibility)
        ? RMVisibility.asArray(listing.hidden_user_ids).length : 0;
    const visIndicator = _hiddenCount > 0
        ? `<button class="lc-vis-indicator" onclick="event.stopPropagation(); showVisibilityInfo('${listing.id}')"
                 aria-label="Visibility restricted — hidden from ${_hiddenCount} user${_hiddenCount !== 1 ? 's' : ''}"
                 title="Hidden from ${_hiddenCount} user${_hiddenCount !== 1 ? 's' : ''}"><i class="fas fa-eye-slash"></i></button>`
        : '';

    // Owner's own listing + at least one valid AI match → a beating "AI Matches
    // Found" button in the header, immediately LEFT of the three-dot menu. The
    // rotating orbital "physics" widget sits inside it; the button itself pulses
    // like a heartbeat. Count comes straight from matchCountMap (same hard-gated
    // computeMatchScore rules as the engine) — never hard-coded — and clicking it
    // opens the AI Match Engine for THIS listing. Hidden entirely when count is 0.
    const headerMatchBtn = (isOwner && matchCount > 0 && !opts.hideMatchBtn)
        ? `<button class="lc-aim-btn" onclick="event.stopPropagation(); showAllMatches('${listing.id}');"
                 aria-label="${matchCount} match${matchCount !== 1 ? 'es' : ''} — open Match Engine">
             ${brainWidget()}
             <span class="lc-aim-count">${matchCount}</span>
             <span class="lc-aim-text">Match${matchCount !== 1 ? 'es' : ''}</span>
           </button>`
        : '';
    // A genuine AI match for one of the current user's listings (same gate as the
    // match banner) turns the footer's primary button into "AI Match Engine".
    const isMatch = !!(matchLabel && !isDismissedByMe);
    const actionBar = buildActionBar(listing, isOwner, isMatch);

    // ── Profile header (Feed-style): avatar, name with the verified seal beside it
    //    (RMVerified, from profiles.verified_as — the only badge source), the
    //    timestamp directly below, and the three-dot menu. (The Realmates button
    //    was removed from the post to keep the action area clean.) ──
    const profileHeader = `
        <div class="lc-profile">
            <div class="lc-profile-av${userClick ? ' lc-profile-av-click' : ''}" ${userClick}>
                <img loading="lazy" decoding="async" class="lc-profile-avatar" src="${listing.user_img || avatarFallback(listing.user_name)}"
                     onerror="this.src='${avatarFallback(listing.user_name)}'">
            </div>
            <div class="lc-profile-meta" ${userClick}>
                <div class="lc-profile-name"><span class="lc-seller-name-text">${listing.user_name || 'Unknown'}</span>${(!listing.is_anonymous && listing.user_verified_as && window.RMVerified) ? '&#8288;' + RMVerified.seal(listing.user_verified_as, 14).trimStart() : ''}</div>
                <div class="lc-profile-time">${portalTimeLabel(listing)}</div>
            </div>
            <div class="lc-profile-actions">
                ${headerMatchBtn}
                ${visIndicator}
                ${kebabMenu}
            </div>
        </div>`;

    // New Portal post structure: Header → category pill → Caption/Content → ONE
    // cover photo → Action buttons. The caption (the seller's own words, which
    // naturally include the property information) sits ABOVE the cover photo; there
    // is no separate "Property Information" box and no photo grid/carousel.
    const coverHtml = coverUrl
        ? `<div class="lc-cover"><img class="lc-cover-img" src="${coverUrl}" loading="lazy" onerror="lcCoverErr(this)"></div>`
        : '';
    card.innerHTML = `
        <div class="lc-swipe-content">
        ${statusRibbon}${matchBanner}
        <!-- Profile header, then category pill, then the caption, then a single
             cover photo, then the action buttons. -->
        ${profileHeader}
        <div class="lc-top">
            <div class="lc-top-head">
                <span class="lc-cat-pill lc-cat-pill-top">${catTag(listing.category)}</span>
                <span class="lc-pin-badge"><i class="fas fa-thumbtack"></i> Pinned</span>
            </div>
        </div>
        <div class="lc-caption">${buildRawPost(listing)}</div>
        ${coverHtml}
        ${actionBar}
        </div>
    `;

    // The card itself is not a click target — the "View Listing" button in the
    // action bar is the single, explicit way into the Listing Detail page.
    card.style.cursor = 'default';

    return card;
}

// ── Completion sash geometry ──────────────────────────────────────────────
// A fixed CSS angle can never touch the corners of a card whose height varies,
// so the completion sash (SOLD / RENTED / LEASED / BOUGHT) is sized here from each
// card's REAL dimensions: it's rotated to the exact angle of the card's diagonal
// and stretched to the diagonal's length, so it runs corner-to-corner (bottom-left
// → top-right) on any card — photo or not, short or tall. Re-run on every render
// and whenever a card resizes (grid reflow, window resize, font/layout settle).
function _fitSash(sash, host) {
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    const angle = Math.atan2(h, w) * 180 / Math.PI;   // diagonal angle from horizontal
    sash.style.width = Math.ceil(Math.hypot(w, h)) + 'px';
    sash.style.transform = `translate(-50%, -50%) rotate(${-angle}deg)`;
}
const _sashRO = (typeof ResizeObserver !== 'undefined')
    ? new ResizeObserver(entries => {
        for (const e of entries) {
            const sash = e.target.querySelector(':scope > .sold-ribbon');
            if (sash) _fitSash(sash, e.target);
        }
    })
    : null;
function fitCompletionSashes(root) {
    (root || document).querySelectorAll('.sold-ribbon').forEach(sash => {
        const host = sash.offsetParent || sash.parentElement;   // .lc-swipe-content (the card)
        if (!host) return;
        _fitSash(sash, host);
        if (_sashRO) { try { _sashRO.observe(host); } catch (e) {} }
    });
}
// Reflow all sashes on window resize (grid column count / card width changes).
let _sashResizeTimer = null;
window.addEventListener('resize', () => {
    clearTimeout(_sashResizeTimer);
    _sashResizeTimer = setTimeout(() => fitCompletionSashes(), 120);
});

// ── Portal post three-dot menu ────────────────────
// Pin / Dismiss (and owner management) live behind the kebab so the post face
// stays clean. Reuses the existing lc-menu open/close + toggle helpers.
function buildCardMenu(listing, { isOwner, canDismiss, isPinned }) {
    const id = listing.id;
    let items = '';
    // Pin / Unpin — available on other users' posts everywhere, and on your OWN
    // posts EXCEPT in the Live Market feed. You pin/unpin your own from My Listings
    // (activeSegTab 'PORTFOLIO'); on Live Market ('MARKET') it's hidden for own posts.
    const hidePin = isOwner && (typeof activeSegTab !== 'undefined') && activeSegTab === 'MARKET';
    if (!hidePin) {
        items += `<div class="lc-menu-item" onclick="event.stopPropagation(); togglePinMenu('${id}', this)"><i class="fas fa-thumbtack ${isPinned ? 'pinned-icon' : ''}"></i> <span>${isPinned ? 'Unpin' : 'Pin'}</span></div>`;
    }
    if (canDismiss) {
        items += `<div class="lc-menu-item" onclick="event.stopPropagation(); closeLcMenu('${id}'); confirmDismissMatch('${id}')"><i class="fas fa-circle-xmark"></i> <span>Dismiss</span></div>`;
    }
    // Owner listing-management. Completion ("Mark as Sold/Rented/Leased/Bought")
    // lives on the dedicated bottom status button (see buildActionBar); the old
    // "In Negotiation" toggle was removed to keep the post's actions clean. The
    // kebab now carries just Pin and (for the owner) Delete.
    if (isOwner) {
        // A completed (sold/rented/etc.) post is a closed record — only Delete
        // stays available; editing is offered while the post is still live.
        if (listing.status !== 'sold') {
            items += `<div class="lc-menu-item" onclick="event.stopPropagation(); closeLcMenu('${id}'); editListing('${id}')"><i class="fas fa-pen"></i> <span>Edit</span></div>`;
        }
        items += `<div class="lc-menu-item lc-menu-danger" onclick="event.stopPropagation(); closeLcMenu('${id}'); deleteListing('${id}')"><i class="fas fa-trash"></i> <span>Delete</span></div>`;
    } else {
        // UGC safety (App Store Guideline 1.2): Report + two separate blocks.
        // Report listing / Block post (hides only this listing) / Block user
        // (blocks the whole account across the app). Undo is Settings-only.
        const uid = listing.user_id || '';
        const uname = String(listing.user_name || '').replace(/'/g, "\\'");
        items += `<div class="lc-menu-item" onclick="event.stopPropagation(); closeLcMenu('${id}'); lcReportListing('${id}')"><i class="fas fa-flag"></i> <span>Report listing</span></div>`;
        items += `<div class="lc-menu-item" onclick="event.stopPropagation(); closeLcMenu('${id}'); lcHideListing('${id}')"><i class="fas fa-eye-slash"></i> <span>Block post</span></div>`;
        items += `<div class="lc-menu-item lc-menu-danger" onclick="event.stopPropagation(); closeLcMenu('${id}'); lcBlockUser('${uid}','${uname}')"><i class="fas fa-ban"></i> <span>Block user</span></div>`;
    }
    return `<div class="lc-menu-wrap">
        <button class="lc-menu-btn" aria-label="Post options" onclick="toggleLcMenu('${id}', event)"><i class="fas fa-ellipsis-vertical"></i></button>
        <div class="lc-menu" id="lcmenu-${id}">${items}</div>
    </div>`;
}

// ── Portal UGC actions (Report / Block post / Block user) ──
function _lcFindListing(id){ try { return (allListings||[]).find(l => String(l.id) === String(id)) || null; } catch(e){ return null; } }
function lcReportListing(id){ const l=_lcFindListing(id); if(window.RMBR) RMBR.openReport({ type:'listing', contentId:id, userId:(l&&l.user_id)||null, userName:(l&&l.user_name)||null }); }
async function lcHideListing(id){ const l=_lcFindListing(id); if(!window.RMBR) return; const label=(l&&l.user_name?l.user_name+' — ':'')+String((l&&(l.location_city||l.content))||'').slice(0,60); const ok=await RMBR.blockPost('listing', id, label||null); if(ok){ if(typeof applyFilters==='function') applyFilters(); else location.reload(); } }
async function lcBlockUser(uid, uname){ if(!window.RMBR||!uid) return; const ok=await RMBR.blockUser(uid, uname||null); if(ok && typeof applyFilters==='function') applyFilters(); }   // the shared block state already hides every listing of theirs
// RMBR loads asynchronously; re-filter once the block lists arrive or change so
// blocked content never lingers on the first paint.
document.addEventListener('rmbr:ready',  () => { if (typeof applyFilters === 'function') applyFilters(); });
document.addEventListener('rmbr:changed', () => { if (typeof applyFilters === 'function') applyFilters(); });

// ── Portal post action bar ────────────────────────
// A clean footer. For other people's posts: a non-clickable "🔥 N Offers
// Received" label (only when there are offers) and a "View Listing" button that
// opens the Listing Detail. For the owner's own (not-yet-completed) post: exactly
// two primary buttons on one row — a dynamic status button on the LEFT (Sold /
// Rented / Leased / Bought, per the post category) and View Listing on the RIGHT.
// The status button is now the primary way the owner marks a post completed, so
// the old "Mark as Sold" kebab item was removed (see buildCardMenu).
function buildActionBar(listing, isOwner, isMatch = false) {
    const isSold = listing.status === 'sold';
    const viewBtn = `<button class="lc-view-btn" onclick="lmOpenListing('${listing.id}')">
            <i class="fas fa-arrow-up-right-from-square"></i> View Listing
        </button>`;

    // Owner's own post, not yet completed → [ STATUS ] [ VIEW LISTING ].
    if (isOwner && !isSold) {
        const statusWord = completionLabel(listing.category); // Sold / Rented / Leased / Bought
        return `<div class="lc-actionbar lc-actionbar-owner" onclick="event.stopPropagation()">
            <button class="lc-status-btn" onclick="confirmMarkSold('${listing.id}', this)">
                <i class="fas fa-check-circle"></i> ${statusWord}
            </button>
            ${viewBtn}
        </div>`;
    }

    // When this post is a genuine AI match for one of the current user's listings,
    // the primary button opens the AI Match Engine instead of the Listing Detail.
    const primaryBtn = isMatch
        ? `<button class="lc-view-btn lc-match-btn" onclick="openMatchForListing('${listing.id}')">
            ${brainWidget()}<span class="lc-match-label">Match Engine</span><i class="fas fa-arrow-right lc-match-arrow" aria-hidden="true"></i>
        </button>`
        : viewBtn;

    // Completed post (Sold / Rented / Leased / Bought): show the live countdown to
    // auto-removal where the status button was, so the owner (and any viewer) can
    // see exactly how long until it disappears. The .sold-indicator[data-sold-at]
    // + .sold-countdown are what refreshSoldCountdowns() updates each minute (and
    // its zero-crossing triggers the auto-remove sweep). The diagonal ribbon still
    // marks the SOLD state; this restores the timer that had gone missing.
    if (isSold) {
        const soldAtVal = listing.sold_at || '';
        // Match the diagonal ribbon's colour: green for willing categories
        // (Bought/Rented/Leased), red otherwise (Sold/Rented/Leased).
        const soldIndicator = `<span class="sold-indicator${isWillingCategory(listing.category) ? ' sold-indicator-willing' : ''}" data-sold-at="${soldAtVal}"><i class="fas fa-clock"></i> Removes in <span class="sold-countdown">${soldAtVal ? formatSoldRemaining(soldAtVal) : '24h 0m'}</span></span>`;
        return `<div class="lc-actionbar lc-actionbar-owner" onclick="event.stopPropagation()">
            ${soldIndicator}
            ${viewBtn}
        </div>`;
    }

    // Everyone else (live post): the offers label on the left, the primary button on the right.
    const showOffers = listing.user_id && !listing.is_anonymous;
    const offers = showOffers ? (window._offerCountMap[String(listing.id)] || 0) : 0;
    const offersLabel = (offers > 0 && !isSold)
        ? `<span class="lc-offers-fire" onclick="event.stopPropagation()"><i class="fas fa-fire"></i> ${offers} Offer${offers !== 1 ? 's' : ''} Received</span>`
        : '';
    return `<div class="lc-actionbar" onclick="event.stopPropagation()">
        <div class="lc-actionbar-info">${offersLabel}</div>
        ${primaryBtn}
    </div>`;
}

// Owner-only "who is this post hidden from" popup (opened by the eye-slash
// indicator on the owner's own card). Read-only: resolves the hidden user ids to
// names from profiles. Shown ONLY to the owner (the indicator itself is gated on
// isOwner), so excluded users / other viewers never see this.
async function showVisibilityInfo(listingId) {
    const l = (typeof _lcFindListing === 'function' ? _lcFindListing(listingId) : null)
        || (allListings || []).find(x => String(x.id) === String(listingId))
        || (typeof myListings !== 'undefined' && Array.isArray(myListings) ? myListings.find(x => String(x.id) === String(listingId)) : null);
    if (!l) return;
    const ids = (window.RMVisibility ? RMVisibility.asArray(l.hidden_user_ids) : []).map(String).filter(Boolean);
    let names = [];
    if (ids.length) {
        try {
            const idList = ids.map(encodeURIComponent).join(',');
            const res = await fetch(`${supabaseUrl}/rest/v1/profiles?select=id,full_name&id=in.(${idList})`,
                { headers: _lmAuthHeaders() });
            const rows = await res.json();
            const byId = {}; (rows || []).forEach(r => { byId[String(r.id)] = r.full_name; });
            names = ids.map(id => escapeHtmlSafe(byId[id] || 'realmate member'));
        } catch (e) { names = ids.map(() => 'realmate member'); }
    }
    let ov = document.getElementById('lcVisInfoOverlay');
    if (ov) ov.remove();
    if (!document.getElementById('lcVisInfoCss')) {
        const st = document.createElement('style'); st.id = 'lcVisInfoCss';
        st.textContent =
            '#lcVisInfoOverlay{position:fixed;inset:0;z-index:10001;background:rgba(15,23,42,.55);display:flex;align-items:center;justify-content:center;padding:20px;}'
          + '@media(min-width:769px){#lcVisInfoOverlay{padding-left:260px;}}'
          + '#lcVisInfoCard{background:#fff;border-radius:16px;max-width:360px;width:100%;padding:22px 20px;box-shadow:0 20px 50px rgba(0,0,0,.25);text-align:center;}'
          + '#lcVisInfoCard .lcvi-icon{width:48px;height:48px;border-radius:50%;background:#f1f5f9;display:flex;align-items:center;justify-content:center;margin:0 auto 12px;color:#475569;font-size:18px;}'
          + '#lcVisInfoCard .lcvi-title{font-size:16px;font-weight:800;color:#0f172a;margin-bottom:4px;}'
          + '#lcVisInfoCard .lcvi-sub{font-size:13px;color:#64748b;margin-bottom:14px;}'
          + '#lcVisInfoCard .lcvi-list{text-align:left;max-height:40vh;overflow:auto;margin:0 0 16px;}'
          + '#lcVisInfoCard .lcvi-user{display:flex;align-items:center;gap:8px;font-size:14px;color:#0f172a;padding:7px 10px;border-radius:10px;background:#f8fafc;margin-bottom:6px;}'
          + '#lcVisInfoCard .lcvi-user i{color:#94a3b8;font-size:12px;}'
          + '#lcVisInfoCard .lcvi-close{width:100%;height:42px;border-radius:12px;border:1.5px solid #e2e8f0;background:#fff;color:#334155;font-size:14px;font-weight:700;cursor:pointer;font-family:inherit;}';
        document.head.appendChild(st);
    }
    ov = document.createElement('div'); ov.id = 'lcVisInfoOverlay';
    const listHtml = names.length
        ? `<div class="lcvi-list">${names.map(n => `<div class="lcvi-user"><i class="fas fa-user"></i> ${n}</div>`).join('')}</div>`
        : '';
    ov.innerHTML = `<div id="lcVisInfoCard" onclick="event.stopPropagation()">
        <div class="lcvi-icon"><i class="fas fa-eye-slash"></i></div>
        <div class="lcvi-title">Visibility restricted</div>
        <div class="lcvi-sub">Hidden from ${ids.length} user${ids.length !== 1 ? 's' : ''}. You’ll still see AI matches between this post and their posts — but they won’t see any match involving this post. One-way; it doesn’t block them.</div>
        ${listHtml}
        <button class="lcvi-close" onclick="document.getElementById('lcVisInfoOverlay').remove()">Close</button>
    </div>`;
    ov.addEventListener('click', e => { if (e.target === ov) ov.remove(); });
    document.body.appendChild(ov);
}

// ── Market Price Ticker Algorithm ─────────────────
// KNOWN_PROJECTS moved to match-engine.js (window.RM_MATCH), aliased at top.

// Tokens that are NOT project names (bedroom/unit indicators, common words)
const NON_PROJECT_TOKENS = new Set([
    // Unit/size
    'BR','BDRM','BEDROOM','BEDROOMS','STUDIO','SQM','SQMT','SQMTR',
    // Price/transaction
    'PHP','FOR','SALE','RENT','LEASE','RFO','PSF','PSM','NEGOTIABLE',
    'BUDGET','ASKING','PRICE','ONLY','AVAILABLE','RUSH','SELLING','BUYING',
    'WILLING','OPEN','VIEWING','OFFER','OFFERS','CASH','TERMS',
    // Unit descriptors
    'UNIT','FLOOR','TOWER','BUILDING','BLOCK','LOT','CBD',
    // Locations (should not be mistaken for project names)
    'BGC','MAKATI','TAGUIG','PASIG','MANDALUYONG','ORTIGAS','MANILA',
    'ALABANG','CEBU','QC','EASTWOOD','MCKINLEY','SALCEDO','LEGAZPI',
    'BONIFACIO','GLOBAL','CITY','METRO',
    // Developers
    'ALVEO','SMDC','DMCI','AYALA','MEGAWORLD','FILINVEST','ROCKWELL',
    'CAMELLA','AVIDA','AMAIA','FEDERAL',
]);

// extractPriceRange, extractPrice, _unitToken, _UNIT_RANK, _unitRank, _smallerUnit,
// extractUnit moved to match-engine.js (window.RM_MATCH), aliased at top.

function toTitleCase(str) {
    return str.toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
}

// COMPANY_NAMES, COMPANY_NAME_SET, LEARNED_KEY, getLearnedProjects moved to
// match-engine.js (window.RM_MATCH), aliased at top.

function saveLearnedProject(name) {
    const list = getLearnedProjects();
    const lower = name.toLowerCase();
    const alreadyKnown = KNOWN_PROJECTS.some(p => p.toLowerCase() === lower);
    const alreadyLearned = list.some(p => p.toLowerCase() === lower);
    const isCompany = COMPANY_NAMES.some(c => lower === c);
    if (!alreadyKnown && !alreadyLearned && !isCompany && name.length >= 3) {
        list.push(name);
        localStorage.setItem(LEARNED_KEY, JSON.stringify(list));
    }
}

function allKnownProjects() {
    // Merge official list + learned list, longest-first for correct matching priority
    return [...KNOWN_PROJECTS, ...getLearnedProjects()]
        .sort((a, b) => b.length - a.length);
}

// Patterns that often precede a project name in listing text
const PROJECT_CONTEXT = /(?:project|tower|residences|suites|place|at|near|in|inside|unit\s+at|condo\s+at|property\s+at)\s+([A-Z][A-Za-z0-9]+(?:\s+[A-Z][A-Za-z0-9]+)*)/g;

const MARKET_PAIRS = {
    'FOR SALE': 'WILLING TO BUY', 'WILLING TO BUY': 'FOR SALE',
    'FOR RENT': 'WILLING TO RENT', 'WILLING TO RENT': 'FOR RENT',
    'FOR LEASE': 'WILLING TO LEASE', 'WILLING TO LEASE': 'FOR LEASE'
};
const MARKET_SEGMENTS = {
    ownership: ['FOR SALE', 'WILLING TO BUY'],
    rental: ['FOR RENT', 'WILLING TO RENT'],
    lease: ['FOR LEASE', 'WILLING TO LEASE']
};

function getSegment(cat) {
    for (const [seg, cats] of Object.entries(MARKET_SEGMENTS)) {
        if (cats.includes(cat)) return seg;
    }
    return null;
}

function computeSentiment(supply, demand) {
    if (demand.length > supply.length * 1.5) return 'Strong Buy';
    if (demand.length > supply.length) return 'Buy';
    if (supply.length > demand.length * 1.5) return 'Strong Sell';
    if (supply.length > demand.length) return 'Sell';
    return 'Neutral';
}

function buildMarketPrices(listings) {
    const buckets = {};

    listings.forEach(l => {
        const text = _lmPrimaryText(l.content);
        // Phase 1 structured-first: prefer structured columns, else parse content.
        const price = (l.price != null && l.price !== '') ? Number(l.price) : extractPrice(text);
        const unit  = (l.unit_type != null && String(l.unit_type).trim() !== '') ? String(l.unit_type) : extractUnit(text);
        const proj  = (l.project != null && String(l.project).trim() !== '') ? String(l.project) : extractProject(text);
        if (!price || !unit || !proj) return;
        if (COMPANY_NAMES.some(c => proj.toLowerCase() === c)) return;

        const cat = l.category || '';
        const segment = getSegment(cat);
        if (!segment) return;

        const isSupply = cat.startsWith('FOR');
        const key = `${proj.toLowerCase()}||${unit.toLowerCase()}||${segment}`;
        if (!buckets[key]) buckets[key] = { proj, unit, segment, supplyPrices: [], demandPrices: [], allPrices: [] };
        buckets[key].allPrices.push(price);
        if (isSupply) buckets[key].supplyPrices.push(price);
        else buckets[key].demandPrices.push(price);
    });

    return Object.values(buckets)
        .map(b => {
            const avg = b.allPrices.reduce((s, p) => s + p, 0) / b.allPrices.length;
            const min = Math.min(...b.allPrices);
            const max = Math.max(...b.allPrices);
            const supplyAvg = b.supplyPrices.length ? b.supplyPrices.reduce((s, p) => s + p, 0) / b.supplyPrices.length : null;
            const demandAvg = b.demandPrices.length ? b.demandPrices.reduce((s, p) => s + p, 0) / b.demandPrices.length : null;
            const sentiment = computeSentiment(b.supplyPrices, b.demandPrices);
            const segLabel = b.segment === 'ownership' ? '' : b.segment === 'rental' ? ' Rent' : ' Lease';
            return { ...b, avg, min, max, supplyAvg, demandAvg, sentiment, segLabel, count: b.allPrices.length };
        })
        .sort((a, b) => a.proj.localeCompare(b.proj) || a.segment.localeCompare(b.segment));
}

window._marketPrices = [];

function formatPrice(n) {
    if (n >= 1_000_000) return '₱' + (n / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1_000)     return '₱' + (n / 1_000).toFixed(0) + 'K';
    return '₱' + n.toFixed(0);
}

// Market ticker strip, below the search bar (user, 2026-12-08: back on). ONE rule for
// page load (buildTicker) and every tab switch (selectSegTab): shown on the Live Market
// tab only, while the marketTicker feature is on (featureFlags.js) and not hidden in
// Settings (rm_hide_ticker).
function syncTickerVisibility() {
    const ticker = document.getElementById('tickerWrap');
    let hiddenBySetting = false;
    try { hiddenBySetting = localStorage.getItem('rm_hide_ticker') === '1'; } catch (e) {}
    const showTicker = (activeSegTab === 'FEED' || activeSegTab === 'MARKET') && !hiddenBySetting &&
        (typeof isFeatureEnabled === 'function' ? isFeatureEnabled('marketTicker') : false);
    if (ticker) ticker.style.display = showTicker ? '' : 'none';
    document.querySelector('.listings-grid')?.classList.toggle('no-ticker', !showTicker);
}

function buildTicker(listings) {
    const items = buildMarketPrices(listings);
    window._marketPrices = items;
    const el = document.getElementById('tickerContent');
    if (!el) return;

    if (!items.length) {
        el.innerHTML = `<span class="ticker-loading">No market data yet — post listings to build the price index</span>`;
        el.style.animation = 'none';
        syncTickerVisibility();
        return;
    }

    // Build ticker HTML (doubled for seamless loop). Two-line quotes (2026-12-09, user
    // picked B3): project + unit type on top, the average asking price below with the
    // price range when there is more than one post. Names and units come from member
    // posts, so they are escaped. Display only: no link on the prices.
    function renderItems() {
        return items.map(item => {
            const range = item.count > 1 && item.max > item.min
                ? `<span class="tq-range">${formatPrice(item.min)}–${formatPrice(item.max)}</span>`
                : '';
            const seg = item.segLabel ? `<span class="tq-seg">${escapeHtmlSafe(item.segLabel.trim().toUpperCase())}</span>` : '';
            return `<div class="ticker-item">`
                + `<span class="tq-top"><span class="proj">${escapeHtmlSafe(item.proj.toUpperCase())}</span><span class="unit">· ${escapeHtmlSafe(item.unit)}</span>${seg}</span>`
                + `<span class="tq-bot"><span class="price">${formatPrice(item.avg)}</span>${range}</span>`
                + `</div>`;
        }).join('');
    }

    // Duplicate content so the scroll loops seamlessly
    el.innerHTML = renderItems() + renderItems();

    // Adjust speed based on content length (more items = faster)
    const duration = Math.max(20, items.length * 8);
    el.style.animationDuration = duration + 's';
    syncTickerVisibility();
}

// ── State ─────────────────────────────────────────
let allListings = [];
// false until loadLedger() has actually fetched the listings. applyFilters()
// runs before that on a fresh load (returning from a listing detail RELOADS the
// page — the realtime socket blocks bfcache), so we must show "Loading…" then,
// NOT the "No listings found" empty state (which flashed for ~1s).
let _listingsLoaded = false;
let myListings = [];
let activeCategory = 'ALL';
let activeSegTab = 'MARKET';
let marketCat = 'ALL';
let myListingsSubCat = 'ALL';
// Category filter for the AI Matches tab (mirrors the Live Market category chips).
// 'ALL' shows every match; a category narrows to matched listings of that type.
let aiMatchesCat = 'ALL';
// Pinned is an INDEPENDENT toggle per tab (not a category) — it ANDs with the
// selected category, so "Pinned + For Sale" shows only pinned For Sale items.
let marketPinned = false;
let myListingsPinned = false;
let aiMatchesPinned = false;

function selectSegTab(btn) {
    document.querySelectorAll('.seg-tab').forEach(t => t.classList.remove('active'));
    btn.classList.add('active');
    activeSegTab = btn.dataset.seg;
    // Remember the chosen tab so a refresh / clicking "Portal" reopens it
    // (restorePortalTab reads this on load). Scroll always resets to the top.
    try { localStorage.setItem('rm_portal_tab', activeSegTab); } catch (e) {}

    const feedPane = document.getElementById('feedTabPane');
    const listPane = document.getElementById('listingsTabPane');
    const catFilters = document.getElementById('marketCatFilters');
    const portfolioFilters = document.getElementById('portfolioSubfilter');
    const aiFilters = document.getElementById('aiMatchesCatFilters');

    catFilters.style.display = activeSegTab === 'MARKET' ? 'flex' : 'none';
    portfolioFilters.style.display = activeSegTab === 'PORTFOLIO' ? 'flex' : 'none';
    if (aiFilters) aiFilters.style.display = activeSegTab === 'AI_ENGINE' ? 'flex' : 'none';

    syncTickerVisibility();

    if (activeSegTab === 'FEED') {
        feedPane.style.display = '';
        listPane.style.display = 'none';
    } else {
        feedPane.style.display = 'none';
        listPane.style.display = '';
        if (activeSegTab === 'PORTFOLIO') activeCategory = 'MY_LISTINGS';
        else if (activeSegTab === 'AI_ENGINE') activeCategory = 'MATCHES';
        else if (activeSegTab === 'MARKET') activeCategory = marketCat;
        applyFilters();
        // Opening the Matches tab IS "checking the matches" — mark every match
        // now on screen as seen so the Portal/Matches red badges clear. Only
        // here (and openMatchForListing/showAllMatches); never on Portal load or
        // the Market/Portfolio tabs, so those don't clear an unseen match.
        if (activeSegTab === 'AI_ENGINE') {
            try {
                // Clear both what's rendered now (buildMatchMap) AND anything the
                // global alert already counts as unseen (e.g. a match that arrived
                // via realtime before this client's allListings refreshed) — being
                // on the Matches surface counts as checking them.
                const ids = [...buildMatchMap().keys()].map(String)
                    .concat(window.RMMatchAlert?.getUnseen?.() || []);
                window.RMMatchAlert?.markSeen(ids);
            } catch (e) {}
        }
    }
    // Force reflow so ticker show/hide is measured correctly
    document.querySelector('.top-fixed-wrap')?.offsetHeight;

    const scrollToTop = () => {
        syncTopPadding();
        const mc = document.querySelector('.main-content');
        if (mc) mc.scrollTop = 0;
        window.scrollTo(0, 0);
    };
    syncTopPadding();
    requestAnimationFrame(scrollToTop);
    setTimeout(scrollToTop, 150);
    setTimeout(syncTopPadding, 400);
    setTimeout(syncTopPadding, 800);
}

// The committed search term the Portal is actually filtering by. Empty = no
// search. Only executeSearch() changes this; typing does not.
let activeSearchQuery = '';

// Fires on every keystroke (oninput). Typing must NOT navigate, filter, or change
// the current Portal view — it only refreshes the suggestion dropdown. The search
// runs solely on Enter or when a suggestion is clicked (executeSearch).
function onSearchInput() {
    const q = (document.getElementById('searchInput')?.value || '').trim();
    _portalSuggestOpen = true;   // tapping or typing in the search box opens the dropdown
    // An emptied box means "no search": drop the committed term so the tab's
    // full list comes back, instead of staying filtered by text that is gone.
    if (!q) _clearSearchIfInputEmpty();
    _syncSearchClearBtn();
    // On focus / empty input, pull the account-synced Recent searches (made on
    // other devices), then re-render the list in place.
    if (!q && window.RMSearchHistory && RMSearchHistory.sync) {
        RMSearchHistory.sync('recent', _refreshPortalSuggest);
    }
    renderPortalSuggest(q);
}

// The ✕ at the right edge of the search bar shows whenever there is something to
// clear: text in the box or a committed search.
function _syncSearchClearBtn() {
    const btn = document.getElementById('searchClearBtn');
    if (!btn) return;
    const raw = (document.getElementById('searchInput')?.value || '').trim();
    btn.hidden = !(raw || activeSearchQuery);
}

// ✕ — leave search entirely: empty the box, drop the committed term, and land on
// Live Market at its true top with its normal list. Live Market's own category /
// location / Pinned choices are kept, and My Listings / AI Matches keep theirs —
// only the search is cleared. No reload.
function clearPortalSearch() {
    const inp = document.getElementById('searchInput');
    activeSearchQuery = '';
    if (inp) { inp.value = ''; inp.blur(); }
    closePortalSuggest();
    _syncSearchClearBtn();
    const marketTab = document.querySelector('.seg-tab[data-seg="MARKET"]');
    if (marketTab && activeSegTab !== 'MARKET') selectSegTab(marketTab);   // re-renders Live Market and resets scroll
    else applyFilters();
    // The Portal scrolls the window on mobile and .main-content on desktop — put
    // whichever is the real scroller at its very start.
    const mc = document.querySelector('.main-content');
    if (mc) mc.scrollTop = 0;
    window.scrollTo(0, 0);
}

// The committed search term must never outlive the text in the box. Search only
// ever DERIVES a filtered view in applyFilters() — allListings is never touched —
// so a term left committed after its text was deleted is what made every tab
// look empty ("No listings found") until the page was reloaded.
function _clearSearchIfInputEmpty() {
    const raw = (document.getElementById('searchInput')?.value || '').trim();
    if (raw || !activeSearchQuery) return;
    activeSearchQuery = '';
    _syncSearchClearBtn();
    applyFilters();
}

// Re-render the suggestion dropdown for whatever is in the box RIGHT NOW. Late
// events (the recent-search sync finishing, a history change from another
// device) used to redraw it as the Recent list even though the user had typed
// since — swapping the dropdown's content under them (the "blinking").
function _refreshPortalSuggest() {
    if (!_portalSuggestOpen) return;   // a late sync must not reopen a dropdown the user closed
    renderPortalSuggest((document.getElementById('searchInput')?.value || '').trim());
}

// Commit the typed text as the active search and update the Portal to show the
// matching results. Called on Enter and on suggestion clicks — never while typing.
function executeSearch() {
    const raw = (document.getElementById('searchInput')?.value || '').trim();
    // The keyboard's "check"/Done on an empty box is not a search: dismiss the
    // keyboard and leave Recent searches showing.
    if (!raw && !activeSearchQuery) { document.getElementById('searchInput')?.blur(); return; }
    activeSearchQuery = raw.toLowerCase();
    _syncSearchClearBtn();
    if (raw && window.RMSearchHistory) RMSearchHistory.add('recent', raw);   // persist recent
    closePortalSuggest();
    document.getElementById('searchInput')?.blur();   // dismiss the keyboard on the "check"/search key
    // Feed is a hidden/reserved tab; if somehow active, land the results in the
    // Live Market list. selectSegTab() re-runs applyFilters with the term already
    // committed above, so the switch alone shows the results.
    if (activeSearchQuery && activeSegTab === 'FEED') {
        const marketTab = document.querySelector('.seg-tab[data-seg="MARKET"]');
        if (marketTab) { selectSegTab(marketTab); return; }
    }
    // Behavioural intelligence (dormant unless enabled): search executed.
    if (activeSearchQuery) { try { window.RMTrack && RMTrack.emit('search', { query: activeSearchQuery }); } catch(e){} }
    applyFilters();
}

// ── Portal search intelligence ─────────────────────────────────────────────
// Keyword search, not phrase search. The query is split into meaningful terms
// and each term is matched against the listing's own fields — project, location,
// category, unit type, agent, then the caption — as whole words (or a word
// prefix / one-letter typo), never as a loose mid-word substring. A listing is a
// result when at least one meaningful term matches; the more terms and the
// stronger the field, the higher it ranks. So "Makati condo" still finds a Makati
// listing whose caption never says "condo".
const _LM_SEARCH_STOP = new Set(['a', 'an', 'the', 'in', 'at', 'on', 'of', 'to', 'for', 'and', 'or', 'with',
    'near', 'around', 'by', 'from', 'is', 'are', 'any', 'some', 'me', 'my', 'looking', 'need', 'want', 'find', 'show']);
// Generic property words: they add relevance when present, but when the query
// also names something specific ("Makati condo") they can't qualify a listing on
// their own — otherwise every condo anywhere would come back.
const _LM_SEARCH_SOFT = new Set(['condo', 'condominium', 'unit', 'property', 'propertie', 'listing', 'home',
    'house', 'apartment', 'residential', 'real', 'estate', 'place', 'space']);

function _lmSearchNorm(s) {
    return String(s || '').normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f]/g, '')   // NFKD also folds styled Unicode "fonts" to plain letters
       
        .replace(/[^a-z0-9]+/g, ' ').trim();
}
// Fold spelling variants of one concept into a single token:
// "1 bedroom" / "1-BR" / "1 bed" → "1br";  "for sale" → "forsale".
function _lmSearchCanon(s) {
    return _lmSearchNorm(s)
        .replace(/\b(\d)\s*(?:bedrooms?|beds?|br)\b/g, '$1br')
        .replace(/\bfor (sale|rent|lease)\b/g, 'for$1')
        .replace(/\bwilling to (buy|rent|lease)\b/g, 'willingto$1');
}
function _lmSearchStem(w) { return (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) ? w.slice(0, -1) : w; }
function _lmSearchWords(s) {
    const out = new Set();
    (_lmSearchNorm(s) + ' ' + _lmSearchCanon(s)).split(' ').forEach(w => { if (w) out.add(_lmSearchStem(w)); });
    return out;
}
function _lmSearchTerms(q) {
    const seen = new Set();
    return _lmSearchCanon(q).split(' ').map(_lmSearchStem).filter(t => {
        if (!t || seen.has(t) || _LM_SEARCH_STOP.has(t)) return false;
        if (t.length < 2 || /^\d+$/.test(t)) return false;   // a lone digit / number says nothing by itself
        seen.add(t); return true;
    });
}
// One edit apart (substitution, insertion or deletion) — forgives a single typo.
function _lmSearchNear(a, b) {
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0, j = 0, edits = 0;
    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) { i++; j++; continue; }
        if (++edits > 1) return false;
        if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
    }
    return edits + (a.length - i) + (b.length - j) <= 1;
}
// How well one term matches a set of words: 1 whole word, 0.6 word prefix,
// 0.5 one-letter typo, 0 none.
function _lmSearchHit(term, words) {
    if (words.has(term)) return 1;
    let best = 0;
    if (term.length >= 3) {
        for (const w of words) {
            if (w.startsWith(term)) return 0.6;
            if (term.length >= 5 && !best && _lmSearchNear(term, w)) best = 0.5;
        }
    }
    return best;
}
function _lmSearchFields(l) {
    const content = l.content || '';
    let locs = [], project = '';
    try { locs = extractLocations(content) || []; } catch (_) {}
    try { project = extractProject(content) || ''; } catch (_) {}
    return [
        { w: 5, words: _lmSearchWords([l.project, project].filter(Boolean).join(' ')) },
        { w: 5, words: _lmSearchWords([l.location_area, l.location_city].concat(locs).filter(Boolean).join(' ')) },
        { w: 4, words: _lmSearchWords(l.category) },
        { w: 4, words: _lmSearchWords(l.unit_type) },
        { w: 3, words: _lmSearchWords(l.is_anonymous ? '' : l.user_name) },
        { w: 2, words: _lmSearchWords(content) },
    ];
}
// ── Query intent ──
// A query mixes different kinds of information. "Makati condominium for sale" is
// a LOCATION (Makati), a CATEGORY (For Sale) and a keyword (condominium). What
// the query states as a category, location or unit type is a hard requirement,
// checked against the listing's own category / location / unit — before any
// relevance ranking. Whatever is left is ranked as keywords.
const _LM_SEARCH_CATS = {
    forsale: 'FOR SALE', forrent: 'FOR RENT', forlease: 'FOR LEASE',
    willingtobuy: 'WILLING TO BUY', willingtorent: 'WILLING TO RENT', willingtolease: 'WILLING TO LEASE',
    wtb: 'WILLING TO BUY', wtr: 'WILLING TO RENT', wtl: 'WILLING TO LEASE',
};
let _lmIntentMemo = { q: null, intent: null };
function _lmSearchIntent(q) {
    if (_lmIntentMemo.q === q) return _lmIntentMemo.intent;
    const cats = new Set(), units = [], locs = [], locWords = new Set();
    // Locations: the shared location engine names them (aliases included —
    // "bonifacio global city" is BGC). Each shortest phrase it recognises is
    // consumed, so its words aren't also treated as plain keywords.
    const words = _lmSearchNorm(q).split(' ').filter(Boolean);
    for (let n = Math.min(4, words.length); n >= 1; n--) {
        for (let i = 0; i + n <= words.length; i++) {
            const span = words.slice(i, i + n);
            if (span.some(w => locWords.has(w)) || span.every(w => _LM_SEARCH_STOP.has(w))) continue;
            let found = [];
            try { found = extractLocations(span.join(' ')) || []; } catch (_) {}
            if (!found.length) continue;
            // Prefer the tightest phrase: only take a longer span if no part of it names the place alone.
            if (n > 1) {
                let partial = false;
                for (let m = 1; m < n && !partial; m++) for (let j = 0; j + m <= n && !partial; j++) {
                    try { partial = (extractLocations(span.slice(j, j + m).join(' ')) || []).length > 0; } catch (_) {}
                }
                if (partial) continue;
            }
            found.forEach(t => { if (!locs.includes(t)) locs.push(t); });
            span.forEach(w => locWords.add(_lmSearchStem(w)));
        }
    }
    const terms = [];
    _lmSearchTerms(q).forEach(t => {
        if (_LM_SEARCH_CATS[t]) cats.add(_LM_SEARCH_CATS[t]);
        else if (/^\dbr$|^studio$/.test(t)) units.push(t);
        else if (!locWords.has(t)) terms.push(t);
    });
    const intent = { cats, locs, units, terms };
    _lmIntentMemo = { q, intent };
    return intent;
}
function _lmSearchLocText(l) {
    return (l.location_city || l.location_area)
        ? [l.location_area, l.location_city].filter(Boolean).join(', ')
        : _lmPrimaryText(l.content);
}
function _lmSearchInLocation(l, tag) {
    const text = _lmSearchLocText(l);
    try { if (window.RM_LOC && RM_LOC.matchesFilter) return !!RM_LOC.matchesFilter(text, 'city:' + tag); } catch (_) {}
    let tags = []; try { tags = extractLocations(text) || []; } catch (_) {}
    return tags.some(x => String(x).toLowerCase() === String(tag).toLowerCase());
}

// Relevance of a listing for a query: 0 = not a result. Higher = more of the
// query matched, in more important fields.
function listingSearchScore(l, q) {
    const intent = _lmSearchIntent(q);
    if (!intent.cats.size && !intent.locs.length && !intent.units.length && !intent.terms.length) return 0;
    let score = 0, matched = 0;
    // 1) Hard requirements, from the listing's real fields — never from wording
    //    in its caption (a For Rent post that mentions "for sale" stays For Rent).
    if (intent.cats.size) {
        if (!intent.cats.has(String(l.category || '').toUpperCase().trim())) return 0;
        score += 4; matched++;
    }
    if (intent.locs.length) {
        if (!intent.locs.some(tag => _lmSearchInLocation(l, tag))) return 0;
        score += 5; matched++;
    }
    if (intent.units.length) {
        const unitWords = _lmSearchWords((l.unit_type || '') + ' ' + _lmPrimaryText(l.content));
        if (!intent.units.some(u => unitWords.has(u))) return 0;
        score += 4; matched++;
    }
    // 2) Keywords: ranked. A specific keyword ("Kroma") must match to qualify; a
    //    generic one ("condominium") only adds relevance when something else in
    //    the query already identifies the listing.
    const terms = intent.terms;
    if (terms.length) {
        const fields = _lmSearchFields(l);
        const specific = terms.filter(t => !_LM_SEARCH_SOFT.has(t));
        let kw = 0, specificMatched = 0;
        terms.forEach(t => {
            let best = 0;
            fields.forEach(f => { const hit = _lmSearchHit(t, f.words); if (hit) best = Math.max(best, hit * f.w); });
            if (best) { score += best; kw++; if (!_LM_SEARCH_SOFT.has(t)) specificMatched++; }
        });
        if (specific.length && !specificMatched) return 0;   // names something this listing isn't
        if (!matched && !kw) return 0;                        // nothing matched at all
        matched += kw;
    }
    return matched * 100 + score;
}
function listingMatchesQuery(l, q) { return listingSearchScore(l, q) > 0; }
// ── /Portal search intelligence ────────────────────────────────────────────

// ── Portal search suggestions (people + posts, Portal-scoped) ───────────────
// Real-time: another tab/iframe/device changed the Portal recent-search list —
// re-render live if the Recent dropdown is currently open (no refresh needed).
window.addEventListener('rmsh-remote', function (e) {
    if (e && e.detail && e.detail.scope === 'recent') {
        const box = document.getElementById('portalSuggest');
        if (box && box.classList.contains('open')) { try { _refreshPortalSuggest(); } catch (_) {} }
    }
});

// Repaint the author block (name, photo, Verified badge) of every visible card
// for listing `l` in place — no grid rebuild, so scroll / banners / counters stay.
function _lcRepaintAuthor(l) {
    if (!l || l.id == null || l.is_anonymous) return;
    document.querySelectorAll('[id="lc-' + String(l.id).replace(/"/g, '') + '"]').forEach(card => {
        const nameText = card.querySelector('.lc-profile-name .lc-seller-name-text');
        if (nameText && l.user_name) nameText.textContent = l.user_name;
        const av = card.querySelector('.lc-profile-avatar');
        const src = l.user_img || avatarFallback(l.user_name);
        if (av && av.getAttribute('src') !== src) av.setAttribute('src', src);
        const nameBox = card.querySelector('.lc-profile-name');
        if (nameBox) {
            nameBox.querySelectorAll('.rm-verified-seal').forEach(x => x.remove());
            // drop the word-joiner text that sits before a seal
            Array.from(nameBox.childNodes).forEach(n => { if (n.nodeType === 3 && n.nodeValue === '\u2060') n.remove(); });
            if (l.user_verified_as && window.RMVerified) nameBox.insertAdjacentHTML('beforeend', '&#8288;' + RMVerified.seal(l.user_verified_as, 14).trimStart());
        }
    });
}

// Real-time: a member changed their name/picture (RMProfileLive). Keep Portal
// search current without a refetch: update the author snapshot on every listing
// they own (so future suggestion renders + listing cards stay fresh), then patch
// any matching People row in the OPEN suggestion dropdown in place.
window.addEventListener('rm-profile-live', function (e) {
    const d = e && e.detail; if (!d || !d.id) return;
    const uid = String(d.id);
    try {
        const prof = d.profile || null;
        if (Array.isArray(allListings)) {
            allListings.forEach(l => {
                if (l && String(l.user_id) === uid && !l.is_anonymous) {
                    if (d.full_name != null) l.user_name = d.full_name;
                    if (d.avatar_url !== undefined) l.user_img = d.avatar_url || '';
                    // Job + admin-granted badge too (same rule as _resolveLiveAuthors).
                    if (prof) {
                        if ('job_title' in prof) l.user_job = lmValidPosition(prof.job_title);
                        if ('verified_as' in prof) l.user_verified_as = prof.verified_as || null;
                    }
                    _lcRepaintAuthor(l);
                }
            });
        }
    } catch (_) {}
    try {
        const sug = window.__portalSuggest && window.__portalSuggest.people;
        if (Array.isArray(sug)) sug.forEach(p => { if (String(p.id) === uid) { if (d.full_name != null) p.name = d.full_name; if (d.avatar_url !== undefined) p.img = d.avatar_url || ''; } });
    } catch (_) {}
    const box = document.getElementById('portalSuggest');
    if (!box || !box.classList.contains('open')) return;
    const sel = (window.CSS && CSS.escape) ? CSS.escape(uid) : uid;
    box.querySelectorAll('.ps-item[data-uid="' + sel + '"]').forEach(function (row) {
        const nameEl = row.querySelector('.ps-name');
        const imgEl = row.querySelector('.ps-avatar');
        if (nameEl && d.full_name != null) nameEl.textContent = d.full_name;
        if (imgEl) imgEl.src = (d.avatar_url && !String(d.avatar_url).includes('ui-avatars.com'))
            ? d.avatar_url
            : `https://ui-avatars.com/api/?name=${encodeURIComponent(d.full_name || '?')}&background=0f172a&color=32cd32`;
    });
});
function renderPortalSuggest(q) {
    const box = document.getElementById('portalSuggest');
    if (!box) return;
    q = (q || '').toLowerCase().trim();
    // Empty input (focused / just cleared): show the user's Recent searches instead
    // of live suggestions. Each is re-runnable, individually removable, and there's
    // a Clear all. Persistent + per-user via RMSearchHistory.
    if (!q) {
        // Feed posts are retired: old 'post' entries are no longer shown.
        const hist = (window.RMSearchHistory ? RMSearchHistory.list('recent') : []).filter(e => e && e.type !== 'post');
        window.__portalRecent = hist;
        if (!hist.length) { box.classList.remove('open'); box.innerHTML = ''; return; }
        let rh = `<div class="ps-section ps-section-recent">Recent searches<button class="ps-clear-all" onclick="event.stopPropagation(); portalClearRecent()">Clear all</button></div>`;
        hist.forEach((e, idx) => {
            // CSS-background media (no <img>, no ui-avatars) → never a broken glyph.
            const media = RMSearchHistory.mediaHTML(e, { postIcon: 'fa-store' });
            rh += `<div class="ps-item ps-recent" onclick="portalRecentClick(${idx})">
                ${media}
                <div class="ps-info"><div class="ps-name">${escapeHtmlSafe(e.label || (isPost ? 'Listing' : ''))}</div>${e.sub ? `<div class="ps-sub">${escapeHtmlSafe(e.sub)}</div>` : ''}</div>
                <button class="ps-recent-del" aria-label="Remove" onclick="event.stopPropagation(); portalDelRecentKey('${jsEscSafe(RMSearchHistory.keyOf(e))}')"><i class="fas fa-xmark"></i></button>
            </div>`;
        });
        box.innerHTML = rh;
        box.classList.add('open');
        return;
    }

    const localUser = JSON.parse(localStorage.getItem('user') || 'null');

    const tokens = q.split(/\s+/).filter(Boolean);

    // People — unique non-anonymous agents who have listings, matched by name/job
    const peopleMap = new Map();
    allListings.forEach(l => {
        if (l.is_anonymous || !l.user_id) return;
        const name = l.user_name || '';
        const job = l.user_job || '';
        const hay = (name + ' ' + job).toLowerCase();
        if (!tokens.every(t => hay.includes(t))) return;
        if (!peopleMap.has(l.user_id)) {
            peopleMap.set(l.user_id, { id: l.user_id, name, job, img: l.user_img || '' });
        }
    });
    const people = [...peopleMap.values()].slice(0, 4);

    // Seed the shared live-profile cache, then overlay each suggestion with the
    // LATEST known name/avatar (realtime cache wins over the listing snapshot) so a
    // rename / new picture shows even on a result rendered right after the change.
    try {
        if (window.RMProfileLive) {
            RMProfileLive.prime(people.map(p => ({ id: p.id, full_name: p.name, avatar_url: p.img })));
            people.forEach(p => {
                const live = RMProfileLive.get(p.id);
                if (live) { if (live.full_name != null) p.name = live.full_name; if (live.avatar_url !== undefined) p.img = live.avatar_url || ''; }
            });
        }
    } catch (e) {}

    // Posts — the most relevant listings for the typed keywords (see listingSearchScore).
    const posts = allListings
        .map(l => ({ l, s: listingSearchScore(l, q) }))
        .filter(x => x.s > 0)
        .sort((a, b) => b.s - a.s)
        .slice(0, 6)
        .map(x => x.l);

    window.__portalSuggest = { people, posts };

    if (!people.length && !posts.length) {
        box.innerHTML = `<div class="ps-empty">No people or posts match “${escapeHtmlSafe(q)}”.</div>`;
        box.classList.add('open');
        return;
    }

    let html = '';
    if (people.length) {
        html += `<div class="ps-section">People</div>`;
        people.forEach((p, i) => {
            const img = p.img || `https://ui-avatars.com/api/?name=${encodeURIComponent(p.name || '?')}&background=0f172a&color=32cd32`;
            html += `<div class="ps-item" data-uid="${escapeHtmlSafe(String(p.id || ''))}" onclick="portalSuggestPerson(${i})">
                <img loading="lazy" decoding="async" class="ps-avatar" src="${img}" onerror="this.src='https://ui-avatars.com/api/?name=?&background=0f172a&color=32cd32'">
                <div class="ps-info"><div class="ps-name">${escapeHtmlSafe(p.name || 'Member')}</div>${p.job ? `<div class="ps-sub">${escapeHtmlSafe(p.job)}</div>` : ''}</div>
                <span class="ps-tag">People</span>
            </div>`;
        });
    }
    if (posts.length) {
        html += `<div class="ps-section">Posts</div>`;
        posts.forEach((l, i) => {
            const cat = l.category || '';
            const snippet = (l.content || '').replace(/\s+/g, ' ').trim().slice(0, 64);
            html += `<div class="ps-item" onclick="portalSuggestPost(${i})">
                <span class="ps-post-icon"><i class="fas fa-store"></i></span>
                <div class="ps-info"><div class="ps-name">${escapeHtmlSafe(snippet)}${(l.content || '').length > 64 ? '…' : ''}</div><div class="ps-sub">${escapeHtmlSafe((l.user_name && !l.is_anonymous) ? l.user_name : 'Anonymous')}</div></div>
                <span class="ps-tag ps-tag-post">${escapeHtmlSafe(cat)}</span>
            </div>`;
        });
    }
    box.innerHTML = html;
    box.classList.add('open');
}

// Clicking a suggested PERSON routes straight to that person's Profile — never a
// general search. (Own name → own profile; anyone else → their profile page.)
function portalSuggestPerson(i) {
    const p = (window.__portalSuggest?.people || [])[i];
    if (!p || !p.id) return;
    // Save the PERSON the user opened (with their avatar), not the typed text.
    if (window.RMSearchHistory) RMSearchHistory.add('recent', { type: 'person', id: p.id, label: p.name || 'Member', sub: p.job, img: p.img || '' });
    closePortalSuggest();
    const me = JSON.parse(localStorage.getItem('user') || 'null');
    // Through the shared profile opener (the app's Me tab, Portal kept alive) —
    // a plain location.href replaced the Portal page itself, so Back reloaded it.
    rmOpenProfileTab((me && String(me.id) === String(p.id))
        ? 'dashboard.html'
        : 'dashboard.html?user_id=' + encodeURIComponent(p.id));
}

// Clicking a suggested POST routes straight to that specific Listing's detail page
// — never a general search of the Portal grid.
function portalSuggestPost(i) {
    const l = (window.__portalSuggest?.posts || [])[i];
    if (!l || l.id == null) return;
    // Save the POST the user opened, with its thumbnail + a readable label.
    if (window.RMSearchHistory) {
        const thumb = (l.image_urls && l.image_urls[0]) || l.image_url || l.cover_image_url || '';
        const snippet = (l.content || '').replace(/\s+/g, ' ').trim().slice(0, 60) || (l.category || 'Listing');
        const poster = (l.user_name && !l.is_anonymous) ? l.user_name : 'Anonymous';
        RMSearchHistory.add('recent', { type: 'listing', id: l.id, label: snippet, sub: poster, img: thumb });
    }
    closePortalSuggest();
    lmOpenListing(l.id);
}

// Whether the search dropdown (Recent searches / suggestions) is meant to be
// showing. It is opened by the search box (tap or typing) and closed ONLY by
// closePortalSuggest(), which is called for a deliberate action: a tap outside
// the search area, a scroll of the Portal, picking a row, running a search, ✕,
// or Escape. Losing focus is not one of them.
let _portalSuggestOpen = false;
function closePortalSuggest() {
    _portalSuggestOpen = false;
    const box = document.getElementById('portalSuggest');
    if (box) { box.classList.remove('open'); }
}
// Dismissing the keyboard (its "check"/Done) blurs the search box. That leaves the
// Recent-searches dropdown open — the user may still want to pick from it.
function onPortalSearchBlur() {
    _clearSearchIfInputEmpty();   // keyboard dismissed on an emptied box → show the full list again
}

// ── Portal recent-searches (persistent, per-user) ──────────────────────────
// Tapping a recent entry re-opens the actual thing the user clicked before: a
// person → their profile, a listing → its detail, a plain query → re-run it.
function portalRecentClick(idx) {
    const e = (window.__portalRecent || [])[idx];
    if (!e) return;
    // Route each entity to itself — person → profile, listing → its detail,
    // query → re-run.
    if (e.type === 'person' && e.id) {
        closePortalSuggest();
        const me = JSON.parse(localStorage.getItem('user') || 'null');
        // Shared profile opener (see portalSuggestPerson) — never replace the Portal.
        rmOpenProfileTab((me && String(me.id) === String(e.id)) ? 'dashboard.html' : 'dashboard.html?user_id=' + encodeURIComponent(e.id));
    } else if (e.type === 'listing' && e.id != null) {
        closePortalSuggest();
        lmOpenListing(e.id);
    } else {
        const inp = document.getElementById('searchInput');
        if (inp) inp.value = e.label || '';
        executeSearch();
    }
}
function portalDelRecentKey(key) {
    if (window.RMSearchHistory) RMSearchHistory.remove('recent', key);
    _refreshPortalSuggest();   // re-render the recent list in place
}
function portalClearRecent() {
    if (window.RMSearchHistory) RMSearchHistory.clear('recent');
    _refreshPortalSuggest();
}

function escapeHtmlSafe(s) {
    return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
// Escape a string for safe embedding inside a single-quoted inline on* handler.
function jsEscSafe(s) {
    return String(s || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

document.addEventListener('click', e => {
    if (!e.target.closest('.search-wrap')) closePortalSuggest();
});
// Scrolling the Portal closes the dropdown; scrolling INSIDE the dropdown does
// not. This listens for the scroll gesture itself (a finger moving, a wheel
// turning) and where it started, rather than for scroll events — the page also
// scrolls on its own when the keyboard opens or closes, and that is not the user
// scrolling the Portal.
(function () {
    const inSearch = t => !!(t && t.closest && t.closest('.search-wrap'));
    const onGesture = e => { if (_portalSuggestOpen && !inSearch(e.target)) closePortalSuggest(); };
    document.addEventListener('touchmove', onGesture, { passive: true });
    document.addEventListener('wheel', onGesture, { passive: true });
})();
document.addEventListener('keydown', e => { if (e.key === 'Escape') closePortalSuggest(); });

function selectMarketCat(btn) {
    // Only the CATEGORY chips are mutually exclusive — leave the Pinned toggle alone.
    document.querySelectorAll('#marketCatFilters .chip[data-cat]').forEach(c => c.classList.remove('active'));
    btn.classList.add('active');
    marketCat = btn.dataset.cat;
    activeCategory = marketCat;
    applyFilters();
    setTimeout(syncTopPadding, 50);
}

// Pinned toggle — independent of the category chips. Toggles the tab's pinned
// state and re-filters; the category selection is untouched, so Pinned ANDs with
// whatever category is selected. scope: 'market' | 'mylistings' | 'aimatches'.
function togglePinned(scope) {
    const rowId = scope === 'market' ? 'marketCatFilters'
                : scope === 'mylistings' ? 'portfolioSubfilter'
                : 'aiMatchesCatFilters';
    let on;
    if (scope === 'market') on = (marketPinned = !marketPinned);
    else if (scope === 'mylistings') on = (myListingsPinned = !myListingsPinned);
    else on = (aiMatchesPinned = !aiMatchesPinned);
    const row = document.getElementById(rowId);
    const btn = row && row.querySelector('.chip-pin');
    if (btn) btn.classList.toggle('active', on);
    applyFilters();
    setTimeout(syncTopPadding, 50);
}

// AI Matches tab — filter the matches by listing category. activeCategory stays
// 'MATCHES' (this is still the match pool); aiMatchesCat narrows it in applyFilters.
function selectAiMatchesCat(btn) {
    document.querySelectorAll('#aiMatchesCatFilters .chip[data-cat]').forEach(c => c.classList.remove('active'));
    btn.classList.add('active');
    aiMatchesCat = btn.dataset.cat;
    applyFilters();
    setTimeout(syncTopPadding, 50);
}

function selectCat(btn) {
    selectSegTab(btn);
}

function selectSubCat(btn) {
    // Only the category sub-chips are mutually exclusive — leave the Pinned toggle.
    document.querySelectorAll('#portfolioSubfilter .chip-sub[data-sub]').forEach(c => c.classList.remove('active'));
    btn.classList.add('active');
    myListingsSubCat = btn.dataset.sub;
    applyFilters();
}

// ── Smart AI Matching Engine ─────────────────────

// LOCATION_KEYWORDS, LOCATION_ZONES, ADJACENT_ZONES, getLocationZone,
// locationProximity, FEATURE_KEYWORDS, extractLocations moved to match-engine.js
// (window.RM_MATCH), aliased at top.

// Best single location string for a highlight — uses the shared engine's
// intelligence (most specific sub-locality + city, first city on ambiguity).
// Falls back to joining the raw extracted tags.
function displayLocations(text) {
    if (typeof window !== 'undefined' && window.RM_LOC) {
        return window.RM_LOC.displayLocation(text || '');
    }
    const locs = extractLocations(text || '');
    return locs.length ? locs.join(', ') : '';
}

// levenshtein moved to match-engine.js (window.RM_MATCH), aliased at top.

// fuzzyMatchProject, extractProjectFull, extractProject, extractFeatures,
// extractBudgetRange, _bedTokensForMatch, _bedTokensSubject, unitTypesForMatch,
// parseListing, computeMatchScore moved to match-engine.js (RM_MATCH), aliased at top.

// Build a map: other listing id → which of my listings it matches (used for the
// AI-match banner/label on cards that match one of the viewer's own listings).
// Objective per-listing match count (listing id → number of AI matches it has),
// computed for EVERY listing so the "N AI Matches Found" figure is shown to all
// users, not just the owner. Not filtered by the viewer's dismissed set — it's a
// consistent, listing-intrinsic number for everyone.
// A listing is "completed" once its owner marks it Sold / Bought / Rented /
// Leased. In the DB every one of those writes status='sold' (only the DISPLAYED
// word changes with the post category), but we accept all four plus a generic
// 'completed' so the rule holds no matter what value a future status writes. A
// completed listing stays VISIBLE with its ribbon for 24h, but it can NEVER be
// matched: it is excluded from the AI-match pool, from every match count, and
// from every match view — active listings only. (Core rule: Active → matchable,
// Sold/Bought/Rented/Leased → not matchable.)
const RM_COMPLETED_STATUSES = new Set(['sold', 'bought', 'rented', 'leased', 'completed']);
function isCompletedListing(l) {
    return !!l && RM_COMPLETED_STATUSES.has(String(l.status || '').toLowerCase());
}
function isMatchableListing(l) { return !isCompletedListing(l); }

let matchCountMap = new Map();
function buildMatchMap() {
    const map = new Map();
    matchCountMap = new Map();

    // Completed listings are filtered out of BOTH sides here, so they neither
    // generate matches (as one of mine) nor appear/count as a match (as another's).
    const parsedMine = myListings.filter(isMatchableListing).map(parseListing);
    const parsedAll = allListings.filter(isMatchableListing).map(parseListing);
    const dismissed = getDismissedMatches();
    // Avoid Matching: authors whose posts I don't want matched with (my own pref).
    const _avoid = (window._lmAvoidIds instanceof Set) ? window._lmAvoidIds : new Set();
    const _myId = window._lmMyId != null ? String(window._lmMyId) : null;

    // ── General match count for every listing ──
    // Bucket by category so each listing only compares against its partner set
    // (computeMatchScore also early-returns on non-complementary categories).
    // A post with several requirements (WTL + WTB) can match under each of their
    // intents, so it is bucketed — and looks for partners — under all of them.
    const intentsOf = p => {
        const out = [p.category];
        (p.variants || []).forEach(v => { if (!out.includes(v.category)) out.push(v.category); });
        return out;
    };
    const byCategory = new Map();
    parsedAll.forEach(p => intentsOf(p).forEach(cat => {
        const arr = byCategory.get(cat);
        if (arr) arr.push(p); else byCategory.set(cat, [p]);
    }));
    parsedAll.forEach(L => {
        let count = 0;
        const candidates = [];
        intentsOf(L).forEach(cat => (byCategory.get(PARTNER_MAP[cat]) || []).forEach(O => { if (!candidates.includes(O)) candidates.push(O); }));
        const lIsMine = _myId && String(L.userId) === _myId;
        candidates.forEach(O => {
            if (O.userId === L.userId) return;
            // MUST mirror the AI Match Engine's filter EXACTLY (showAllMatches) so the
            // count on a post can never disagree with the matches the engine displays:
            // exclude matches the viewer dismissed, and use the same score>0 threshold.
            if (dismissed.has(String(O.id))) return;
            // Avoid Matching only affects the counts on MY OWN listings (what I see).
            if (lIsMine && _avoid.has(String(O.userId))) return;
            if (computeMatchScore(L, O).score > 0) count++;
        });
        matchCountMap.set(String(L.raw.id), count);
    });

    parsedMine.forEach(mine => {
        parsedAll.forEach(other => {
            if (other.userId === mine.userId) return;
            if (dismissed.has(String(other.id))) return; // user dismissed this match
            if (_avoid.has(String(other.userId))) return; // I chose to avoid this author
            const { score, reasons } = computeMatchScore(mine, other);
            if (score < 10) return;

            const existing = map.get(other.id);
            if (!existing || existing.matchScore < score) {
                map.set(other.id, {
                    myCategory: mine.raw.category,
                    myContent: mine.raw.content,
                    myListing: mine.raw,
                    matchScore: score,
                    matchReasons: reasons
                });
            }
        });
    });

    return map;
}

// Fill the location dropdown with the WHOLE Philippines, grouped by region
// (via the shared location engine), so a user can filter by any location — not
// only the ones a current listing happens to mention. The encoded option values
// ("region:NCR", "prov:Cavite", "city:Makati") drive hierarchy-aware filtering
// in applyFilters (pick a region/province → every listing in it matches).
// Preserves the user's current choice. Falls back to the legacy pool-derived
// list when the engine isn't loaded. Called once after listings load.
function populateLocationFilter() {
    const sel = document.getElementById('locationInput');
    if (!sel) return;
    const prev = sel.value;
    const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

    let groups = [];
    if (window.RM_LOC && window.RM_LOC.filterOptions) {
        groups = window.RM_LOC.filterOptions();
        sel.innerHTML = '<option value="">All Locations</option>' +
            groups.map(g => `<optgroup label="${esc(g.label)}">` +
                g.options.map(o => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('') +
                '</optgroup>').join('');
    } else {
        // Legacy fallback — distinct locations actually present in the pool.
        const set = new Set();
        (allListings || []).forEach(l => {
            extractLocations(l.content || '').forEach(loc => { if (loc && loc.trim()) set.add(loc.trim()); });
        });
        const locs = [...set].sort((a, b) => a.localeCompare(b));
        sel.innerHTML = '<option value="">All Locations</option>' +
            locs.map(l => `<option value="${esc(l.toLowerCase())}">${esc(l)}</option>`).join('');
        groups = locs.length ? [{ label: 'Locations', options: locs.map(l => ({ value: l.toLowerCase(), label: l })) }] : [];
    }
    if (prev && [...sel.options].some(o => o.value === prev)) sel.value = prev;

    // Mirror the same options into the custom dropdown panel + sync the trigger.
    buildLocationPanel(groups);
    syncLocationTrigger();
}

// ── Custom Location dropdown (visual layer over the hidden <select>) ──────
// Builds the panel rows from the SAME groups the <select> uses, so the dataset
// and filtering logic are untouched — only the presentation changes.
function buildLocationPanel(groups) {
    const box = document.getElementById('locOptions');
    if (!box) return;
    const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    // "All Locations" reset row first (no group heading), then each region group.
    let html = `<button type="button" class="loc-option" role="option" data-value="" data-label="All Locations" onclick="selectLocationOption(this.dataset.value, this.dataset.label)"><i class="fas fa-map-marker-alt"></i><span class="loc-option-name">All Locations</span></button>`;
    (groups || []).forEach(g => {
        html += `<div class="loc-group-heading">${esc(g.label)}</div>`;
        g.options.forEach(o => {
            html += `<button type="button" class="loc-option" role="option" data-value="${esc(o.value)}" data-label="${esc(o.label)}" onclick="selectLocationOption(this.dataset.value, this.dataset.label)"><i class="fas fa-map-marker-alt"></i><span class="loc-option-name">${esc(o.label)}</span></button>`;
        });
    });
    box.innerHTML = html;
}

// Reflect the current <select> value in the trigger label + the panel's selected row.
function syncLocationTrigger() {
    const sel = document.getElementById('locationInput');
    if (!sel) return;
    const opt = sel.options[sel.selectedIndex];
    const label = (sel.value && opt) ? opt.textContent : 'All Locations';
    const trg = document.getElementById('locTriggerLabel');
    const selText = document.getElementById('locSelectedText');
    if (trg) trg.textContent = label;
    if (selText) selText.textContent = label;
    const wrap = sel.closest('.location-wrap');
    if (wrap) wrap.classList.toggle('active', !!sel.value);
}

function _locOutsideClose(e) {
    const wrap = document.getElementById('marketLocationFilter');
    if (wrap && !wrap.contains(e.target)) closeLocationPanel();
}

function toggleLocationPanel(e) {
    if (e) e.stopPropagation();
    const panel = document.getElementById('locPanel');
    if (!panel) return;
    if (panel.hasAttribute('hidden')) openLocationPanel();
    else closeLocationPanel();
}

function openLocationPanel() {
    const panel = document.getElementById('locPanel');
    const trg = document.getElementById('locTrigger');
    if (!panel) return;
    panel.removeAttribute('hidden');
    if (trg) trg.setAttribute('aria-expanded', 'true');
    const search = document.getElementById('locSearchInput');
    // Reset the search to show the full list, but DO NOT focus the input — opening
    // the dropdown is browse/scroll only. The keyboard must only appear when the
    // user explicitly taps the "Search location..." field (no auto-focus here).
    if (search) { search.value = ''; filterLocationOptions(''); }
    // Pre-highlight the first option for keyboard nav (highlighted, NOT selected).
    _locSetActive(0);
    // Keyboard navigation (↑/↓/Enter/Esc) while the panel is open — works whether or
    // not the search field is focused. Capture-phase so we can preventDefault before
    // the input moves its caret / the page scrolls / a form submits.
    document.addEventListener('keydown', _locPanelKeydown, true);
    // Defer binding so the opening click itself doesn't immediately close it.
    setTimeout(() => document.addEventListener('click', _locOutsideClose, true), 0);
}

function closeLocationPanel() {
    const panel = document.getElementById('locPanel');
    const trg = document.getElementById('locTrigger');
    if (panel) panel.setAttribute('hidden', '');
    if (trg) trg.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', _locOutsideClose, true);
    document.removeEventListener('keydown', _locPanelKeydown, true);
    _locActiveIndex = -1;
    const box = document.getElementById('locOptions');
    if (box) box.querySelectorAll('.loc-option.loc-active').forEach(o => o.classList.remove('loc-active'));
}

// ── Keyboard navigation for the Location dropdown ────────────────────────
// Operates on the currently VISIBLE (filtered) option rows. Complements mouse/
// touch — never replaces it. Scrolls only inside the options list, never the page.
let _locActiveIndex = -1;

function _locVisibleOptions() {
    const box = document.getElementById('locOptions');
    if (!box) return [];
    return [...box.querySelectorAll('.loc-option')].filter(o => o.style.display !== 'none');
}

// Keep the active row visible by scrolling ONLY the options container (not the page).
function _locScrollActiveIntoView(el) {
    const box = document.getElementById('locOptions');
    if (!box || !el) return;
    const br = box.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    if (er.top < br.top) box.scrollTop -= (br.top - er.top);
    else if (er.bottom > br.bottom) box.scrollTop += (er.bottom - br.bottom);
}

function _locSetActive(idx) {
    const opts = _locVisibleOptions();
    const box = document.getElementById('locOptions');
    if (box) box.querySelectorAll('.loc-option.loc-active').forEach(o => o.classList.remove('loc-active'));
    if (!opts.length) { _locActiveIndex = -1; return; }
    idx = Math.max(0, Math.min(idx, opts.length - 1));
    const el = opts[idx];
    el.classList.add('loc-active');
    _locActiveIndex = idx;
    _locScrollActiveIntoView(el);
}

function _locMoveActive(dir) {
    const opts = _locVisibleOptions();
    if (!opts.length) { _locActiveIndex = -1; return; }
    const cur = opts.findIndex(o => o.classList.contains('loc-active'));
    let idx = cur < 0 ? (dir > 0 ? 0 : opts.length - 1) : cur + dir;
    _locSetActive(idx);
}

function _locPanelKeydown(e) {
    const panel = document.getElementById('locPanel');
    if (!panel || panel.hasAttribute('hidden')) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); _locMoveActive(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); _locMoveActive(-1); }
    else if (e.key === 'Enter') {
        const opts = _locVisibleOptions();
        const cur = opts.findIndex(o => o.classList.contains('loc-active'));
        if (cur >= 0) { e.preventDefault(); const el = opts[cur]; selectLocationOption(el.dataset.value, el.dataset.label); }
    }
    else if (e.key === 'Escape') { e.preventDefault(); closeLocationPanel(); }
}

// Filter the visible option rows by the search query; hide group headings that
// end up with no visible options. Purely presentational — the <select> is intact.
function filterLocationOptions(query) {
    const box = document.getElementById('locOptions');
    if (!box) return;
    const q = (query || '').trim().toLowerCase();
    box.querySelectorAll('.loc-option').forEach(row => {
        const name = (row.dataset.label || '').toLowerCase();
        row.style.display = (!q || name.includes(q)) ? '' : 'none';
    });
    box.querySelectorAll('.loc-group-heading').forEach(h => {
        let sib = h.nextElementSibling, anyVisible = false;
        while (sib && !sib.classList.contains('loc-group-heading')) {
            if (sib.classList.contains('loc-option') && sib.style.display !== 'none') { anyVisible = true; break; }
            sib = sib.nextElementSibling;
        }
        h.style.display = anyVisible ? '' : 'none';
    });
    // Keep the keyboard highlight on a visible result: if the current active row was
    // filtered out (or none is set), reset to the first visible result. No results →
    // no highlight (Arrow/Enter then do nothing).
    const active = box.querySelector('.loc-option.loc-active');
    if (!active || active.style.display === 'none') _locSetActive(0);
}

// Select a location: set the hidden <select>, sync UI, close, and run the EXISTING
// filter logic (unchanged).
function selectLocationOption(value, label) {
    const sel = document.getElementById('locationInput');
    if (sel) {
        sel.value = value || '';
        // If the exact encoded value isn't an option (shouldn't happen), fall back to All.
        if (sel.value !== (value || '')) sel.value = '';
    }
    syncLocationTrigger();
    closeLocationPanel();
    applyLocationFilter();
}

function applyLocationFilter() {
    const sel = document.getElementById('locationInput');
    const btn = document.getElementById('locationOkBtn');
    const wrap = sel?.closest('.location-wrap');
    const hasFilter = sel?.value !== '';
    if (btn)  btn.classList.toggle('applied', hasFilter);
    if (wrap) wrap.classList.toggle('active', hasFilter);
    // Behavioural intelligence (dormant unless enabled): location filter applied.
    if (hasFilter) { try { window.RMTrack && RMTrack.emit('filter', { filters: { location: sel.value } }); } catch(e){} }
    applyFilters();
}

function applyFilters() {
    // The Portal filters by the COMMITTED search term (set on Enter / suggestion
    // click), never the live input — so typing updates suggestions without
    // changing what the Portal shows. See onSearchInput / executeSearch.
    const q    = activeSearchQuery;
    const loc  = (document.getElementById('locationInput')?.value || '').trim();
    const grid = document.getElementById('listingsGrid');
    if (!grid) return;

    const matchMap = buildMatchMap();
    const localUser = JSON.parse(localStorage.getItem('user'));

    let pool;
    const myUserId = myListings[0]?.user_id;
    const othersOnly = l => !myUserId || l.user_id !== myUserId;

    // Build the pool by CATEGORY for the active tab, then AND the independent
    // Pinned toggle on top (Pinned + category shows only pinned items of that
    // category). Each tab has its own category selection and its own Pinned toggle.
    let pinnedActive = false;
    if (activeCategory === 'MATCHES') {
        pool = allListings.filter(l => othersOnly(l) && matchMap.has(l.id));
        if (aiMatchesCat !== 'ALL') pool = pool.filter(l => l.category === aiMatchesCat);
        pinnedActive = aiMatchesPinned;
    } else if (activeCategory === 'MY_LISTINGS') {
        pool = allListings.filter(l => localUser && l.user_name === localUser.name);
        if (myListingsSubCat !== 'ALL') pool = pool.filter(l => l.category === myListingsSubCat);
        pinnedActive = myListingsPinned;
    } else {
        // Live Market: activeCategory is 'ALL' or a specific category.
        pool = (activeCategory === 'ALL') ? [...allListings]
                                          : allListings.filter(l => l.category === activeCategory);
        pinnedActive = marketPinned;
    }
    // Independent Pinned toggle — intersect the category pool with pinned ids.
    if (pinnedActive) {
        const pins = getPinnedIds();
        pool = pool.filter(l => pins.includes(String(l.id)));
    }

    // Hide posts the user has dismissed (except on My Listings — you can't dismiss your own)
    if (activeCategory !== 'MY_LISTINGS') {
        const dismissedSet = getDismissedMatches();
        if (dismissedSet.size) pool = pool.filter(l => !dismissedSet.has(String(l.id)));
    }

    // UGC safety (App Store Guideline 1.2): hide listings from whole-account
    // blocks (Block user) and individually blocked listings (Block post).
    if (window.RMBR) pool = pool.filter(l => !(RMBR.isBlocked(l.user_id, l.user_name) || RMBR.isPostBlocked('listing', l.id)));

    // Search refines the pool built above; each result keeps its relevance so the
    // sort below can put the best matches first.
    const searchRel = new Map();
    if (q) pool = pool.filter(l => { const s = listingSearchScore(l, q); if (s > 0) searchRel.set(l.id, s); return s > 0; });
    const byRelevance = (a, b) => (searchRel.get(b.id) || 0) - (searchRel.get(a.id) || 0);
    // Location filter. With the shared engine the dropdown value is level-encoded
    // ("region:NCR" / "prov:Cavite" / "city:Makati") and matching is hierarchy-
    // aware — a region/province matches every listing within it. Without the
    // engine, fall back to the legacy exact-tag (lowercased) comparison.
    if (loc) {
        if (window.RM_LOC && window.RM_LOC.matchesFilter) {
            pool = pool.filter(l => window.RM_LOC.matchesFilter(((l.location_city || l.location_area) ? [l.location_area, l.location_city].filter(Boolean).join(', ') : _lmPrimaryText(l.content)), loc));
        } else {
            const locLower = loc.toLowerCase();
            pool = pool.filter(l => extractLocations((l.location_city || l.location_area) ? [l.location_area, l.location_city].filter(Boolean).join(' ') : (l.content || '')).some(x => x.toLowerCase() === locLower));
        }
    }

    // Re-rendering the SAME view (a block made in another tab, a listing edited
    // elsewhere, the sold sweep, rmbr:ready…) must not move the reader. The
    // rebuild used to render only the first page of cards, so a reader further
    // down had the page shrink under them (the browser pulled the scroll up),
    // then grow again as the next page loaded — the Portal "bouncing" with no
    // scroll code involved. Keep as many cards as were shown and put the card
    // being read back where it was. A real view change starts from the top.
    const viewKey = [activeCategory, aiMatchesCat, myListingsSubCat, pinnedActive, q, loc].join('|');
    const sameView = viewKey === _lcViewKey;
    _lcViewKey = viewKey;
    const keepCount = sameView ? _lcRenderedCount : 0;
    const readAnchor = (sameView && _portalOnScreen()) ? _lcReadAnchor() : null;

    grid.innerHTML = '';
    if (!pool.length) {
        // Still fetching (e.g. a fresh reload after returning from a listing
        // detail — the realtime socket blocks bfcache, so Back RELOADS this
        // page)? Show the loading spinner, never "No listings found": there's no
        // data to filter yet, so any empty result here just means "not loaded".
        // The empty state below is only truthful once the listings have loaded.
        if (!_listingsLoaded) {
            grid.innerHTML = `<div class="empty-state"><i class="fas fa-spinner fa-spin"></i><p>Loading listings…</p></div>`;
            return;
        }
        const msg = activeCategory === 'MATCHES'
            ? (aiMatchesPinned
                ? 'No pinned matches here.<br><small>Pin a match, or turn off Pinned.</small>'
                : aiMatchesCat !== 'ALL'
                    ? 'No matches in this category.<br><small>Try “All” or a different category.</small>'
                    : 'No matches for your listings yet.<br><small>Post a listing on your profile and the AI will find partner listings here.</small>')
            : ((marketPinned || myListingsPinned)
                ? 'No pinned items here.<br><small>Pin an item, or turn off Pinned.</small>'
                : 'No listings found.<br><small>Try a different filter or search term.</small>');
        grid.innerHTML = `<div class="empty-state"><i class="fas fa-satellite-dish"></i><p>${msg}</p></div>`;
        return;
    }

    // Pre-compute FMV for all FOR SALE listings
    const fmvMap = new Map();
    try {
        const forSaleListings = allListings.filter(l => l.category === 'FOR SALE');
        pool.forEach(l => {
            if (l.category === 'FOR SALE') {
                const result = calculateFMV(l, forSaleListings);
                if (result) fmvMap.set(l.id, result);
            }
        });
    } catch(e) { console.warn('FMV error:', e); }

    // NEWEST active first everywhere — "newest" = the post's latest 3-day repost
    // time (portalPostedAt), so every post comes back to the top every 3 days.
    // On the MATCHES tab, a brand-new match must be
    // the topmost match — recency is the primary sort; match score only breaks ties
    // between posts of the same age (previously it sorted by score alone, so a newer
    // match landed below an older high-scoring one).
    if (activeCategory === 'MATCHES') {
        pool.sort((a, b) => byRelevance(a, b) ||
            (portalPostedAt(b) - portalPostedAt(a)) ||
            ((matchMap.get(b.id)?.matchScore || 0) - (matchMap.get(a.id)?.matchScore || 0)));
    } else {
        // Most relevant search results first; newest first when equally relevant
        // (and always, when there is no search).
        pool.sort((a, b) => byRelevance(a, b) || (portalPostedAt(b) - portalPostedAt(a)));
    }
    // Nexus personalization re-rank (spec §6): reorder the ALREADY-ELIGIBLE matches
    // by behavioural relevance to the current user. Gated by NEXUS_ENGINE +
    // NEXUS_MATCH_RANKING (both OFF by default). It NEVER changes membership — the
    // hard eligibility gates in match-engine.js are untouched (§7) — and any error
    // falls back to the sort above (§21).
    if (activeCategory === 'MATCHES') {
        try {
            if (window.NexusRank && NexusRank.isEnabled()) {
                const ranked = NexusRank.reorder(pool.slice(), l => (matchMap.get(l.id)?.matchScore || 0));
                if (Array.isArray(ranked) && ranked.length === pool.length) { pool.length = 0; for (const x of ranked) pool.push(x); }
            }
        } catch (e) { /* fallback: keep the existing order */ }
    }
    // Render in BATCHES so the Portal never builds every listing at once. Building
    // all cards + their images + completion-sash geometry in one synchronous burst
    // was spiking hard enough to crash the iOS web view's content process — which
    // iOS then reloaded, re-rendered, and crashed again: the "Portal keeps
    // reloading itself" loop (verified: content-visibility was active, session
    // preserved, accelerating cadence — a content-process crash loop, not memory).
    // Show the first page immediately; append more as the user nears the bottom.
    _lcRenderPool = pool;
    _lcRenderCtx = { matchMap: matchMap, fmvMap: fmvMap, matchCountMap: matchCountMap };
    _lcRenderedCount = 0;
    _lcRenderNextBatch();
    while (_lcRenderedCount < keepCount && _lcRenderedCount < _lcRenderPool.length) _lcRenderNextBatch();
    if (readAnchor) _lcRestoreAnchor(readAnchor);
}

var _lcRenderPool = [], _lcRenderCtx = null, _lcRenderedCount = 0, _lcRenderIO = null;
var _lcViewKey = null;   // the view the rendered cards belong to (see applyFilters)

// The card at the top of the reader's view, plus the cards after it — if that
// card is gone after a rebuild (e.g. its author was just blocked) the next one
// still on the page takes its place.
function _lcReadAnchor() {
    const a = _topVisibleCard();
    if (!a) return null;
    const ids = [];
    for (let c = a; c && ids.length < 40; c = c.nextElementSibling) if (c.id) ids.push(c.id);
    return { ids: ids, top: a.getBoundingClientRect().top };
}
// One correction, right after the rebuild — no re-asserting.
function _lcRestoreAnchor(an) {
    for (const id of an.ids) {
        const el = document.getElementById(id);
        if (el) { const d = el.getBoundingClientRect().top - an.top; if (Math.abs(d) > 1) _nudgeScroll(d); return; }
    }
}
var LC_PAGE = 12;
function _lcRenderNextBatch() {
    var grid = document.getElementById('listingsGrid');
    if (!grid || !_lcRenderCtx) return;
    var s0 = document.getElementById('lc-sentinel'); if (s0) s0.remove();
    var end = Math.min(_lcRenderedCount + LC_PAGE, _lcRenderPool.length);
    for (var i = _lcRenderedCount; i < end; i++) {
        var l = _lcRenderPool[i];
        grid.appendChild(buildListingCard(l, _lcRenderCtx.matchMap.get(l.id) || null, _lcRenderCtx.fmvMap.get(l.id) || null, _lcRenderCtx.matchCountMap.get(String(l.id)) || 0));
    }
    _lcRenderedCount = end;
    requestAnimationFrame(function () { fitCompletionSashes(grid); });
    if (_lcRenderedCount < _lcRenderPool.length) {
        // A sentinel just below the last card; when it scrolls near the viewport we
        // render the next page (rootMargin pre-loads it so scrolling stays smooth).
        var sen = document.createElement('div');
        sen.id = 'lc-sentinel'; sen.style.cssText = 'height:1px;grid-column:1/-1;';
        grid.appendChild(sen);
        if (_lcRenderIO) _lcRenderIO.disconnect();
        _lcRenderIO = new IntersectionObserver(function (entries) {
            if (entries.some(function (e) { return e.isIntersecting; })) { _lcRenderIO.disconnect(); _lcRenderNextBatch(); }
        }, { rootMargin: '800px' });
        _lcRenderIO.observe(sen);
    } else if (_lcRenderIO) { _lcRenderIO.disconnect(); _lcRenderIO = null; }
}

function selectCatByName(catName) {
    const chip = document.querySelector(`.chip[data-cat="${catName}"]`);
    if (chip) selectCat(chip);
}

// ── Your Listing collapse/expand ──────────────────
function toggleYourListing() {
    const body = document.getElementById('yourListingBody');
    const arrow = document.getElementById('yourListingArrow');
    if (!body || !arrow) return;
    body.classList.toggle('collapsed');
    arrow.classList.toggle('collapsed');
}

function applyAutoMinimize() {
    const body = document.getElementById('yourListingBody');
    const arrow = document.getElementById('yourListingArrow');
    if (!body || !arrow) return;
    if (localStorage.getItem('rm_auto_open_listing') === '1') {
        body.classList.remove('collapsed');
        arrow.classList.remove('collapsed');
    } else {
        body.classList.add('collapsed');
        arrow.classList.add('collapsed');
    }
}

// ── Load ledger ───────────────────────────────────
// Overlays each listing's stored user_name/user_img/user_job (a snapshot
// taken when the listing was posted) with the poster's LIVE profile data,
// looked up by user_id — so when someone updates their name, profile
// picture, OR position (position is now admin-assigned only, from the
// Users page in admin.html) it shows on all their existing listings.
// Anonymous posts keep their alias. Accepts any number of listing arrays
// and mutates the rows in place with a single fetch.
async function _resolveLiveAuthors(...arrays) {
    const rows = arrays.flat().filter(Boolean);
    const live = rows.filter(r => r && !r.is_anonymous && r.user_id);
    const uids = [...new Set(live.map(r => r.user_id))];
    if (!uids.length) return;
    try {
        const { data } = await _sb.from('profiles').select('id,full_name,avatar_url,job_title,verified_as').in('id', uids);
        const byId = {};
        (data || []).forEach(p => { byId[p.id] = p; });
        live.forEach(r => {
            const p = byId[r.user_id];
            if (!p) return;
            if (p.full_name)  r.user_name = p.full_name;
            if (p.avatar_url) r.user_img  = p.avatar_url;
            // Unconditional (not `if (p.job_title)`) — a live position that's
            // no longer valid (admin cleared it, or it's legacy free text)
            // must clear a listing's stale user_job snapshot too, not leave
            // the old value standing because the live value "wasn't truthy".
            r.user_job = lmValidPosition(p.job_title);
            r.user_verified_as = p.verified_as || null;   // admin-granted seal (rm-verified.js)
        });
    } catch (e) { console.warn('[LiveAuthors] resolve failed', e); }
}

async function loadLedger(silent) {
    const grid = document.getElementById('listingsGrid');
    if (!silent) grid.innerHTML = `<div class="empty-state"><i class="fas fa-spinner fa-spin"></i><p>Loading listings…</p></div>`;

    const localUser = JSON.parse(localStorage.getItem('user'));

    const [{ data, error }, { data: mine }] = await Promise.all([
        _sb.from('listings').select('*').eq('archived', false)
            .order('created_at', { ascending: false }),
        localUser
            ? _sb.from('listings').select('*').eq('archived', false).eq('user_id', (await _sb.auth.getUser()).data?.user?.id || '__none__')
                .order('created_at', { ascending: false })
            : Promise.resolve({ data: [] }),
        typeof loadMatesCache === 'function' ? loadMatesCache() : Promise.resolve(),
        preloadOfferCounts()
    ]);

    if (error || !data) {
        if (!silent) grid.innerHTML = `<div class="empty-state"><i class="fas fa-exclamation-circle"></i><p>Failed to load listings</p></div>`;
        return;
    }

    // Overlay each listing's stored author snapshot with the poster's LIVE
    // profile (name + avatar), so renames / new profile pictures show up on
    // their existing posts immediately.
    await _resolveLiveAuthors(data, mine);

    // ── Visibility Controls: filter listings this viewer isn't allowed to
    // discover (hidden from their specific account). The owner always sees their
    // own posts, and matching runs on this same set — so a hidden viewer's client
    // never renders, matches against, or links to the listing, while the owner's
    // client (which never filters its own posts) keeps every match & analytic.
    if (window.RMVisibility) {
        try {
            const myId = (await _sb.auth.getUser()).data?.user?.id || null;
            const unlockedOwners = await RMVisibility.fetchUnlockedOwnerIds(_sb, myId);
            // Cache so the realtime INSERT/UPDATE handler can enforce the SAME
            // visibility rule synchronously (a new/edited hidden listing must never
            // enter this viewer's pool live, bypassing this fetch-time filter).
            window._lmMyId = myId; window._lmUnlockedOwners = unlockedOwners;
            // Avoid Matching: my own avoid_match_user_ids — authors whose posts I don't
            // want matched with. buildMatchMap uses this to exclude them from MY matches.
            try {
                const { data: _av } = await _sb.from('profiles').select('avoid_match_user_ids').eq('id', myId).maybeSingle();
                window._lmAvoidIds = new Set(((_av && _av.avoid_match_user_ids) || []).map(String));
            } catch (e) { window._lmAvoidIds = new Set(); }
            allListings = data.filter(l => RMVisibility.visibleToViewer(l, myId, unlockedOwners));
        } catch (e) {
            console.warn('[Visibility] filter failed, showing all:', e);
            allListings = data;
        }
    } else {
        allListings = data;
    }

    // Hide listings whose OWNER has DEACTIVATED their account. The grid, the
    // ticker, and AI matching all read allListings, so filtering it here removes
    // deactivated owners from all three at once. Fail-open — RMDeact never throws
    // and returns an empty hidden-set on any error, so nothing disappears wrongly.
    if (window.RMDeact) {
        try {
            const _dOwners = allListings.map(l => l.user_id).filter(Boolean);
            const _dHidden = await RMDeact.deactivatedSet(_dOwners);
            if (_dHidden.size) allListings = allListings.filter(l => !l.user_id || !_dHidden.has(String(l.user_id)));
        } catch (e) { /* show all on error */ }
    }
    myListings = mine || [];
    _listingsLoaded = true;   // fetch done → applyFilters may now show empty state

    // Sold listings past their 24h window are removed everywhere (and finalized
    // in the DB where this client has permission) before anything renders.
    await sweepExpiredSoldListings();

    buildTicker(allListings);

    const learned = getLearnedProjects();
    if (learned.length) console.log('[Realmate] Auto-detected projects:', learned);

    populateLocationFilter();
    applyFilters();
    startSoldCountdowns();

    // Report the full current AI-match set to the global alert system so the
    // Portal/Matches red badges reflect it on EVERY page. This does NOT mark
    // anything seen (opening the Portal must not clear a badge) and does NOT
    // fire the banner (that's reserved for genuine realtime arrivals) — it just
    // records which listings currently match one of mine, keyed by listing id.
    try {
        const _mm = buildMatchMap();
        window.RMMatchAlert?.recordMatches([..._mm.keys()].map(String));
        _lmRecordAiMatches(_mm);
    } catch (e) {}
}

// Admin › AI Matches record: report every match in the Portal's authoritative
// match map (buildMatchMap — the same set, pairing and engine result the member
// sees) to the shared ai_matches table via match-alert.js. Fire-and-forget; a
// missing table or failed write never affects matching or the UI.
function _lmRecordAiMatches(map) {
    try {
        if (!map || !window.RMMatchAlert || typeof RMMatchAlert.recordAiMatches !== 'function') return;
        const byId = new Map((allListings || []).map(l => [String(l.id), l]));
        const rows = [];
        map.forEach((m, otherId) => {
            const other = byId.get(String(otherId));
            if (!other || !m || !m.myListing) return;
            const res = computeMatchScore(parseListing(m.myListing), parseListing(other));
            rows.push({
                user_listing_id: m.myListing.id, matched_listing_id: other.id, matched_user_id: other.user_id || null,
                score: res.score, grade: res.grade || null, reasons: res.reasons || null, analysis: res.analysis || null
            });
        });
        RMMatchAlert.recordAiMatches(rows);
    } catch (e) { /* the record is for Admin only — never disrupt the Portal */ }
}

// ── AI Match view ─────────────────────────────────
// Re-run the AI Match Engine scan: show the SAME "Scanning…" body state used when
// returning from a Listing Detail via Back, re-fetch the latest listings, then
// re-render the matches. Shared by the topbar title tap (when already at top) and by
// pull-to-refresh — so both use the exact same Scanning experience, in the body.
async function rescanMatchEngine() {
    var ctx = null;
    try { ctx = JSON.parse(sessionStorage.getItem('rm_matchCtx') || 'null'); } catch (e) {}
    if (!ctx || ctx.listingId == null) return;
    var box = document.getElementById('matchesContainer');
    if (box) box.innerHTML = '<div class="empty-state"><i class="fas fa-spinner fa-spin"></i><p>Scanning…</p></div>';
    try { if (window.loadLedger) await loadLedger(true); } catch (e) {}
    try { showAllMatches(ctx.listingId, ctx.scrollToId, true); } catch (e) {}
}
window.rescanMatchEngine = rescanMatchEngine;

// AI Match Engine topbar title/button tap: if not at the top, route to the topmost
// position; if already at the top, refresh the engine (re-scan, showing the Scanning
// state in the body — the same experience as returning from a Listing Detail).
function onMatchTitleClick() {
    if (_lmScrollNow() > 4) {
        try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { try { window.scrollTo(0, 0); } catch (e2) {} }
        var mc = document.querySelector('.main-content');
        if (mc) { try { mc.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { mc.scrollTop = 0; } }
    } else {
        rescanMatchEngine();
    }
}
window.onMatchTitleClick = onMatchTitleClick;

function exitMatchView() {
    // Opened from another tab/page (Profile → AI Matches badge)? Back returns there.
    let _ret = null;
    try { _ret = JSON.parse(sessionStorage.getItem('rm_matchCtx') || 'null'); } catch (e) {}
    localStorage.removeItem('matchQuery');
    localStorage.removeItem('matchResults');
    sessionStorage.removeItem('rm_matchCtx');
    try { document.documentElement.classList.remove('rm-inmatch'); } catch (e) {}
    document.getElementById('matchView').style.display = 'none';
    document.getElementById('ledgerView').style.display = '';
    const fb = document.querySelector('.filter-bar');
    if (fb) fb.style.display = '';
    const topWrap = document.querySelector('.top-fixed-wrap');
    if (topWrap) topWrap.style.display = '';
    syncTopPadding();
    // The ledger's cards were only HIDDEN while the match view was up (not
    // destroyed), so return to the EXACT post the engine was opened from WITHOUT
    // re-fetching (a silent loadLedger re-rendered the grid and, on any data shift,
    // dropped the user on a different post). Scroll to the saved return card
    // (the opened post) directly — more reliable than the top-visible-card snapshot,
    // which returned "near" but not the actual post. Retry while layout settles.
    var _rid = window._matchReturnCardId;
    var _backOK = false;
    if (_rid) {
        var _back = function () {
            var el = document.getElementById(_rid);
            if (el) { el.scrollIntoView({ behavior: 'auto', block: 'center' }); return true; }
            return false;
        };
        _backOK = _back();
        requestAnimationFrame(_back);
        setTimeout(_back, 120); setTimeout(_back, 350); setTimeout(_back, 700);
    }
    if (!_backOK) { try { restorePortalScroll(); } catch (e) {} }
    else { try { sessionStorage.removeItem(RM_SCROLL_KEY); } catch (e) {} }
    window._matchReturnCardId = null;
    if (_ret && _ret.returnTab) {
        try {
            if (window.parent && window.parent !== window && typeof window.parent.rmTab === 'function') {
                window.parent.rmTab(_ret.returnTab);   // reveals that tab exactly as it was left
                return;
            }
        } catch (e) {}
    }
    if (_ret && _ret.returnUrl && /^[a-z0-9_-]+\.html(\?[^#]*)?$/i.test(_ret.returnUrl)) {
        location.replace(_ret.returnUrl);
    }
}

// Subtle "AI Matches activated" chime — a short two-note ascending blip
// synthesized via Web Audio (no asset). Played when the user opens the AI
// Matches counter or the AI Match Engine (a genuine click/tap), giving quiet
// feedback that the interaction fired. Never during scrolling or mere display.
// One shared AudioContext, resumed lazily; entirely best-effort.
var _aimActx = null;
function playMatchSound() {
    try {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        if (!_aimActx) _aimActx = new AC();
        if (_aimActx.state === 'suspended') _aimActx.resume();
        var t = _aimActx.currentTime;
        var g = _aimActx.createGain();
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.06, t + 0.02); // gentle
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
        g.connect(_aimActx.destination);
        var o = _aimActx.createOscillator();
        o.type = 'sine';
        o.frequency.setValueAtTime(523, t);         // C5
        o.frequency.setValueAtTime(784, t + 0.09);  // → G5, a small ascending "activated" lift
        o.connect(g);
        o.start(t); o.stop(t + 0.3);
    } catch (e) { /* audio is best-effort; never disrupt the interaction */ }
}

function openMatchForListing(otherListingId) {
    const other = allListings.find(l => String(l.id) === String(otherListingId));
    if (!other) return;
    playMatchSound();   // AI Match Engine opened on a matching post
    if (isCompletedListing(other)) return;   // completed → not matchable
    const parsedOther = parseListing(other);
    // Find the specific (still-active) myListing that actually scores against this card
    const myMatch = (typeof myListings !== 'undefined' ? myListings : []).find(l => {
        if (isCompletedListing(l)) return false;
        const { score } = computeMatchScore(parseListing(l), parsedOther);
        return score > 0;
    });
    if (!myMatch) return;
    // Opening a specific match's detail view = checking it → clear its badge.
    try { window.RMMatchAlert?.markSeen(String(otherListingId)); } catch (e) {}
    showAllMatches(myMatch.id, otherListingId);
}

function _dismissKey() {
    const u = JSON.parse(localStorage.getItem('user') || 'null');
    return u?.id ? `dismissed_matches_${u.id}` : 'dismissed_matches_anon';
}

function getDismissedMatches() {
    try { return new Set(JSON.parse(localStorage.getItem(_dismissKey()) || '[]').map(String)); }
    catch { return new Set(); }
}

function confirmDismissMatch(listingId) {
    // Show bottom-sheet confirmation
    let overlay = document.getElementById('dismissMatchOverlay');
    if (!overlay) {
        if (!document.getElementById('dismissMatchOverlayCss')) {
            const dmst = document.createElement('style');
            dmst.id = 'dismissMatchOverlayCss';
            // Desktop: bottom sheet centered over the Portal content area (past the
            // 240px left sidebar), matching the delete-confirm + kebab sheets.
            dmst.textContent = '@media (min-width:769px){#dismissMatchOverlay{padding-left:240px;}}';
            document.head.appendChild(dmst);
        }
        overlay = document.createElement('div');
        overlay.id = 'dismissMatchOverlay';
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:9999;display:flex;align-items:flex-end;justify-content:center;';
        overlay.innerHTML = `
            <div id="dismissMatchSheet" style="background:#fff;border-radius:20px 20px 0 0;padding:24px 20px 36px;width:100%;max-width:480px;box-shadow:0 -4px 30px rgba(0,0,0,0.15);">
                <div style="width:40px;height:4px;background:#e2e8f0;border-radius:4px;margin:0 auto 20px;"></div>
                <div style="text-align:center;margin-bottom:20px;">
                    <div style="width:52px;height:52px;border-radius:50%;background:#fff5f5;border:2px solid #fca5a5;display:flex;align-items:center;justify-content:center;margin:0 auto 12px;">
                        <i class="fas fa-times" style="color:#ef4444;font-size:20px;"></i>
                    </div>
                    <div style="font-size:16px;font-weight:800;color:#0f172a;margin-bottom:6px;">Dismiss this post?</div>
                    <div style="font-size:13px;color:#64748b;line-height:1.5;">This post will be hidden from your feed and Matches. <strong>This cannot be undone.</strong></div>
                </div>
                <button id="dismissMatchConfirmBtn" style="width:100%;height:44px;border-radius:12px;border:none;background:#ef4444;color:#fff;font-size:14px;font-weight:700;cursor:pointer;font-family:inherit;margin-bottom:10px;">Yes, Dismiss</button>
                <button onclick="document.getElementById('dismissMatchOverlay').remove();" style="width:100%;height:44px;border-radius:12px;border:1.5px solid #e2e8f0;background:#fff;color:#64748b;font-size:14px;font-weight:600;cursor:pointer;font-family:inherit;">Cancel</button>
            </div>`;
        overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
        document.body.appendChild(overlay);
    }
    document.getElementById('dismissMatchConfirmBtn').onclick = () => {
        overlay.remove();
        dismissMatch(listingId);
    };
}

function dismissMatch(listingId) {
    const dismissed = getDismissedMatches();
    dismissed.add(String(listingId));
    localStorage.setItem(_dismissKey(), JSON.stringify([...dismissed]));
    // Also record it on the shared match record (Admin › AI Matches can then see
    // who dismissed what, and when). The phone's own list above stays the source
    // for hiding it here.
    try { window.RMMatchAlert?.recordDismiss?.(listingId); } catch (e) {}
    // Slide the card out of the AI Match view (now a full Live Market card) and
    // refresh the match count / empty state.
    const mvCard = document.querySelector(`#matchesContainer #lc-${listingId}`)
                || document.querySelector(`.match-card[data-listing-id="${listingId}"]`);
    if (mvCard) {
        mvCard.style.transition = 'opacity 0.25s, transform 0.25s';
        mvCard.style.opacity = '0';
        mvCard.style.transform = 'translateX(40px)';
        setTimeout(() => {
            mvCard.remove();
            const container = document.getElementById('matchesContainer');
            const remaining = container ? container.querySelectorAll('.listing-card, .match-card').length : 0;
            const badge = document.getElementById('matchCountBadge');
            if (badge) badge.textContent = `${remaining} match${remaining !== 1 ? 'es' : ''}`;
            if (!remaining && container) {
                container.innerHTML = `
                    <div class="no-matches">
                        <i class="fas fa-satellite-dish"></i>
                        <h3>No Matches Yet</h3>
                        <p>The AI Engine will alert you when a partner listing enters the market.</p>
                    </div>`;
            }
        }, 260);
    }
    // Re-render the market grid so the dismissed post disappears from the feed too
    if (typeof applyFilters === 'function' && document.getElementById('listingsGrid')) applyFilters();
}

// Open the Portal tab (in the app shell via rmOpen, which loads it fresh; on the
// website a plain navigation). Used when the AI Match Engine is opened from a
// page that isn't the Portal; the Portal restores the match view from rm_matchCtx.
// The engine's Back button returns to where it was opened from: the saved
// returnTab (the app shell tab this page lives in, e.g. 'me') or returnUrl (this
// page, on the website). Stored on rm_matchCtx, which the Portal already keeps.
function _rmOpenPortalForMatch() {
    let ctx = {};
    try { ctx = JSON.parse(sessionStorage.getItem('rm_matchCtx') || '{}') || {}; } catch (e) {}
    let shell = null, tab = null;
    try {
        if (window.parent && window.parent !== window && typeof window.parent.rmOpen === 'function') {
            shell = window.parent;
            tab = window.frameElement ? window.frameElement.getAttribute('title') : null;
        }
    } catch (e) {}
    const here = location.pathname.split('/').pop() + location.search;
    if (shell && tab && tab !== 'portal') ctx.returnTab = tab;
    else ctx.returnUrl = here;
    sessionStorage.setItem('rm_matchCtx', JSON.stringify(ctx));
    if (shell) { shell.rmOpen('portal', 'livemarket.html'); return; }
    location.href = 'livemarket.html';
}

function showAllMatches(listingId, scrollToId, noFlash) {
    const myListing = myListings.find(l => String(l.id) === String(listingId));
    // Stale/unresolvable context (listing gone or not one of mine): drop it so it
    // can't keep hijacking future loads, and just stay on the current view.
    if (!myListing) { sessionStorage.removeItem('rm_matchCtx'); return; }
    // A completed listing can no longer be matched — never open its match view.
    if (isCompletedListing(myListing)) { sessionStorage.removeItem('rm_matchCtx'); return; }
    playMatchSound();   // AI Matches counter opened on the user's own post
    // Remember the match context so returning to this page (e.g. after opening a
    // listing's detail and pressing Back) restores the match view, not the ledger.
    // Keep where the engine was opened from (returnTab/returnUrl, set by
    // _rmOpenPortalForMatch) when re-opening the same listing's engine.
    let _prevCtx = null;
    try { _prevCtx = JSON.parse(sessionStorage.getItem('rm_matchCtx') || 'null'); } catch (e) {}
    const _keep = (_prevCtx && String(_prevCtx.listingId) === String(listingId)) ? _prevCtx : {};
    sessionStorage.setItem('rm_matchCtx', JSON.stringify({
        listingId: String(listingId),
        scrollToId: scrollToId != null ? String(scrollToId) : null,
        ...(_keep.returnTab ? { returnTab: _keep.returnTab } : {}),
        ...(_keep.returnUrl ? { returnUrl: _keep.returnUrl } : {})
    }));
    const partnerCat = PARTNER_MAP[myListing.category];
    if (!partnerCat) { sessionStorage.removeItem('rm_matchCtx'); return; }
    // Not on the Portal (Profile → Listings loads this same card): this page has
    // no AI Match Engine view to show. Open the Portal instead — its load reads the
    // rm_matchCtx saved above and opens THIS listing's engine (same restore as Back).
    if (!document.getElementById('matchView')) { _rmOpenPortalForMatch(); return; }
    const parsedMine = parseListing(myListing);
    const dismissed = getDismissedMatches();
    const matches = allListings.filter(other => {
        if (other.user_id === myListing.user_id) return false;
        if (isCompletedListing(other)) return false;   // completed → not matchable
        if (dismissed.has(String(other.id))) return false;
        const { score } = computeMatchScore(parsedMine, parseListing(other));
        return score > 0;
    }).sort((a, b) => {
        // The AI Match Engine view ranks by MATCH SCORE (best match on top) — this is
        // intentional and distinct from the aggregate "AI Matches" tab, which is
        // sorted newest-first (see applyFilters).
        const sa = computeMatchScore(parsedMine, parseListing(a)).score;
        const sb = computeMatchScore(parsedMine, parseListing(b)).score;
        return sb - sa;
    });
    // Nexus personalization re-rank (spec §6) — same rules as the aggregate tab:
    // reorder the already-eligible matches by behavioural relevance. Hard gates
    // untouched (§7); graceful fallback on any error (§21).
    try {
        if (window.NexusRank && NexusRank.isEnabled()) {
            const _ranked = NexusRank.reorder(matches.slice(), l => computeMatchScore(parsedMine, parseListing(l)).score);
            if (Array.isArray(_ranked) && _ranked.length === matches.length) { matches.length = 0; for (const _x of _ranked) matches.push(_x); }
        }
    } catch (e) { /* fallback: keep score-desc order */ }
    // Viewing a listing's AI Match Engine list = checking those matches → clear
    // their badges (this listing's matches, threshold-consistent with the badge).
    try {
        const seenIds = matches
            .filter(o => computeMatchScore(parsedMine, parseListing(o)).score >= 10)
            .map(o => String(o.id));
        if (seenIds.length) window.RMMatchAlert?.markSeen(seenIds);
    } catch (e) {}
    // Remember the EXACT ledger card to return to on Back: the post the engine was
    // opened from — the matched other-post (scrollToId), or the user's own listing
    // when opened from the "AI Matches Found" button. Snapshot scroll too, as a
    // fallback. Both consumed by exitMatchView() (#2).
    window._matchReturnCardId = 'lc-' + (scrollToId != null ? scrollToId : listingId);
    try { savePortalScroll(); } catch (e) {}
    showMatchView(myListing, matches);
    if (scrollToId != null) {
        // Scroll to + GREEN-FLASH the opened post INSIDE the engine. CRITICAL: the
        // SAME listing exists twice with id="lc-<id>" — once in the Portal ledger
        // (#listingsGrid, hidden while the engine is up) and once here in
        // #matchesContainer. document.getElementById() returns the FIRST (the
        // hidden ledger card), so the flash/scroll landed on the ledger and only
        // showed when the user went Back to the Portal. Scope the lookup to the
        // engine's container so it targets the match card the user is looking at.
        let _flashed = false;
        const _toMatch = () => {
            const box = document.getElementById('matchesContainer');
            const el = box && box.querySelector('[id="lc-' + scrollToId + '"]');
            if (!el) return false;
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            // Green flash ONLY on the initial route into the engine — never when
            // simply returning here via Back (noFlash), which just re-anchors.
            if (!noFlash && !_flashed) {
                el.classList.remove('match-flash');
                void el.offsetWidth;               // restart the animation if re-applied
                el.classList.add('match-flash');
                _flashed = true;
            }
            return true;
        };
        setTimeout(_toMatch, 60);
        setTimeout(_toMatch, 300);
        setTimeout(_toMatch, 700);
    }
}

// ── AI Match Engine — restored components ────────────────────────────────
// The Match Success bar and the AI Analysis breakdown were part of the
// original bespoke .match-card. The match view now renders the full Live
// Market post (buildListingCard); these helpers re-add the two components onto
// each match card using their ORIGINAL design/animation (.match-score-bar /
// .match-score-fill, .match-detail-row) and ORIGINAL computation. Nothing here
// changes the matching rules: computeMatchScore already enforces the mandatory
// Location + Unit Type gate, so only listings past BOTH gates ever reach this
// view. The score and analysis then reflect the remaining criteria (project,
// price, features, size, floor).
// The label for a score comes from the engine (RM_MATCH.matchGrade), so every
// screen uses one conservative scale: Excellent 90+, Strong 80+, Good 70+,
// Potential 60+, Possible 50+, Weak below.
function _matchGrade(pct) {
    return window.RM_MATCH.matchGrade(pct);
}
function _matchColor(pct) {
    return pct >= 90 ? '#16a34a' : pct >= 80 ? '#2563eb' : pct >= 70 ? '#0d9488' : pct >= 60 ? '#f59e0b' : '#94a3b8';
}

// Match Success bar — percentage + grade + the original animated progress bar.
function buildMatchSuccessBar(pct, grade, color) {
    const el = document.createElement('div');
    el.className = 'match-success';
    el.innerHTML = `
        <div class="match-success-head">
            <span class="match-success-cap"><i class="fas fa-gauge-high"></i> Match Success</span>
            <span class="match-success-score" style="color:${color};"><strong>${pct}%</strong> ${grade} Match</span>
        </div>
        <div class="match-score-bar">
            <div class="match-score-fill" style="--gc:${color};width:${pct}%;"></div>
        </div>`;
    return el;
}

// Engine Analysis — the engine's own explanation of the match (details.analysis,
// written in match-engine.js from the comparison): a short summary, then what
// matches, what still needs validating, and what conflicts.
function buildAiAnalysis(details, color) {
    const a = details && details.analysis;
    if (!a) return null;
    const check = '<i class="fas fa-check-circle" style="color:#16a34a;font-size:12px;"></i>';
    const warn  = '<i class="fas fa-exclamation-circle" style="color:#f59e0b;font-size:12px;"></i>';
    const cross = '<i class="fas fa-times-circle" style="color:#dc2626;font-size:12px;"></i>';
    // Every line originates in a post's text (a project name is kept as the
    // poster wrote it), so each is escaped before it reaches the page.
    const esc = v => escapeHtmlSafe(String(v == null ? '' : v)).replace(/'/g, '&#39;');
    const line = t => {
        const s = String(t), i = s.indexOf(': ');
        return i > 0 ? `${esc(s.slice(0, i))}: <strong>${esc(s.slice(i + 2))}</strong>` : esc(s);
    };
    const group = (title, items, icon) => (items && items.length)
        ? `<div class="match-analysis-group">${title}</div>` + items.map(t => `<div class="match-detail-row">${icon} <span>${line(t)}</span></div>`).join('')
        : '';
    const body = group('What matches', a.matches, check) + group('Needs validation', a.unresolved, warn) + group('Conflicts', a.conflicts, cross);
    if (!a.summary && !body) return null;
    const el = document.createElement('div');
    el.className = 'match-analysis';
    el.style.setProperty('--ac', color);
    el.innerHTML = `<div class="match-analysis-title">${brainWidget()} Engine Analysis</div><p class="match-analysis-summary">${esc(a.summary)}</p>${body}`;
    return el;
}

// The action row at the very bottom of every AI Match Engine card:
// [ SEND OFFER ] on the LEFT, [ VIEW LISTING ] on the RIGHT, one balanced row
// (the .lc-actionbar wrapper gives each button an equal 50% half). Send Offer
// opens the same offer flow used across the Portal (showOfferPopup); View Listing
// opens the matched listing's detail page. Send Offer is omitted for
// anonymous / own / sold listings — same rules as buildOfferRow — and View
// Listing then fills the row on its own.
function buildMatchActionRow(listing) {
    const viewBtn = `<button class="lc-view-btn" onclick="lmOpenListing('${listing.id}')">
            <i class="fas fa-arrow-up-right-from-square"></i> View Listing
        </button>`;
    const localUser = JSON.parse(localStorage.getItem('user') || 'null');
    const canOffer = listing.user_id && !listing.is_anonymous && listing.status !== 'sold'
        && !(localUser && listing.user_name === localUser.name);
    if (!canOffer) return viewBtn;
    const safeN   = (listing.user_name || '').replace(/'/g, "\\'");
    const img     = (listing.image_urls || [])[0] || '';
    const safeI   = img.replace(/'/g, "\\'");
    const safeCat = (listing.category || '').replace(/'/g, "\\'");
    const offerBtn = `<button class="lc-offer-btn" onclick="showOfferPopup('${listing.id}','${listing.user_id}','${safeN}','${safeI}','${safeCat}',this)">
            <i class="fas fa-handshake"></i> Send Offer
        </button>`;
    // Send Offer first (left), View Listing second (right).
    return `${offerBtn}${viewBtn}`;
}

function showMatchView(query, matches) {
    document.getElementById('ledgerView').style.display = 'none';
    const fb = document.querySelector('.filter-bar');
    if (fb) fb.style.display = 'none';
    const topWrap = document.querySelector('.top-fixed-wrap');
    if (topWrap) topWrap.style.display = 'none';
    document.documentElement.style.setProperty('--top-fixed-height', '0px');
    document.getElementById('matchView').style.display = 'block';
    // Mark the engine as open so pull-to-refresh hides the "Loading Portal" pill and
    // shows the Scanning body state instead (see the pull-refresh wiring + CSS).
    try { document.documentElement.classList.add('rm-inmatch'); } catch (e) {}
    applyAutoMinimize();

    // Reuse Live Market's exact per-card inputs — the AI-match label/score/reasons
    // and the objective "AI Matches Found" count — computed once and shared by the
    // "Your listing" card and every match card below. FMV is per FOR SALE listing.
    const matchMap = buildMatchMap();               // also refreshes matchCountMap
    const forSaleListings = allListings.filter(l => l.category === 'FOR SALE');
    const fmvFor = l => {
        try { return l.category === 'FOR SALE' ? calculateFMV(l, forSaleListings) : null; }
        catch (e) { return null; }
    };

    // Your listing — render with the SAME Live Market post component
    // (buildListingCard) so it matches the market feed and the match cards below.
    const yourWrap = document.getElementById('yourListingCard');
    yourWrap.innerHTML = '';
    // This IS the AI Match Engine, so the owner card's "AI Matches Found" button
    // (which just opens this same view) is redundant here — suppress it.
    yourWrap.appendChild(buildListingCard(query, null, fmvFor(query), matchCountMap.get(String(query.id)) || 0, { hideMatchBtn: true, hideMenu: true }));


    // Match count badge
    const badge = document.getElementById('matchCountBadge');
    badge.textContent = `${matches.length} match${matches.length !== 1 ? 'es' : ''}`;

    // Match cards — render each matched listing with the SAME component Live
    // Market uses (buildListingCard): Property Highlights, photo layout, Original
    // Property Information, Seller card, Offers Received, AI Matches Found, View
    // Listing, In Negotiation / Sold, etc. This keeps the two views pixel-identical
    // and means any future change to the Live Market post automatically appears
    // here too — the only difference is this view lists only matched listings.
    const container = document.getElementById('matchesContainer');
    container.innerHTML = '';

    if (!matches.length) {
        container.innerHTML = `
            <div class="no-matches">
                <i class="fas fa-satellite-dish"></i>
                <h3>No Matches Yet</h3>
                <p>The AI Engine will alert you when a partner listing enters the market.</p>
            </div>`;
        return;
    }

    const fmvMap = new Map();
    matches.forEach(l => { const r = fmvFor(l); if (r) fmvMap.set(l.id, r); });

    const parsedQuery = parseListing(query);

    matches.forEach(m => {
        const card = buildListingCard(m, matchMap.get(m.id) || null, fmvMap.get(m.id) || null, matchCountMap.get(String(m.id)) || 0);

        // Restore the Match Success bar (top) + AI Analysis (bottom) on each
        // match card, computed against the viewer's own listing. Placement
        // mirrors the original: score bar at the top of the card, AI Analysis
        // below the listing content.
        try {
            const { score, details } = computeMatchScore(parsedQuery, parseListing(m));
            const pct = Math.min(99, Math.round((score / 100) * 100));
            const color = _matchColor(pct);
            const content = card.querySelector('.lc-swipe-content') || card;

            // The compact Live-Market "AI Match" ribbon shows the same pct/grade
            // as the restored gauge — drop it here so the score isn't doubled.
            content.querySelector('.match-banner')?.remove();

            const anchor = content.querySelector('.lc-top');
            const bar = buildMatchSuccessBar(pct, _matchGrade(pct), color);
            if (anchor) content.insertBefore(bar, anchor); else content.prepend(bar);

            // Bottom of every match card, in order: (1) the card body / AI Match
            // Engine content, (2) Engine Analysis, (3) the Send Offer + View
            // Listing row. Append the analysis first so it sits directly under
            // the card body…
            const analysis = buildAiAnalysis(details, color);
            if (analysis) content.appendChild(analysis);

            // …then rebuild the footer as [ SEND OFFER ] [ VIEW LISTING ] and
            // re-append it so it lands BELOW the analysis as the card's last row.
            const foot = content.querySelector('.lc-actionbar');
            if (foot) {
                foot.className = 'lc-actionbar';   // drop any owner-variant modifier
                foot.innerHTML = buildMatchActionRow(m);
                content.appendChild(foot);
            }
        } catch (e) { console.warn('[showMatchView] match extras failed', e); }

        container.appendChild(card);
    });
    // Corner-to-corner completion sashes on the match cards + your-listing card.
    requestAnimationFrame(() => { fitCompletionSashes(container); fitCompletionSashes(document.getElementById('yourListingCard')); });
}

// ── Init ──────────────────────────────────────────
// Reopen the Portal tab the user last had selected (default: Live Market /
// MARKET). Called on load so a refresh or clicking "Portal" keeps the tab.
// selectSegTab() re-renders that tab and scrolls it to the top.
function restorePortalTab() {
    let saved = null;
    try { saved = localStorage.getItem('rm_portal_tab'); } catch (e) {}
    if (!saved || saved === activeSegTab) return; // MARKET default already shown
    const btn = document.querySelector(`.seg-tab[data-seg="${saved}"]`);
    if (btn && getComputedStyle(btn).display !== 'none') selectSegTab(btn);
}

function scrollPortalTop() {
    const mc = document.querySelector('.main-content');
    if (mc) mc.scrollTop = 0;
    window.scrollTo(0, 0);
}

// Clicking the global AI-match banner (match-alert.js) drops the matched listing
// id in localStorage('rm_match_highlight') and lands the user on the Matches tab.
// Here we scroll that exact post into view and flash a green ring around it so the
// user can instantly tell which listing is the match. Called from init() after the
// list has rendered (cross-page) and from openMatches() right after the tab switch
// (same-page). Retries because the Matches grid may still be rendering (loadLedger).
function consumeMatchHighlight() {
    let id = null;
    try { id = localStorage.getItem('rm_match_highlight'); } catch (e) {}
    if (!id) return;

    let attempts = 0;
    const run = () => {
        const el = document.getElementById('lc-' + id);
        if (!el) {
            if (++attempts <= 25) return setTimeout(run, 160); // ~4s: covers loadLedger
            try { localStorage.removeItem('rm_match_highlight'); } catch (e) {} // give up
            return;
        }
        try { localStorage.removeItem('rm_match_highlight'); } catch (e) {}
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.remove('match-flash');
        void el.offsetWidth;               // restart the flash animation if re-applied
        el.classList.add('match-flash');
        setTimeout(() => el.classList.remove('match-flash'), 4200);
    };
    // Start after the tab's own scroll-to-top settles (rAF + 150ms) so our
    // scroll-to-card wins rather than being yanked back to the top.
    setTimeout(run, 260);
}
window.consumeMatchHighlight = consumeMatchHighlight;

// ── Scroll restoration: "View Listing → Back" returns to the same post ─────
// When the user leaves the Portal for a Listing Detail page, we remember the
// active section (tab), the scroll offset, and — most robustly — which post sat
// at the top of the viewport and exactly where. On the next load (Back), once
// the list has finished rendering, we restore that instead of jumping to the
// top. Covers Live Market, My Listings, and Matches (both the Matches tab list
// and the AI Match Engine deep view), on desktop (.main-content scrolls) and
// mobile (the window scrolls). When the browser uses its back/forward cache the
// page isn't re-parsed at all and the scroll is preserved natively — this path
// only kicks in on a real reload, where init() would otherwise force the top.
const RM_SCROLL_KEY = 'rm_portalScroll';

// The reference line just below the fixed header — the visual "top" of the list.
// Hidden in the deep match view, in which case the viewport top (0) is used.
function _portalRefTop() {
    const tf = document.querySelector('.top-fixed-wrap');
    if (tf && getComputedStyle(tf).display !== 'none') {
        const r = tf.getBoundingClientRect();
        if (r.height) return r.bottom;
    }
    return 0;
}

// The visible post-card nearest that reference line — our restore anchor.
function _topVisibleCard() {
    const refTop = _portalRefTop();
    let best = null, bestDelta = Infinity;
    document.querySelectorAll('.listing-card').forEach(c => {
        if (!c.id || !c.offsetParent) return;              // skip hidden cards
        const r = c.getBoundingClientRect();
        if (r.height <= 0 || r.bottom <= refTop) return;   // fully above the line
        const delta = Math.abs(r.top - refTop);
        if (delta < bestDelta) { bestDelta = delta; best = c; }
    });
    return best;
}

// Is the Portal the page on screen? In the app shell a backgrounded tab's frame
// is hidden (not .rm-active); standalone it always is.
function _portalOnScreen() {
    try { const fe = window.frameElement; return !fe || fe.classList.contains('rm-active'); } catch (e) { return true; }
}

function savePortalScroll() {
    // A hidden Portal has no position to save. The shell frees a backgrounded
    // tab (pagehide) and restores its scroll itself on return; a snapshot taken
    // here read top 0 with no anchor card, and restorePortalScroll then dragged
    // the returning page back to the top against the shell's restore (bounce).
    if (!_portalOnScreen()) return;
    try {
        const mc = document.querySelector('.main-content');
        const anchor = _topVisibleCard();
        sessionStorage.setItem(RM_SCROLL_KEY, JSON.stringify({
            tab: activeSegTab,
            scrollTop: mc ? mc.scrollTop : 0,
            winTop: window.scrollY || window.pageYOffset || 0,
            cardId: anchor ? anchor.id : null,
            // Where the anchor's top sat in the viewport when we left, so it can be
            // put back at the same spot even if card heights above it changed.
            cardTop: anchor ? anchor.getBoundingClientRect().top : null,
            ts: Date.now()
        }));
    } catch (e) {}
}

// True when a Portal scroll was saved very recently — i.e. the user just left the
// Portal (to a profile/listings/chat) and is coming back. Returning from Chat
// reloads the Portal as a fresh 'navigate' (the tab was suspended), NOT a
// 'back_forward', so we use this to still restore the exact post. One-shot: the
// key is consumed by restorePortalScroll.
function _rmRecentPortalSave() {
    try {
        var s = JSON.parse(sessionStorage.getItem(RM_SCROLL_KEY) || 'null');
        return !!(s && s.ts && (Date.now() - s.ts) < 300000);
    } catch (e) { return false; }
}

// Did we arrive on the Portal straight from the Feed? On DESKTOP (standalone
// pages) switching Feed → Portal is a fresh 'navigate', and a recently-saved
// Portal scroll would otherwise be restored by _rmRecentPortalSave() — its 4s
// re-assert loop then fights the user's scroll (the "Portal bounces up and down"
// after clicking Saved Posts → Portal). A Feed→Portal switch should always land
// at the TOP, never restore. The genuine restore cases (Back from a listing, or
// returning from Chat/a profile opened FROM the Portal) have a different referrer,
// so they're unaffected. In the mobile shell the referrer is app.html (not
// home.html), so this is desktop-only in effect.
function _cameFromFeed() {
    try { return (document.referrer || '').indexOf('home-dashboard.html') !== -1; } catch (e) { return false; }
}

// Whichever element actually scrolls: .main-content on desktop (it has its own
// overflow), or the window on mobile (there .main-content lays out at full
// height and the page itself scrolls). Returns the .main-content element, or
// null meaning "scroll the window". We scroll ONLY that one — nudging both would
// double-count on any layout where both happen to be scrollable.
function _activeScroller() {
    const mc = document.querySelector('.main-content');
    if (mc && mc.scrollHeight - mc.clientHeight > 1) return mc;
    return null;
}
function _nudgeScroll(delta) {
    if (!delta) return;
    const sc = _activeScroller();
    if (sc) sc.scrollTop += delta;
    else window.scrollBy(0, delta);
}

// Cancel a scroll-restore interval the MOMENT the user scrolls, so re-anchoring
// never fights an active scroll — that fight is the "Portal bounces up/down when I
// scroll after returning from a listing" bug (desktop especially). We listen to
// wheel / touchmove / navigation keys (genuine user intent), NOT the 'scroll'
// event, which our own re-anchor _nudgeScroll would trigger. Returns a cleanup fn
// the caller also invokes when the interval ends on its own.
function _lmStopRestoreOnUserScroll(clearFn) {
    const NAV_KEYS = ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Spacebar'];
    function remove() {
        window.removeEventListener('wheel', onScroll, true);
        window.removeEventListener('touchmove', onScroll, true);
        window.removeEventListener('keydown', onKey, true);
    }
    function onScroll() { try { clearFn(); } catch (e) {} remove(); }
    function onKey(e) { if (NAV_KEYS.indexOf(e.key) !== -1) onScroll(); }
    window.addEventListener('wheel', onScroll, { passive: true, capture: true });
    window.addEventListener('touchmove', onScroll, { passive: true, capture: true });
    window.addEventListener('keydown', onKey, true);
    return remove;
}

// Restore the saved position for the CURRENT section. One-shot: consumed on the
// first load after Back so a later fresh visit isn't affected. Returns true if a
// restore was applied. Re-applies across a few frames so late-loading images /
// reflow can't drift the final resting position.
function restorePortalScroll() {
    let s = null;
    try { s = JSON.parse(sessionStorage.getItem(RM_SCROLL_KEY) || 'null'); } catch (e) {}
    if (!s) return false;
    sessionStorage.removeItem(RM_SCROLL_KEY);
    if (s.tab && s.tab !== activeSegTab) return false;

    // Continuously re-assert for a short window: livemarket runs SEVERAL
    // applyFilters() re-renders while it settles (data arrives, realtime echoes,
    // rmbr:ready), any of which rebuilds the grid and snaps scroll to the top —
    // so a one-shot restore lands at the top/a wrong post. We keep rendering pages
    // until the saved post exists and re-anchor whenever we've DRIFTED off it
    // (only when drifted, so a user already parked on their post is never fought).
    const start = Date.now();
    let stopUserScroll = () => {};
    const timer = setInterval(() => {
        // The saved post may be beyond the first render batch (or a re-render reset
        // the rendered count) — render pages until the anchor card is present.
        if (s.cardId && !document.getElementById(s.cardId)
            && typeof _lcRenderNextBatch === 'function' && _lcRenderPool && _lcRenderedCount < _lcRenderPool.length) {
            _lcRenderNextBatch();
        }
        if (s.cardId && s.cardTop != null) {
            const el = document.getElementById(s.cardId);
            if (el) {
                const d = el.getBoundingClientRect().top - s.cardTop;
                if (Math.abs(d) > 3) _nudgeScroll(d);
            }
        } else {
            const sc = _activeScroller();
            const cur = sc ? sc.scrollTop : (window.scrollY || window.pageYOffset || 0);
            const target = sc ? (s.scrollTop || 0) : (s.winTop || 0);
            if (Math.abs(cur - target) > 3) { if (sc) sc.scrollTop = target; else window.scrollTo(0, target); }
        }
        if (Date.now() - start > 4000) { clearInterval(timer); stopUserScroll(); }
    }, 50);
    // Stop re-anchoring the instant the user takes over the scroll (no more bounce).
    stopUserScroll = _lmStopRestoreOnUserScroll(() => clearInterval(timer));
    return true;
}

// Save on the way out — pagehide fires on navigation to Listing Detail (and is
// bfcache-safe, unlike beforeunload which we deliberately avoid so bfcache keeps
// working and preserves scroll on its own).
window.addEventListener('pagehide', savePortalScroll);

// How this page was reached. 'back_forward' means the browser Back/Forward
// button (or history.back() — how Listing Detail's Back works), which is our
// signal to RESTORE the previous scroll. Anything else — clicking the Portal nav
// link ('navigate') or a reload — means go to the TOP of the active tab.
function _navType() {
    try {
        const e = performance.getEntriesByType('navigation');
        if (e && e[0] && e[0].type) return e[0].type;
    } catch (e) {}
    try {
        const t = performance.navigation && performance.navigation.type;
        if (t === 2) return 'back_forward';
        if (t === 1) return 'reload';
    } catch (e) {}
    return 'navigate';
}

// Tapping the Portal nav while ALREADY on the Portal: smooth-scroll the active
// tab to the very top (no reload, tab preserved) and drop any saved scroll so it
// can't pull us back down. Cross-page Portal taps land here via init() instead.
function portalHome() {
    try { sessionStorage.removeItem(RM_SCROLL_KEY); } catch (e) {}
    const sc = _activeScroller();
    if (sc) sc.scrollTo({ top: 0, behavior: 'smooth' });
    else window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function init() {
    // We manage scroll position ourselves (savePortalScroll / restorePortalScroll)
    // so turn off the browser's own guess — otherwise it fights our restore.
    if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

    // Reopen the last-selected tab BEFORE the async ledger load, so the correct
    // tab is active from the very first paint — no flash of Live Market (the
    // HTML's default active tab) while the listings are still loading.
    try { restorePortalTab(); }
    catch (e) { console.warn('[Portal] tab restore failed:', e); }

    // Load the ledger. Wrapped so a load/render error can't bubble out and leave
    // the tab half-applied; the tab was already restored above regardless.
    // Only on a page that HAS the Portal list: Profile (dashboard.html) loads this
    // script for its listing cards but has no #listingsGrid, so the loader stopped
    // on its first line there and logged "loadLedger failed" on every Profile load
    // (2026-12-09). Skipping it keeps Profile exactly as it was, without the error.
    if (document.getElementById('listingsGrid')) {
        try { await loadLedger(); }
        catch (e) { console.warn('[Portal] loadLedger failed:', e); }
    }

    // Live "Offers Received": push new offers to the count/badge (and any open
    // Offers sheet) in real time, no refresh. Counts were just preloaded by
    // loadLedger → preloadOfferCounts, so the registry is in sync before we
    // start listening for inserts.
    try { subscribePortalOffers(); }
    catch (e) { console.warn('[Portal] offers realtime failed:', e); }

    // Live "completed" removal: when any listing is marked Sold/Bought/Rented/
    // Leased, drop it from AI Matches + counts here with no page refresh.
    try { subscribePortalListings(); }
    catch (e) { console.warn('[Portal] listings realtime failed:', e); }

    // Account-level pinned posts: pull the shared pin set from the backend
    // (overriding any stale per-device localStorage) and subscribe so a pin/unpin
    // on another device (desktop ↔ mobile) reflects here live, with no refresh.
    try { loadPinnedIds(); }
    catch (e) { console.warn('[Portal] pin sync failed:', e); }

    // Then, if the user was inside a listing's match view before navigating away
    // (e.g. opened a listing's detail and pressed Back), re-open it on top.
    // loadLedger() has populated myListings/allListings so it can rebuild.
    let ctx = null;
    try { ctx = JSON.parse(sessionStorage.getItem('rm_matchCtx') || 'null'); } catch (e) {}
    if (ctx && ctx.listingId != null) {
        // Re-opening via Back: re-anchor to the exact post, but pass noFlash=true so
        // the green highlight does NOT fire again (it's only for the initial route).
        try { showAllMatches(ctx.listingId, ctx.scrollToId, true); } catch (e) {}
    }
    // Drop the pre-paint Match-Engine boot class now that the real view is in place:
    // showMatchView() has set its own inline styles (success), or — if the context
    // was stale and showAllMatches() bailed — removing the class simply falls back to
    // the ledger. Either way the !important boot rules must not linger and fight a
    // later exitMatchView()/tab switch.
    try { document.documentElement.classList.remove('rm-matchboot'); } catch (e) {}

    // Two intentionally-distinct behaviours now that the list has rendered:
    //  • Back from a Listing Detail (Back button → history.back() → 'back_forward')
    //    RESTORES the exact post + scroll position the user left, on the same tab.
    //  • Clicking the Portal nav link ('navigate') — or a reload — goes to the TOP
    //    of the active tab (tab is already preserved by restorePortalTab above; we
    //    never switch back to Live Market). Any stale saved scroll is discarded so
    //    it can't drag the user down.
    const goTop = () => {
        scrollPortalTop();
        requestAnimationFrame(scrollPortalTop);
        setTimeout(scrollPortalTop, 150);
    };
    // Restore on real Back/Forward, OR when we just came back from a
    // profile/listings/chat visit (Chat returns as a fresh 'navigate' because the
    // suspended Portal tab is reloaded — _rmRecentPortalSave catches that).
    if (!_lmIsPortalPage) {
        // The Profile page loads this file for the shared listing card. Its scroll
        // belongs to the profile: never force it to the top here — loadLedger()
        // finishes seconds after the profile shows, and goTop() then yanked a
        // visitor who had already switched to Listings and started scrolling
        // (the profile "shake").
    } else if (ctx && ctx.listingId != null) {
        // We just re-opened a listing's Match view (Back from a match's / own
        // listing detail). showAllMatches() already scrolls to the exact post; the
        // feed grid is hidden, so running the feed restore here would anchor to a
        // hidden ledger card and fight that scroll. Skip both restore and goTop.
        // (RM_SCROLL_KEY is left intact for exitMatchView's return-to-ledger.)
    } else if (_lmShellResumeY != null) {
        // Returning to a Portal the app shell had freed: put the user back where
        // they were, once, now that the cards exist (render further pages first
        // if that spot is beyond the first one). Any older saved position is
        // superseded by this one.
        try { sessionStorage.removeItem(RM_SCROLL_KEY); } catch (e) {}
        while (_lmMaxScrollable() < _lmShellResumeY - 4 && typeof _lcRenderNextBatch === 'function'
               && _lcRenderPool && _lcRenderedCount < _lcRenderPool.length) _lcRenderNextBatch();
        _lmScrollTo(Math.min(_lmShellResumeY, _lmMaxScrollable()));
    } else if (_navType() === 'back_forward' || (_rmRecentPortalSave() && !_cameFromFeed())) {
        if (!restorePortalScroll()) goTop();
    } else {
        try { sessionStorage.removeItem(RM_SCROLL_KEY); } catch (e) {}
        goTop();
    }

    // Arrived here by clicking the AI-match banner? Scroll to + green-flash the
    // exact matched post. No-op when there's no pending highlight.
    try { consumeMatchHighlight(); } catch (e) {}

    // Arrived by tapping an "New AI Match" PUSH notification (native-auth.js set
    // rm_push_match before loading Portal): route to the AI Match Engine (aggregate
    // "Matches" tab across ALL my listings) and green-flash EVERY new/unseen match —
    // one if there's one, all of them if several landed together. The flash is
    // applied via buildListingCard (_pushFlashIds) so it survives the tab's
    // re-render; match-alert.js suppresses its banner while rm_push_match is set.
    try {
        var _pm = localStorage.getItem('rm_push_match');
        if (_pm && _pm !== 'null' && _pm !== 'undefined') {
            // Clear the markers FIRST so they can never get stuck (a stuck marker
            // would keep match-alert suppressing its banner). We use the captured
            // _pm below.
            try { localStorage.removeItem('rm_push_match'); localStorage.removeItem('rm_push_match_at'); } catch (e) {}
            // Capture ALL currently new/unseen matches NOW, before selectSegTab
            // (AI_ENGINE) marks them seen. Include the tapped listing explicitly.
            var _newIds = [];
            try { if (window.RMMatchAlert && RMMatchAlert.getUnseen) _newIds = RMMatchAlert.getUnseen().map(String); } catch (e) {}
            if (_newIds.indexOf(String(_pm)) === -1) _newIds.push(String(_pm));
            _pushFlashIds = new Set(_newIds);
            // Mark all these matches handled so their badges clear and the in-app
            // banner won't re-fire for them (requirement: no double-notify).
            try { if (window.RMMatchAlert && RMMatchAlert.markSeen) RMMatchAlert.markSeen(_newIds); } catch (e) {}

            // Route to the AI MATCH ENGINE view (#matchView: your listing + its
            // matches), NOT the aggregate "AI Matches" grid. openMatchForListing
            // resolves my listing that matches the tapped one and opens the engine
            // scrolled to it; buildListingCard green-flashes every new match in view
            // via _pushFlashIds. Retry until the listing is loaded into allListings.
            (function _openEngine(n) {
                var ready = false;
                try { ready = (typeof allListings !== 'undefined') && !!allListings.find(function (l) { return String(l.id) === String(_pm); }); } catch (e) {}
                if (ready) { try { openMatchForListing(_pm); } catch (e) {} }
                else if (n < 25) { setTimeout(function () { _openEngine(n + 1); }, 200); }
            })(0);

            // The green highlight is temporary: stop re-applying it after a while
            // and strip it from what's on screen.
            setTimeout(function () {
                _pushFlashIds = null;
                try { document.querySelectorAll('.listing-card.match-flash').forEach(function (c) { c.classList.remove('match-flash'); }); } catch (e) {}
            }, 8000);
        }
    } catch (e) {}
}

init();

// ── Post Listing Modal ────────────────────────────
let lmSelectedCat = null;

// ── Phase 2a: structured composer (feature-gated) ──────────────
let lmSelectedUnitType = null;
const lmIsSupply      = cat => cat === 'FOR SALE' || cat === 'FOR RENT' || cat === 'FOR LEASE';
const lmDefaultPeriod = cat => (cat === 'FOR RENT' || cat === 'FOR LEASE' || cat === 'WILLING TO RENT' || cat === 'WILLING TO LEASE') ? 'monthly' : 'total';
// Auto-derive bedrooms from the chosen unit type (Studio→0, "NBR"→N) so the user
// enters one less field. Non-bedroom unit types (Lot, Office, …) → null.
const lmBedsFromUnit = u => { if (!u) return null; const t = String(u).trim().toUpperCase(); if (t === 'STUDIO') return 0; const m = t.match(/^(\d+)\s*BR$/); return m ? parseInt(m[1], 10) : null; };
const lmStructuredOn  = () => (typeof window.isFeatureEnabled === 'function') ? window.isFeatureEnabled('structuredComposer') : true;
const _lmNum = id => { const v = parseFloat((document.getElementById(id)?.value||'').replace(/,/g,'')); return isNaN(v)?null:v; };
const _lmInt = id => { const v = parseInt((document.getElementById(id)?.value||'').replace(/,/g,''),10); return isNaN(v)?null:v; };
const _lmTxt = id => { const v = (document.getElementById(id)?.value||'').trim(); return v||null; };
const _lmPrune = o => { const r={}; Object.keys(o).forEach(k=>{ if(o[k]!=null && o[k]!=='') r[k]=o[k]; }); return r; };
function lmCanonProject(v){ const t=(v||'').trim(); if(!t) return null; const r=(window.RM_DEVELOPERS&&RM_DEVELOPERS.getProject)?RM_DEVELOPERS.getProject(t):null; return r?r.name:t; }
function lmCanonCity(v){ const t=(v||'').trim(); if(!t) return null; const cs=(window.RM_LOC&&RM_LOC.extractCities)?RM_LOC.extractCities(t):[]; return cs&&cs.length?cs[0]:t; }
function lmSetPeriod(p){ const s=document.getElementById('lmPricePeriod'); if(!s) return; s.dataset.period=p; s.querySelectorAll('.lm-seg-opt').forEach(o=>o.classList.toggle('active',o.dataset.period===p)); }
function lmSyncCategoryUI(){ const sup=lmIsSupply(lmSelectedCat); document.querySelectorAll('#lmDetails .lm-req').forEach(el=>el.style.display=sup?'':'none'); const s=document.getElementById('lmPricePeriod'); if(s&&!s.dataset.userSet) lmSetPeriod(lmDefaultPeriod(lmSelectedCat)); }
function lmCollectStructured(){
  if(!lmStructuredOn()) return {};
  const proj = lmCanonProject(document.getElementById('lmProject')?.value);
  return _lmPrune({
    price:_lmNum('lmPrice'),
    price_period:(document.getElementById('lmPricePeriod')?.dataset.period)||lmDefaultPeriod(lmSelectedCat),
    unit_type:lmSelectedUnitType,
    location_city:(document.getElementById('lmLocationCity')?.dataset.canon)||lmCanonCity(document.getElementById('lmLocationCity')?.value),
    location_area:_lmTxt('lmLocationArea'),
    project:proj,
    developer:_lmTxt('lmDeveloper')||((window.RM_DEVELOPERS&&proj)?RM_DEVELOPERS.getDeveloper(proj):null),
    bedrooms:(_lmInt('lmBedrooms')!=null?_lmInt('lmBedrooms'):lmBedsFromUnit(lmSelectedUnitType)), bathrooms:_lmInt('lmBathrooms'),
    floor_area_sqm:_lmNum('lmFloorArea'), parking:_lmInt('lmParking'),
    furnishing:_lmTxt('lmFurnishing'), turnover_status:_lmTxt('lmTurnover'), floor_level:_lmInt('lmFloorLevel'),
  });
}
function lmValidateStructured(s){
  if(!lmStructuredOn()) return null;
  // Structured fields are ALL OPTIONAL — Nexus/FMV must never block a normal
  // realmate listing. We only reject values that are actually invalid (negative
  // or NaN); empty is always allowed. Nexus simply uses whatever data exists.
  const checks=[['price','Price'],['bedrooms','Beds'],['bathrooms','Baths'],['floor_area_sqm','Sqm'],['parking','Parking'],['floor_level','Floor']];
  for(const kv of checks){ const k=kv[0], l=kv[1]; if(s[k]!=null && (isNaN(s[k])||s[k]<0)) return l+' must be a valid number.'; }
  return null;
}
function lmDupFieldsFromStructured(s, content, category){
  const p = parseListing({ content:content||'', id:null, category, price:s.price, unit_type:s.unit_type,
                           location_city:s.location_city, location_area:s.location_area, project:s.project });
  return {
    category:String(category||'').trim().toUpperCase(),
    loc:(p.locations||[]).map(x=>String(x).toLowerCase().trim()).filter(Boolean).sort().join('|'),
    price:(s.price!=null)?s.price:lmDupPrice(content),
    project:p.project?p.project.toLowerCase().trim():'',
    unitType:(p.unitTypes||[]).map(x=>String(x).toLowerCase().trim()).filter(Boolean).sort().join('|'),
    unitNumber:extractUnitNumber(content)
  };
}

// When set, the modal is editing an existing listing (its id) instead of creating
// a new one — submitLMPost() runs an UPDATE and resetPostModal() clears it.
let lmEditId      = null;
let lmImageFiles  = [];
// When editing, the URLs of the photos the listing ALREADY has that the user has
// chosen to KEEP. Shown as removable thumbnails alongside any newly added files;
// the two together form the final photo set. Empty when creating a new listing.
let lmExistingUrls = [];
// Index of the Cover Photo — the single image shown on the Portal post — into the
// COMBINED display list (existing kept photos first, then new files). Defaults to
// the first photo.
let lmCoverIndex  = 0;
// True while a submit is in flight — a hard re-entrancy guard so mashing
// Post/Save can never fire a second save (which, in edit mode, could otherwise
// slip a duplicate INSERT alongside the intended UPDATE).
let _lmSubmitting = false;
// True while the composed listing is a known duplicate — Post Now stays disabled
// (and the Already-Posted alert stays up) until the user changes the post.
let _lmDupBlocked = false;

// Show / clear the "Already Posted" duplicate-warning alert. It's a single,
// self-contained component in the modal body; while it's up, Post Now is disabled
// so a duplicate can't be submitted. Editing the description or switching category
// clears it and re-enables the button.
function lmShowDupAlert() {
    _lmDupBlocked = true;
    const el = document.getElementById('lmDupAlert');
    if (el) el.hidden = false;
    const btn = document.getElementById('lmSubmitBtn');
    if (btn) btn.disabled = true;
}
function lmClearDupAlert() {
    _lmDupBlocked = false;
    const el = document.getElementById('lmDupAlert');
    if (el) el.hidden = true;
    const btn = document.getElementById('lmSubmitBtn');
    if (btn && !_lmSubmitting) btn.disabled = false;
}

// ── Visibility Controls state ──
// A post can be hidden from specific user accounts (any Realmate member, not
// just connections). Hiding never affects AI matching — see visibility.js.
let lmHiddenUsers     = new Map();       // id -> { id, name, img }
let lmUserDirectory   = null;            // cached [{id, full_name, avatar_url}]

function openPostModal() {
    document.getElementById('postModalOverlay').classList.add('open');
    rmLockPageScroll('postModal', '#postModalOverlay .lm-modal-body');   // the page behind stays still
    document.getElementById('lmPostText').focus();
    prefetchVisUsers();
}

// ── Edit an existing Portal post ──────────────────
// Reuses the Post modal in "edit mode": pre-fills the category, caption text, and
// Visibility Controls from the live listing, then submitLMPost() runs an UPDATE
// (see lmEditId). Photos are intentionally left as-is unless the owner adds new
// ones — editing here is primarily for the wording and category of a post.
async function editListing(listingId) {
    let listing = (allListings || []).find(l => String(l.id) === String(listingId));
    if (!listing) {
        // On the Profile/Dashboard the global Portal pool isn't populated — fetch
        // the authoritative row directly so Edit works there too.
        try { const _r = await _sb.from('listings').select('*').eq('id', listingId).maybeSingle(); listing = _r && _r.data; } catch (e) {}
    }
    if (!listing) { lmToast('Listing not found', 'fa-triangle-exclamation'); return; }
    if (typeof _lmEnsurePostModal === 'function') _lmEnsurePostModal();

    resetPostModal();          // clean slate (also clears any prior edit state)
    lmEditId = String(listingId);

    // Caption + category
    document.getElementById('lmPostText').value = listing.content || '';
    lmSelectedCat = listing.category || null;
    document.querySelectorAll('.lm-cat-btn').forEach(b =>
        b.classList.toggle('selected', b.dataset.cat === lmSelectedCat));
    if (lmStructuredOn()) {
      const c = listing.content || '', setV=(id,v)=>{const el=document.getElementById(id); if(el&&v!=null&&v!=='') el.value=v;};
      setV('lmPrice', listing.price ?? (window.RM_MATCH?RM_MATCH.extractPrice(c):null));
      const ut = listing.unit_type ?? (window.RM_MATCH?RM_MATCH.unitTypesForMatch(c)[0]:null);
      if(ut){ const chip=document.querySelector('#lmUnitTypes .lm-unit-chip[data-unit="'+ut+'"]'); if(chip){chip.classList.add('selected'); lmSelectedUnitType=ut;} }
      const city = listing.location_city ?? (window.RM_LOC?RM_LOC.extractCities(c)[0]:null);
      const ce=document.getElementById('lmLocationCity'); if(ce&&city){ce.value=city;ce.dataset.canon=city;}
      setV('lmLocationArea', listing.location_area);
      const proj = listing.project ?? (window.RM_MATCH?RM_MATCH.extractProject(c):null);
      setV('lmProject', proj);
      setV('lmDeveloper', listing.developer ?? ((proj&&window.RM_DEVELOPERS)?RM_DEVELOPERS.getDeveloper(proj):null));
      setV('lmBedrooms', listing.bedrooms); setV('lmBathrooms', listing.bathrooms);
      setV('lmFloorArea', listing.floor_area_sqm); setV('lmParking', listing.parking); setV('lmFloorLevel', listing.floor_level);
      if(listing.furnishing){const el=document.getElementById('lmFurnishing'); if(el) el.value=listing.furnishing;}
      if(listing.turnover_status){const el=document.getElementById('lmTurnover'); if(el) el.value=listing.turnover_status;}
      if(listing.price_period){ lmSetPeriod(listing.price_period); const _pp=document.getElementById('lmPricePeriod'); if(_pp) _pp.dataset.userSet='1'; }
    }
    lmSyncCategoryUI();

    // Rehydrate Visibility Controls from the stored hidden_user_ids. Names/avatars
    // come from the user directory (fetched on demand); fall back to a bare chip
    // so a hidden user is never silently dropped when the directory lacks them.
    const hidden = Array.isArray(listing.hidden_user_ids) ? listing.hidden_user_ids : [];
    if (hidden.length) {
        await prefetchVisUsers();
        hidden.forEach(uid => {
            const u = (lmUserDirectory || []).find(x => String(x.id) === String(uid));
            lmHiddenUsers.set(String(uid), {
                id: String(uid),
                name: u ? u.full_name : 'Hidden user',
                img: u ? (u.avatar_url || '') : ''
            });
        });
        renderVisChips();
        updateVisSummary();
    }

    // Load the listing's existing photos into the editor as removable thumbnails
    // so the owner can drop individual photos, keep the rest, and add more. The
    // cover starts on the stored cover photo (or the first) within the set.
    lmExistingUrls = Array.isArray(listing.image_urls) ? listing.image_urls.filter(Boolean) : [];
    lmImageFiles = [];
    lmCoverIndex = 0;
    if (listing.cover_image_url) {
        const ci = lmExistingUrls.indexOf(listing.cover_image_url);
        if (ci >= 0) lmCoverIndex = ci;
    }
    renderLMPhotos();

    // Swap the modal's chrome into edit mode.
    const title = document.getElementById('lmModalTitle');
    if (title) title.textContent = 'Edit Listing';
    const btn = document.getElementById('lmSubmitBtn');
    if (btn) btn.innerHTML = '<i class="fas fa-circle-check"></i> Save Changes';
    const note = document.getElementById('lmEditPhotoNote');
    if (note) { note.hidden = false; note.innerHTML = '<i class="fas fa-circle-info"></i> Your photos are shown below — tap <strong>&times;</strong> to remove any, or add more. Tap a photo to set it as the cover.'; }

    openPostModal();
}

function toggleVisCard() {
    const card = document.getElementById('lmVisCard');
    const body = document.getElementById('lmVisBody');
    const head = document.getElementById('lmVisHead');
    const open = card.classList.toggle('open');
    body.hidden = !open;
    head.setAttribute('aria-expanded', String(open));
}

// Fetch the user directory once (id, name, avatar, job) for the search.
async function prefetchVisUsers() {
    if (lmUserDirectory) return;
    try {
        const me = (await _sb.auth.getUser()).data?.user?.id || null;
        let q = _sb.from('profiles').select('id,full_name,avatar_url').eq('is_hidden', false);   // no system/staff accounts
        if (me) q = q.neq('id', me);
        const { data } = await q.limit(1000);
        lmUserDirectory = (data || []).filter(u => u.full_name);
    } catch (e) { console.warn('[Visibility] user directory fetch failed', e); lmUserDirectory = []; }
}

async function onVisUserSearch(term) {
    const box = document.getElementById('lmVisResults');
    if (!box) return;
    await prefetchVisUsers();
    const q = (term || '').trim().toLowerCase();
    if (!q) { box.hidden = true; box.innerHTML = ''; return; }
    const matches = lmUserDirectory
        .filter(u => !lmHiddenUsers.has(String(u.id)) && u.full_name.toLowerCase().includes(q))
        .slice(0, 8);
    if (!matches.length) {
        box.innerHTML = `<div class="lm-vis-result-empty">No users found</div>`;
    } else {
        box.innerHTML = matches.map(u => {
            const img = u.avatar_url || `https://ui-avatars.com/api/?name=${encodeURIComponent(u.full_name)}&background=random&color=fff`;
            return `<div class="lm-vis-result" onclick="addVisUser('${u.id}')">
                <img loading="lazy" decoding="async" src="${img}" onerror="this.src='https://ui-avatars.com/api/?name=${encodeURIComponent(u.full_name)}&background=94a3b8&color=fff'">
                <span>
                    <span class="lm-vis-result-name">${escapeVis(u.full_name)}</span>
                </span>
            </div>`;
        }).join('');
    }
    box.hidden = false;
}

function addVisUser(id) {
    const u = (lmUserDirectory || []).find(x => String(x.id) === String(id));
    if (!u) return;
    lmHiddenUsers.set(String(id), {
        id: String(id), name: u.full_name, img: u.avatar_url || ''
    });
    const input = document.getElementById('lmVisUserSearch');
    if (input) input.value = '';
    const box = document.getElementById('lmVisResults');
    if (box) { box.hidden = true; box.innerHTML = ''; }
    renderVisChips();
    updateVisSummary();
}

function removeVisUser(id) {
    lmHiddenUsers.delete(String(id));
    renderVisChips();
    updateVisSummary();
}

function renderVisChips() {
    const wrap = document.getElementById('lmVisChips');
    if (!wrap) return;
    wrap.innerHTML = Array.from(lmHiddenUsers.values()).map(u =>
        `<span class="lm-vis-chip">${escapeVis(u.name)}<button type="button" onclick="removeVisUser('${u.id}')" aria-label="Remove"><i class="fas fa-times"></i></button></span>`
    ).join('');
}

function updateVisSummary() {
    const card = document.getElementById('lmVisCard');
    const sum  = document.getElementById('lmVisSummary');
    const nUser = lmHiddenUsers.size;
    const hasHides = nUser > 0;
    if (card) card.classList.toggle('has-hides', hasHides);
    if (!sum) return;
    if (!hasHides) { sum.textContent = 'Visible to everyone · AI matching stays on'; return; }
    sum.textContent = `Hidden from ${nUser} user${nUser !== 1 ? 's' : ''} · AI matching stays on`;
}

function escapeVis(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Close the user-search dropdown when clicking elsewhere.
document.addEventListener('click', e => {
    const wrap = document.querySelector('.lm-vis-search-wrap');
    if (wrap && !wrap.contains(e.target)) {
        const box = document.getElementById('lmVisResults');
        if (box) box.hidden = true;
    }
});

// True only when a mouse press STARTED on the backdrop itself. Used so a genuine
// backdrop click closes the composer, but a text-selection drag that begins inside
// the textarea and happens to release on the backdrop does NOT — that was closing/
// resetting the post mid-typing on desktop.
var _lmBackdropDown = false;
(function _wireComposerBackdrop() {
    function wire() {
        var ov = document.getElementById('postModalOverlay');
        if (!ov || ov._rmBackdropWired) return;
        ov._rmBackdropWired = true;
        ov.addEventListener('mousedown', function (e) { _lmBackdropDown = (e.target === ov); });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
    else wire();
})();

function closePostModal(e) {
    // A backdrop CLICK closes the composer — but only if the press STARTED on the
    // backdrop too, so a text-selection drag inside the textarea that releases on the
    // backdrop does NOT close/reset the post mid-typing (desktop). Non-click callers
    // (the ✕ button, submit-success) pass no click event and always close.
    if (e && e.type === 'click' &&
        (e.target !== document.getElementById('postModalOverlay') || !_lmBackdropDown)) return;
    document.getElementById('postModalOverlay').classList.remove('open');
    rmUnlockPageScroll('postModal');
    resetPostModal();
}

function resetPostModal() {
    lmSelectedCat = null;
    lmEditId      = null;
    lmImageFiles  = [];
    lmExistingUrls = [];
    lmCoverIndex  = 0;
    // Restore the modal chrome to "create" mode (editListing() swaps it back).
    const title = document.getElementById('lmModalTitle');
    if (title) title.textContent = 'Post a Listing';
    const submitBtn = document.getElementById('lmSubmitBtn');
    if (submitBtn) { submitBtn.innerHTML = '<i class="fas fa-paper-plane"></i> Post Now'; submitBtn.disabled = false; }
    const editNote = document.getElementById('lmEditPhotoNote');
    if (editNote) editNote.hidden = true;
    // Clear submit / duplicate state so the next open starts fresh.
    _lmSubmitting = false;
    _lmDupBlocked = false;
    const dupAlert = document.getElementById('lmDupAlert');
    if (dupAlert) dupAlert.hidden = true;
    document.querySelectorAll('.lm-cat-btn').forEach(b => b.classList.remove('selected'));
    document.getElementById('lmPostText').value = '';
    document.getElementById('lmImagePreview').innerHTML = '';
    document.getElementById('lmCoverHint')?.remove();
    document.querySelector('.lm-img-label .lm-img-count')?.remove();
    document.getElementById('lmPostStatus').textContent = '';
    document.getElementById('lmPostStatus').className = 'lm-post-status';
    const toggle = document.getElementById('lmAnonToggle');
    if (toggle) { toggle.checked = false; }
    const row = document.getElementById('lmAnonRow');
    if (row) { row.classList.remove('active'); }
    const sub = document.getElementById('lmAnonSub');
    if (sub) { sub.textContent = 'Using your real identity'; }
    // Reset Visibility Controls
    lmHiddenUsers = new Map();
    const visCard = document.getElementById('lmVisCard');
    const visBody = document.getElementById('lmVisBody');
    const visHead = document.getElementById('lmVisHead');
    if (visCard) visCard.classList.remove('open', 'has-hides');
    if (visBody) visBody.hidden = true;
    if (visHead) visHead.setAttribute('aria-expanded', 'false');
    const visSearch = document.getElementById('lmVisUserSearch');
    if (visSearch) visSearch.value = '';
    const visResults = document.getElementById('lmVisResults');
    if (visResults) { visResults.hidden = true; visResults.innerHTML = ''; }
    // Phase 2a structured fields
    lmSelectedUnitType = null;
    document.querySelectorAll('#lmUnitTypes .lm-unit-chip').forEach(c=>c.classList.remove('selected'));
    ['lmPrice','lmBedrooms','lmBathrooms','lmFloorArea','lmParking','lmLocationArea','lmProject','lmDeveloper','lmFloorLevel','lmFurnishing','lmTurnover'].forEach(id=>{const el=document.getElementById(id); if(el) el.value='';});
    const _ce=document.getElementById('lmLocationCity'); if(_ce){_ce.value='';_ce.dataset.canon='';}
    const _seg=document.getElementById('lmPricePeriod'); if(_seg){delete _seg.dataset.userSet; lmSetPeriod('total');}
    ['lmProjectMenu','lmLocCityMenu'].forEach(id=>{const m=document.getElementById(id); if(m){m.hidden=true;m.innerHTML='';}});
    lmSyncCategoryUI();
    renderVisChips();
    updateVisSummary();
}

document.getElementById('lmCatGrid')?.addEventListener('click', e => {
    const btn = e.target.closest('.lm-cat-btn');
    if (!btn) return;
    document.querySelectorAll('.lm-cat-btn').forEach(b => b.classList.remove('selected'));
    btn.classList.add('selected');
    lmSelectedCat = btn.dataset.cat;
    lmSyncCategoryUI();
    // Changing the category means it may no longer be a duplicate — clear the
    // Already-Posted alert and re-enable Post Now.
    if (_lmDupBlocked) lmClearDupAlert();
});

document.getElementById('lmUnitTypes')?.addEventListener('click', e=>{
  const chip=e.target.closest('.lm-unit-chip'); if(!chip) return;
  const on=chip.classList.contains('selected');
  document.querySelectorAll('#lmUnitTypes .lm-unit-chip').forEach(c=>c.classList.remove('selected'));
  if(on){ lmSelectedUnitType=null; } else { chip.classList.add('selected'); lmSelectedUnitType=chip.dataset.unit; }
});
document.getElementById('lmPricePeriod')?.addEventListener('click', e=>{
  const o=e.target.closest('.lm-seg-opt'); if(!o) return;
  document.getElementById('lmPricePeriod').dataset.userSet='1'; lmSetPeriod(o.dataset.period);
});
function lmInitProjectAutocomplete(){
  const input=document.getElementById('lmProject'), menu=document.getElementById('lmProjectMenu'); if(!input||!menu) return; let t=null;
  const render=q=>{ const nq=(q||'').trim().toLowerCase(); const all=(window.RM_DEVELOPERS&&RM_DEVELOPERS.all)||[];
    if(!nq){menu.hidden=true;return;} const sc=[];
    for(const p of all){ const n=(p.name||'').toLowerCase(), al=(p.aliases||[]).map(a=>a.toLowerCase()); let s=-1;
      if(n.startsWith(nq))s=0; else if(n.includes(nq))s=1; else if(al.some(a=>a.startsWith(nq)))s=2; else if(al.some(a=>a.includes(nq)))s=3;
      if(s>=0) sc.push([s,p]); }
    sc.sort((a,b)=>a[0]-b[0]); const top=sc.slice(0,8); if(!top.length){menu.hidden=true;return;}
    menu.innerHTML=top.map(pair=>{ const p=pair[1]; const sub=[p.developer,p.category,p.location].filter(Boolean).join(' · ');
      return '<div class="lm-suggest-item" data-name="'+(p.name||'').replace(/"/g,'&quot;')+'"><div class="lm-suggest-name">'+p.name+'</div><div class="lm-suggest-sub">'+sub+'</div></div>'; }).join('');
    menu.hidden=false;
    menu.querySelectorAll('.lm-suggest-item').forEach(el=>el.addEventListener('mousedown',ev=>{ev.preventDefault(); lmPickProject(el.dataset.name); menu.hidden=true;})); };
  input.addEventListener('input',()=>{clearTimeout(t);t=setTimeout(()=>render(input.value),120);});
  input.addEventListener('focus',()=>{ if(input.value.trim()) render(input.value); });
  input.addEventListener('blur',()=>setTimeout(()=>menu.hidden=true,150));
}
function lmPickProject(name){
  const pe=document.getElementById('lmProject'); pe.value=name;
  const rec=(window.RM_DEVELOPERS&&RM_DEVELOPERS.getProject)?RM_DEVELOPERS.getProject(name):null; if(!rec) return;
  const de=document.getElementById('lmDeveloper'); if(rec.developer && !de.value.trim()) de.value=rec.developer;
  const ce=document.getElementById('lmLocationCity');
  if(rec.location && ce && !ce.dataset.canon){ const c=(window.RM_LOC&&RM_LOC.extractCities)?RM_LOC.extractCities(rec.location)[0]:null; if(c){ce.value=c;ce.dataset.canon=c;} }
}
function lmInitLocationPicker(){
  const input=document.getElementById('lmLocationCity'), menu=document.getElementById('lmLocCityMenu'); if(!input||!menu) return;
  const groups=(window.RM_LOC&&RM_LOC.filterOptions)?RM_LOC.filterOptions():[]; const cities=[];
  groups.forEach(g=>g.options.forEach(o=>{ if(o.value.indexOf('city:')===0) cities.push(o.label); })); let t=null;
  const render=q=>{ const nq=(q||'').trim().toLowerCase(); const list=(nq?cities.filter(c=>c.toLowerCase().indexOf(nq)>=0):cities).slice(0,12);
    menu.innerHTML=list.map(c=>'<div class="lm-suggest-item" data-city="'+c.replace(/"/g,'&quot;')+'">'+c+'</div>').join(''); menu.hidden=!list.length;
    menu.querySelectorAll('.lm-suggest-item').forEach(el=>el.addEventListener('mousedown',ev=>{ev.preventDefault(); input.value=el.dataset.city; input.dataset.canon=el.dataset.city; menu.hidden=true;})); };
  input.addEventListener('input',()=>{input.dataset.canon='';clearTimeout(t);t=setTimeout(()=>render(input.value),100);});
  input.addEventListener('focus',()=>render(input.value));
  input.addEventListener('blur',()=>setTimeout(()=>menu.hidden=true,150));
}
lmInitProjectAutocomplete(); lmInitLocationPicker();

const LM_MAX_IMAGES = 10;

// File-input onchange handler. Captures the newly chosen files (added ON TOP of
// any existing kept photos when editing) and re-renders the combined preview.
function previewLMImages(input) {
    const chosen = Array.from(input.files);
    // Total is existing-kept + already-added new + freshly chosen; cap at the max.
    const room = Math.max(0, LM_MAX_IMAGES - lmExistingUrls.length - lmImageFiles.length);
    if (chosen.length > room) {
        lmToast(`Up to ${LM_MAX_IMAGES} photos — extra ones were skipped`, 'fa-circle-info');
    }
    lmImageFiles = lmImageFiles.concat(chosen.slice(0, room));
    // Reset the input so picking the SAME file again still fires a change event.
    input.value = '';
    renderLMPhotos();
}

// The combined photo model: existing kept photos (URLs) first, then new files.
// Returns tiles the render + cover + remove logic all index into as one list.
function _lmPhotoCount() { return lmExistingUrls.length + lmImageFiles.length; }

// Render the photo tiles (existing kept + new) in one grid. Existing photos show
// their stored URL immediately; new files fill in as their FileReader resolves.
function renderLMPhotos() {
    const total = _lmPhotoCount();
    if (lmCoverIndex >= total) lmCoverIndex = 0;

    const preview = document.getElementById('lmImagePreview');
    if (!preview) return;
    preview.innerHTML = '';

    const label = document.querySelector('.lm-img-label');
    label?.querySelector('.lm-img-count')?.remove();
    if (total > 0 && label) {
        const badge = document.createElement('span');
        badge.className = 'lm-img-count';
        badge.textContent = `${total}/${LM_MAX_IMAGES}`;
        label.appendChild(badge);
    }

    // Cover hint only when more than one photo (a single photo is the cover).
    document.getElementById('lmCoverHint')?.remove();
    if (total > 1) {
        const h = document.createElement('div');
        h.id = 'lmCoverHint';
        h.className = 'lm-cover-hint';
        h.innerHTML = '<i class="fas fa-star"></i> Tap a photo to set it as the <strong>cover</strong> — the one image shown on your Portal post.';
        preview.parentNode.insertBefore(h, preview);
    }

    const makeThumb = (i, isCover) => {
        const thumb = document.createElement('div');
        thumb.className = 'lm-thumb' + (isCover ? ' is-cover' : '');
        thumb.dataset.idx = String(i);
        thumb.onclick = ev => { if (ev.target.closest('.lm-thumb-remove')) return; setLMCover(i); };
        thumb.innerHTML = `
            <img loading="lazy" decoding="async" alt="">
            <span class="lm-thumb-cover-badge"><i class="fas fa-star"></i> Cover</span>
            <button class="lm-thumb-remove" onclick="removeLMImage(${i})" aria-label="Remove photo"><i class="fas fa-times"></i></button>
        `;
        preview.appendChild(thumb);
        return thumb;
    };

    // Existing kept photos (index 0..N-1)
    lmExistingUrls.forEach((url, i) => {
        const thumb = makeThumb(i, i === lmCoverIndex);
        const im = thumb.querySelector('img'); if (im) im.src = url;
    });
    // New files (index N..)
    lmImageFiles.forEach((file, j) => {
        const idx = lmExistingUrls.length + j;
        const thumb = makeThumb(idx, idx === lmCoverIndex);
        const reader = new FileReader();
        reader.onload = e => { const im = thumb.querySelector('img'); if (im) im.src = e.target.result; };
        reader.readAsDataURL(file);
    });
}

// Choose which photo becomes the single Portal cover (index into the combined
// existing+new list). Updates the highlight without re-reading anything.
function setLMCover(index) {
    if (index < 0 || index >= _lmPhotoCount()) return;
    lmCoverIndex = index;
    document.querySelectorAll('#lmImagePreview .lm-thumb').forEach(t => {
        t.classList.toggle('is-cover', parseInt(t.dataset.idx || '-1', 10) === index);
    });
}

// Remove a photo by its combined index — an existing kept photo or a new file.
function removeLMImage(index) {
    const existN = lmExistingUrls.length;
    if (index < existN) {
        lmExistingUrls.splice(index, 1);
    } else {
        lmImageFiles.splice(index - existN, 1);
    }
    // Keep the cover pointing sensibly after the removal.
    if (index === lmCoverIndex) lmCoverIndex = 0;
    else if (index < lmCoverIndex) lmCoverIndex -= 1;
    if (lmCoverIndex >= _lmPhotoCount()) lmCoverIndex = 0;
    renderLMPhotos();
}

function toggleLMAnonMode() {
    const toggle = document.getElementById('lmAnonToggle');
    const row    = document.getElementById('lmAnonRow');
    const sub    = document.getElementById('lmAnonSub');
    const settings = JSON.parse(localStorage.getItem('userSettings')) || {};
    if (toggle.checked) {
        if (!settings.anonName) {
            settings.anonName = generateAnonName();
            localStorage.setItem('userSettings', JSON.stringify(settings));
        }
        row.classList.add('active');
        sub.textContent = `Posting as "${settings.anonName}"`;
    } else {
        row.classList.remove('active');
        sub.textContent = 'Using your real identity';
    }
}

// ── Duplicate-post prevention ─────────────────────────────────────────────
// Blocks a new post when it is identical to one the SAME user already has live.
// Identity is decided on the STRUCTURED (AI-extracted) property fields, never on
// the caption wording — so rewording, trimming, or padding the description can't
// bypass it. The four main fields must all match: Location, Price, Project Name,
// Unit Type. The Unit Number then acts as a tie-breaker so genuinely different
// units in the same project can still both be posted (see lmIsDuplicateListing).

// Explicit unit/door number stated in a post, e.g. "Unit 1018", "Unit No. 3205",
// "Unit #12A", "#4508". Used only to DISTINGUISH two otherwise-identical listings —
// it is deliberately conservative: anything that looks like floor area or a price
// is rejected, so an ambiguous capture yields null (treated as "no unit number")
// rather than a wrong number that would let a true duplicate slip through.
function extractUnitNumber(text) {
    if (!text) return null;
    const norm = String(text).replace(/\r/g, '');
    // "Unit 1018", "Unit No. 3205", "Unit Number: 45B", "Unit #12A" (label optional)
    let m = norm.match(/\bunit\s*(?:no\.?|number|num|#)?\s*[:#]?\s*(\d{1,6}[a-z]?)\b/i);
    if (m) {
        const after = norm.slice(m.index + m[0].length, m.index + m[0].length + 8).toLowerCase();
        // Reject floor-area / price / rate captures ("unit 25 sqm", "unit 30M", "unit 120k/mo")
        if (!/^\s*(?:sq|sqm|square|m²|m\b|k\b|million|per|\/)/.test(after)) {
            return m[1].toUpperCase();
        }
    }
    // Bare hash number: "#1018"
    m = norm.match(/#\s*(\d{2,6}[a-z]?)\b/i);
    if (m) return m[1].toUpperCase();
    return null;
}

// Reduce a post's content to its comparable structured fields. Reuses the shared
// Match-Engine extractors (parseListing) so the duplicate check sees exactly the
// same Location / Price / Project / Unit Type the rest of the platform does.
// Price for the duplicate check. The shared engine (extractPrice) reads ₱/M/K and
// 7–9 digit amounts, but SKIPS comma-grouped rents with no M/K suffix — e.g.
// "₱50,000/month", "P150,000/mo" — returning null there. That's common on For
// Rent / For Lease posts, and it would make two DIFFERENT rents look identical
// (both null). So when the engine can't read a price, fall back to a permissive
// scan for clearly-monetary amounts (comma-grouped, or tagged as monthly rent).
function lmDupPrice(content) {
    const engine = parseListing({ content: content || '', id: null }).price;
    if (engine != null) return engine;
    const text = String(content || '');
    const patterns = [
        /\b(\d{1,3}(?:,\d{3})+)(?:\.\d+)?\b/g,                                   // 50,000  ·  1,500,000
        /\b(\d{4,9})\s*\/?\s*(?:month|months?|mo|mos|monthly|per\s*month)\b/gi   // 50000/month
    ];
    for (const re of patterns) {
        let m;
        while ((m = re.exec(text)) !== null) {
            const v = parseFloat(m[1].replace(/,/g, ''));
            if (!isNaN(v) && v >= 1000) return v;   // first clearly-monetary amount
        }
    }
    return null;
}

function lmDupFields(content, category) {
    const p = parseListing({ content: content || '', id: null });
    return {
        category:   String(category || '').trim().toUpperCase(),
        loc:        (p.locations || []).map(s => String(s).toLowerCase().trim()).filter(Boolean).sort().join('|'),
        price:      lmDupPrice(content),
        project:    p.project ? p.project.toLowerCase().trim() : '',
        unitType:   (p.unitTypes || []).map(s => String(s).toLowerCase().trim()).filter(Boolean).sort().join('|'),
        unitNumber: extractUnitNumber(content)
    };
}

// Price is a hard distinguisher: two posts count as the same price ONLY when both
// prices are known AND equal. A different price — or a price we can't read on
// either side — is treated as "not the same", so the post is allowed. (Per the
// rule: if the price is different, allow the post.)
function lmPricesEqual(a, b) {
    return a != null && b != null && a === b;
}

// The structured fields that define an identical listing. Category is included so
// posts in DIFFERENT categories are never duplicates of each other — a "Willing to
// Buy · BGC · 3BR · 80M" is a distinct listing from a "For Sale · BGC · 3BR · 80M"
// even though their location/price/unit-type read the same. (Different category →
// allow the post.)
function lmMainFieldsMatch(a, b) {
    return a.category === b.category && a.loc === b.loc && lmPricesEqual(a.price, b.price) &&
           a.project === b.project && a.unitType === b.unitType;
}

// Is `neu` a duplicate of an `existing` listing by the same user?
//  • Main four differ            → not a duplicate (allow).
//  • Main four match, both unit#  → duplicate only if the unit numbers are equal.
//  • Main four match, only one    → allow (a bare listing ≠ a specific unit).
//    has a unit number
//  • Main four match, neither has → duplicate (block).
//    a unit number
function lmIsDuplicateListing(neu, existing) {
    if (!lmMainFieldsMatch(neu, existing)) return false;
    const a = neu.unitNumber, b = existing.unitNumber;
    if (a && b) return a === b;
    if (!a && !b) return true;
    return false;
}

// Pull the offending column name out of a Postgres/PostgREST "missing column"
// error, in either wording it can arrive as:
//   • "Could not find the 'cover_image_url' column of 'listings' in the schema cache"
//   • "column listings.cover_image_url does not exist"
function _lmMissingColumn(msg) {
    msg = msg || '';
    let m = msg.match(/Could not find the '([^']+)' column/i);
    if (m) return m[1];
    m = msg.match(/column\s+(?:[\w"]+\.)?["']?([a-zA-Z_]\w*)["']?\s+does not exist/i);
    if (m) return m[1];
    return null;
}

// Write a listing row, transparently dropping any column the DB doesn't have yet
// (optional columns from un-run migrations, or PostgREST schema-cache misses) and
// retrying, so a save never fails on a missing OPTIONAL column. Any other error
// is returned as-is. op is 'insert' or 'update'; id is required for updates.
async function _lmWriteListing(op, row, id) {
    const payload = Object.assign({}, row);
    for (let attempt = 0; attempt < 8; attempt++) {
        const res = op === 'update'
            ? await _sb.from('listings').update(payload).eq('id', id)
            : await _sb.from('listings').insert(payload);
        if (!res.error) return { error: null };
        const msg = res.error.message || '';
        let col = _lmMissingColumn(msg);
        // Defensive: a NOT NULL violation on a column we sent null for — drop it so
        // the rest of the save still lands (the stored value / column default is
        // kept). The real fix is to send a valid value, but this stops one such
        // column from hard-failing the whole save.
        if (!col) { const m = msg.match(/null value in column "([^"]+)"/i); if (m && payload[m[1]] == null) col = m[1]; }
        if (col && Object.prototype.hasOwnProperty.call(payload, col)) {
            delete payload[col];   // shed the offending column and try again
            continue;
        }
        return { error: res.error };
    }
    return { error: { message: 'Save failed after stripping missing columns' } };
}

async function submitLMPost() {
    // Re-entrancy guard: ignore any click while a save is already running, so
    // rapid Post/Save clicks only ever process the FIRST request.
    if (_lmSubmitting) return;

    const status  = document.getElementById('lmPostStatus');
    const content = document.getElementById('lmPostText').value.trim();

    if (!lmSelectedCat) { status.className = 'lm-post-status error'; status.textContent = 'Please select a category.'; return; }
    if (!content)        { status.className = 'lm-post-status error'; status.textContent = 'Please write something about your listing.'; return; }

    const localUser = JSON.parse(localStorage.getItem('user'));
    if (!localUser)      { status.className = 'lm-post-status error'; status.textContent = 'You must be logged in to post.'; return; }

    const structured = lmCollectStructured();
    const sErr = lmValidateStructured(structured);
    if (sErr) { status.className = 'lm-post-status error'; status.textContent = sErr; return; }

    const isAnon = false;

    const btn = document.getElementById('lmSubmitBtn');
    _lmSubmitting = true;
    btn.disabled = true;
    lmClearDupAlert();               // hide any stale duplicate alert for this attempt
    status.className = 'lm-post-status';
    status.textContent = lmEditId ? 'Saving…' : 'Posting…';

    try {
        // Resolve the user id from the LOCAL session — getSession() reads the cached
        // token with NO network round-trip, whereas the old getUser() calls each hit
        // the auth server, adding seconds of lag before the post could proceed. One
        // local lookup, reused for both the duplicate check and the insert below.
        const { data: { session: _lmSession } } = await _sb.auth.getSession();
        const uid = _lmSession?.user?.id;

        // Duplicate-post prevention — run BEFORE uploading images so a blocked post
        // never leaves orphaned uploads. Compares this post's structured fields
        // against the user's own live listings only (never other users').
        if (uid) {
            const { data: myListings, error: dupErr } = await _sb
                .from('listings').select('id, content, category')
                .eq('user_id', uid).eq('archived', false);
            if (!dupErr && myListings && myListings.length) {
                const neu = lmStructuredOn() ? lmDupFieldsFromStructured(structured, content, lmSelectedCat)
                                             : lmDupFields(content, lmSelectedCat);
                // When editing, the post being changed must not count as a duplicate
                // of itself.
                const others = lmEditId ? myListings.filter(l => String(l.id) !== String(lmEditId)) : myListings;
                const isDup = others.some(l => lmIsDuplicateListing(neu, lmDupFields(l.content || '', l.category)));
                if (isDup) {
                    // Surface it as the dedicated Already-Posted alert component and
                    // keep Post Now disabled (lmShowDupAlert). The footer status is
                    // cleared so the warning reads from one place only.
                    status.className = 'lm-post-status';
                    status.textContent = '';
                    lmShowDupAlert();
                    return; // stays disabled (duplicate) until the user edits the post
                }
            }
        }

        // Upload any NEW photos (compressed), then combine with the existing kept
        // photos to form the final ordered set. When creating, lmExistingUrls is
        // empty so this is just the new uploads; when editing, it already holds the
        // photos the user chose to keep — so removals and additions both persist.
        let newUrls = [];
        if (lmImageFiles.length > 0) {
            const compressed = await compressImages(lmImageFiles);
            const uploads = compressed.map(async (file, i) => {
                const ext  = file.name.split('.').pop();
                const path = `listings/${Date.now()}_${i}.${ext}`;
                const { error } = await _sb.storage.from('images').upload(path, file, { upsert: true });
                if (error) throw error;
                return _sb.storage.from('images').getPublicUrl(path).data.publicUrl;
            });
            newUrls = await Promise.all(uploads);
        }
        const imageUrls = lmExistingUrls.concat(newUrls);

        const postName = isAnon ? settings.anonName : localUser.name;
        const postImg  = isAnon
            ? `https://ui-avatars.com/api/?name=${encodeURIComponent(settings.anonName)}&background=0f172a&color=fff`
            : (localUser.image || '');
        // Visibility Controls — only include the column when the user actually
        // set hides, so posting still works even before the DB migration is run.
        const hiddenUsers     = Array.from(lmHiddenUsers.keys());

        // Cover Photo — the single image shown on the Portal post. Stored SEPARATELY
        // from image_urls (which keeps every uploaded photo for the Listing Detail
        // gallery). The chosen cover is also one of the image_urls.
        const coverUrl = imageUrls.length
            ? imageUrls[Math.min(lmCoverIndex, imageUrls.length - 1)]
            : null;

        // ── Edit mode: UPDATE the existing post ──
        // Only the fields the owner can change are written: category, caption, and
        // the visibility set. Identity/anon flags are left untouched. Photos are
        // replaced only when new ones were added (otherwise the existing image set
        // and cover are preserved). hidden_user_ids is always written so removing
        // every hide actually clears it.
        if (lmEditId) {
            const editRow = {
                category: lmSelectedCat,
                content,
                // hidden_user_ids is NOT NULL (defaults to '{}'). Always write an
                // array — [] when there are no hides — never null, which would
                // violate the constraint. An empty array correctly clears any hides.
                hidden_user_ids: hiddenUsers
            };
            Object.assign(editRow, _lmPrune(structured));
            // Always write the photo set in edit mode: lmExistingUrls already holds
            // exactly the photos the owner kept, so this persists BOTH additions and
            // removals — including clearing every photo (image_urls -> null).
            editRow.image_urls = imageUrls.length ? imageUrls : null;
            editRow.cover_image_url = coverUrl;

            // Robust save: transparently drop any column the DB doesn't have yet
            // (un-run migrations / PostgREST schema-cache misses) and retry, so a
            // save never fails on an optional missing column (e.g. cover_image_url).
            const { error } = await _lmWriteListing('update', editRow, lmEditId);
            if (error) throw error;

            // Reflect the change locally so the card updates without a full reload.
            const local = (allListings || []).find(l => String(l.id) === String(lmEditId));
            if (local) Object.assign(local, editRow);

            // Broadcast so the SAME listing updates on the OTHER view (Portal <->
            // Profile shell iframes) in real time — listings are one shared source of
            // truth (the `listings` table); the storage listener re-renders there.
            try { localStorage.setItem('rm_listing_edited', JSON.stringify({ id: String(lmEditId), t: Date.now() })); } catch (e) {}

            status.className = 'lm-post-status success';
            status.innerHTML = '<i class="fas fa-circle-check"></i> Changes saved';
            setTimeout(() => {
                closePostModal(null);
                resetPostModal();
                // Re-render whichever listing view THIS page shows (Portal grid or
                // the Profile's Recent Listings).
                if (document.getElementById('listingsGrid') && typeof loadLedger === 'function') loadLedger();
                else if (typeof reloadDashboardListings === 'function') reloadDashboardListings();
            }, 1000);
            return;
        }

        // Persistent Portal Post Visibility: snapshot the owner's "always hide from"
        // list (profiles.portal_hide_user_ids) INTO this NEW post's hidden set, unioned
        // with the per-post selections. This is a one-time snapshot at creation — later
        // Settings changes never rewrite existing listings. Fail-open: if the column/
        // migration isn't present, the select errors and we fall back to per-post only.
        let hiddenForNew = hiddenUsers.map(String);
        try {
            if (uid) {
                const { data: _vp } = await _sb.from('profiles')
                    .select('portal_hide_user_ids').eq('id', uid).maybeSingle();
                const persistent = (_vp && Array.isArray(_vp.portal_hide_user_ids))
                    ? _vp.portal_hide_user_ids.map(String) : [];
                hiddenForNew = [...new Set([...hiddenForNew, ...persistent])];
            }
        } catch (e) { /* column not present yet → per-post only */ }

        const row = {
            user_id:      uid,
            user_name:    postName,
            user_job:     '',
            user_img:     postImg,
            category:     lmSelectedCat,
            content,
            image_urls:   imageUrls.length ? imageUrls : null,
            cover_image_url: coverUrl,
            is_anonymous: isAnon,
            archived:     false,
            pinned:       false,
            ..._lmPrune(structured),
            ...(hiddenForNew.length     ? { hidden_user_ids:  hiddenForNew }     : {})
        };

        // Robust insert: same column-stripping resilience as the edit path, so a
        // new listing posts even before optional migrations (cover_image_url) run.
        const { error } = await _lmWriteListing('insert', row);
        if (error) throw error;

        // Match pop-up for this new post (match-alert.js), whether or not its
        // matches were already known — doesn't wait for realtime.
        try { window.RMMatchAlert?.checkOwnPosts?.(); } catch (e) {}

        // Nudge the other view (Profile ↔ Portal iframes) so the new listing appears
        // at the top there too, immediately (realtime also covers cross-device).
        try { localStorage.setItem('rm_listing_changed', JSON.stringify({ t: Date.now() })); } catch (e) {}

        status.className = 'lm-post-status success';
        status.innerHTML = '<i class="fas fa-circle-check"></i> Listing posted';
        setTimeout(() => {
            closePostModal(null);
            resetPostModal();
            loadLedger();
        }, 1000);
    } catch (err) {
        status.className = 'lm-post-status error';
        status.innerHTML = '<i class="fas fa-circle-exclamation"></i> ' + escapeVis(err.message || 'Failed to post.');
        btn.disabled = false;   // a genuine failure — let the user retry
    } finally {
        _lmSubmitting = false;
        // On success the button stays disabled and the modal closes via the
        // 1s setTimeout (resetPostModal re-enables it) — this closes the window
        // where a second click could have fired. On a duplicate it also stays
        // disabled until the user edits. Only the catch path above re-enables.
    }
}

// ── Load YouTube embed with IFrame API for full volume ──
let _ytPlayer = null;

function onYouTubeIframeAPIReady() {
    // Called by YouTube API script — player created after video ID is known
}

function updateFilterBarTop() {
    const ticker  = document.querySelector('.ticker-wrap');
    const stickyBar = document.querySelector('.sticky-ticker-bar');
    const filterBar = document.querySelector('.filter-bar');
    if (!filterBar) return;
    const t = (ticker?.offsetHeight || 0) + (stickyBar?.offsetHeight || 0);
    filterBar.style.top = t + 'px';
}

async function renderMarketReportPdf() {
    const { data, error: dbErr } = await _sb.from('site_settings').select('value').eq('key', 'market_report_pdf').single();
    if (dbErr || !data?.value) {
        console.warn('No PDF URL in site_settings:', dbErr);
        return;
    }

    const wrap  = document.getElementById('pdfStripWrap');
    const strip = document.getElementById('pdfPageStrip');
    if (!wrap || !strip) return;

    const pdfUrl = data.value.split('?')[0];

    const lib = window.pdfjsLib;
    if (!lib) {
        console.error('PDF.js (pdfjsLib) not found on window — check CDN script');
        return;
    }

    lib.GlobalWorkerOptions.workerSrc =
        'vendor/pdfjs/pdf.worker.min.js?v=3.11.174';

    // Respect user preference
    if (localStorage.getItem('rm_hide_pdf') === '1') return;

    // Show a loading placeholder immediately
    wrap.style.display = 'flex';
    const loader = document.createElement('div');
    loader.id = 'pdfLoader';
    loader.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:12px;color:#64748b;padding:4px 0;';
    loader.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Loading report…';
    strip.appendChild(loader);
    updateFilterBarTop();

    try {
        // Fetch as ArrayBuffer — avoids CORS issues with the PDF.js worker
        const resp = await fetch(pdfUrl);
        if (!resp.ok) throw new Error('Fetch failed: HTTP ' + resp.status);
        const arrayBuffer = await resp.arrayBuffer();

        const pdf = await lib.getDocument({ data: arrayBuffer }).promise;
        _pdfDoc = pdf;
        const PAGE_H = 126;

        loader.remove();

        for (let i = 1; i <= pdf.numPages; i++) {
            const page   = await pdf.getPage(i);
            const baseVp = page.getViewport({ scale: 1 });
            const scale  = PAGE_H / baseVp.height;
            const vp     = page.getViewport({ scale });

            const canvas = document.createElement('canvas');
            const ctx    = canvas.getContext('2d');
            const dpr    = window.devicePixelRatio || 1;
            canvas.width  = Math.floor(vp.width  * dpr);
            canvas.height = Math.floor(vp.height * dpr);
            canvas.style.width  = Math.floor(vp.width)  + 'px';
            canvas.style.height = Math.floor(vp.height) + 'px';
            canvas.style.borderRadius = '8px';
            canvas.style.flexShrink  = '0';
            canvas.style.border      = '1px solid #e2e8f0';
            canvas.style.boxShadow   = '0 2px 8px rgba(0,0,0,0.10)';
            canvas.title = 'Click to open full view';
            canvas.style.cursor = 'pointer';
            ctx.scale(dpr, dpr);

            await page.render({ canvasContext: ctx, viewport: vp }).promise;
            canvas.addEventListener('click', openPdfViewer);
            strip.appendChild(canvas);
        }

        // Show courtesy
        const pdfCourtesy = document.getElementById('pdfCourtesy');
        if (pdfCourtesy) pdfCourtesy.style.display = 'flex';

        // Store URL for download
        window._pdfDownloadUrl = pdfUrl;

        wrap.style.display = 'flex';
        updateFilterBarTop();
    } catch (e) {
        console.error('PDF render error:', e);
        loader.innerHTML = '<i class="fas fa-exclamation-triangle"></i> Could not load report';
    }
}

// ── PDF Viewer Modal ──────────────────────────────────
let _pdfDoc = null; // store reference for modal rendering

async function openPdfViewer() {
    const lb    = document.getElementById('pdfLightbox');
    const pages = document.getElementById('pdfLbPages');
    if (!lb || !pages || !_pdfDoc) return;

    pages.innerHTML = '<div style="color:#fff; display:flex; align-items:center; gap:10px; padding:40px;"><i class="fas fa-spinner fa-spin"></i> Loading pages…</div>';
    lb.style.display = 'block';
    lb.scrollTop = 0;

    pages.innerHTML = '';
    const isMobile = window.innerWidth <= 640;
    const maxW = isMobile ? window.innerWidth : Math.min(window.innerWidth * 0.88, 860);
    const dpr  = window.devicePixelRatio || 1;

    for (let i = 1; i <= _pdfDoc.numPages; i++) {
        const page   = await _pdfDoc.getPage(i);
        const baseVp = page.getViewport({ scale: 1 });
        const scale  = maxW / baseVp.width;
        const vp     = page.getViewport({ scale });

        const canvas = document.createElement('canvas');
        const ctx    = canvas.getContext('2d');
        canvas.width  = Math.floor(vp.width  * dpr);
        canvas.height = Math.floor(vp.height * dpr);
        canvas.style.width  = Math.floor(vp.width)  + 'px';
        canvas.style.height = Math.floor(vp.height) + 'px';
        canvas.style.cssText += '; border-radius:10px; box-shadow:0 8px 32px rgba(0,0,0,0.4); display:block;';
        ctx.scale(dpr, dpr);

        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        pages.appendChild(canvas);
    }
}

function closePdfLightbox() {
    document.getElementById('pdfLightbox').style.display = 'none';
}

document.addEventListener('keydown', e => { if (e.key === 'Escape') closePdfLightbox(); });

async function downloadPdf() {
    const url = window._pdfDownloadUrl;
    if (!url) return;
    try {
        const resp = await fetch(url);
        const blob = await resp.blob();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'market-report.pdf';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    } catch (e) {
        console.error('Download failed:', e);
    }
}

// PDF.js script is loaded before livemarket.js so pdfjsLib is already available.
// The report strip lives in the Portal's FEED tab, which is hidden (feature removed):
// don't download the (multi-MB) PDF nobody can see — an interrupted download on a
// phone was logged as "PDF render error: Load failed". Showing the FEED tab again
// brings the report back.
(function () {
    const feedTab = document.querySelector('.seg-tab[data-seg="FEED"]');
    if (feedTab && getComputedStyle(feedTab).display !== 'none') renderMarketReportPdf();
})();

// (Market Pulse YouTube embed removed — no third-party content)

// Sync top padding on mobile for fixed header
function syncTopPadding() {
    const wrap = document.querySelector('.top-fixed-wrap');
    if (!wrap) return;
    // Use ResizeObserver result or direct measure with forced reflow
    void wrap.offsetHeight;
    const h = wrap.getBoundingClientRect().height;
    document.documentElement.style.setProperty('--top-fixed-height', (h + 8) + 'px');
}

// Use ResizeObserver for reliable auto-sync
if (typeof ResizeObserver !== 'undefined') {
    const _topWrap = document.querySelector('.top-fixed-wrap');
    if (_topWrap) {
        new ResizeObserver(() => syncTopPadding()).observe(_topWrap);
    }
}
syncTopPadding();
window.addEventListener('resize', syncTopPadding);
setTimeout(syncTopPadding, 500);

// ── Load courtesy attributions from DB ──
(async function loadCourtesy() {
    try {
        const { data: vidC } = await _sb.from('site_settings').select('value').eq('key', 'video_courtesy').single();
        if (vidC?.value) {
            const el = document.getElementById('videoCourtesyText');
            if (el) el.textContent = vidC.value;
        }
    } catch {}
    try {
        const { data: pdfC } = await _sb.from('site_settings').select('value').eq('key', 'pdf_courtesy').single();
        if (pdfC?.value) {
            const el = document.getElementById('pdfCourtesyText');
            if (el) el.textContent = pdfC.value;
        }
    } catch {}
})();

// ── Video controls ──
let _ytMuted = false;
function toggleYtMute(btn) {
    if (!_ytPlayer) return;
    _ytMuted = !_ytMuted;
    if (_ytMuted) {
        _ytPlayer.mute();
    } else {
        _ytPlayer.unMute();
        _ytPlayer.setVolume(100);
    }
    btn.innerHTML = _ytMuted ? '<i class="fas fa-volume-xmark"></i>' : '<i class="fas fa-volume-high"></i>';
    if (!_ytMuted) {
        const hint = document.getElementById('ytMuteHint');
        if (hint) hint.style.display = 'none';
    }
}
function closeYtVideo() {
    document.getElementById('ytEmbedSection').style.display = 'none';
    if (_ytPlayer) try { _ytPlayer.stopVideo(); } catch {}

    updateFilterBarTop();
}

// ── Apply user preferences from settings ──
(function applyMarketPrefs() {
    const hideVideo  = localStorage.getItem('rm_hide_video')  === '1';
    const hidePdf    = localStorage.getItem('rm_hide_pdf')    === '1';
    const hideGraphs = localStorage.getItem('rm_show_graphs') === '0';

    if (hideVideo) {
        document.getElementById('ytEmbedSection').style.display = 'none';
    }
    if (localStorage.getItem('rm_hide_ticker') === '1') {
        const t = document.getElementById('tickerWrap');
        if (t) t.style.display = 'none';
    }

    // If video, PDF and graphs are all hidden, collapse the entire sticky bar
    if (hideVideo && hidePdf && hideGraphs) {
        const bar = document.querySelector('.sticky-ticker-bar');
        if (bar) bar.style.display = 'none';
        const tabs = document.querySelector('.market-main-tabs');
        if (tabs) tabs.style.top = '40px';
    }
    setTimeout(updateFilterBarTop, 100);
})();

// ── Seller Popup ───────────────────────────────────────────────────────────
function _ensureSellerPopup() {
    if (document.getElementById('sellerPopupOverlay')) return;
    const el = document.createElement('div');
    el.id = 'sellerPopupOverlay';
    el.innerHTML = `
        <div id="sellerPopupBackdrop" onclick="closeSellerPopup()"></div>
        <div id="sellerPopupSheet">
            <div id="sellerPopupHandle"></div>
            <div id="sellerPopupHeader">
                <div id="sellerPopupAvatar"></div>
                <div>
                    <div id="sellerPopupName"></div>
                    <div id="sellerPopupJob"></div>
                </div>
            </div>
            <div id="sellerPopupOptions">
                <button id="sellerOptListings" onclick="handleViewListings()">
                    <span class="sp-opt-icon"><i class="fas fa-store"></i></span>
                    <span class="sp-opt-text">
                        <span class="sp-opt-title">View Listings</span>
                        <span class="sp-opt-sub">Browse all active property listings</span>
                    </span>
                    <i class="fas fa-chevron-right sp-opt-arrow"></i>
                </button>
                <button id="sellerOptMessage" onclick="closeSellerPopup(); sessionStorage.setItem('openChatWith', JSON.stringify({userId:window._spUserId,name:window._spName})); rmGoChat()">
                    <span class="sp-opt-icon sp-opt-icon-msg"><i class="fas fa-comment-dots"></i></span>
                    <span class="sp-opt-text">
                        <span class="sp-opt-title">Message</span>
                        <span class="sp-opt-sub">Send a direct message</span>
                    </span>
                    <i class="fas fa-chevron-right sp-opt-arrow"></i>
                </button>
                <button id="sellerOptProfile" onclick="rmViewProfileFromPopup()">
                    <span class="sp-opt-icon sp-opt-icon-profile"><i class="fas fa-user-tie"></i></span>
                    <span class="sp-opt-text">
                        <span class="sp-opt-title">View Profile</span>
                        <span class="sp-opt-sub">See full realmate profile</span>
                    </span>
                    <i class="fas fa-chevron-right sp-opt-arrow"></i>
                </button>
            </div>
            <button id="sellerPopupCancel" onclick="closeSellerPopup()">Cancel</button>
        </div>
    `;
    document.body.appendChild(el);
}

function _ensureLockedPopup() {
    if (document.getElementById('spLockedOverlay')) return;
    const el = document.createElement('div');
    el.id = 'spLockedOverlay';
    el.innerHTML = `
        <div id="spLockedBackdrop" onclick="closeLockedPopup()"></div>
        <div id="spLockedSheet">
            <div id="spLockedHandle"></div>
            <div id="spLockedIcon"><i class="fas fa-lock"></i></div>
            <div id="spLockedTitle">Seller Listings Locked</div>
            <div id="spLockedMsg">To view this seller's active listings, you must first become realmates. Connect with this user to unlock their Live Market listings and build your trusted real estate network.</div>
            <div id="spLockedActions">
                <button id="spLockedAddBtn" onclick="handleAddMateFromLocked()">
                    <i class="fas fa-user-plus"></i> Add as realmate
                </button>
                <button id="spLockedMsgBtn" onclick="closeLockedPopup(); sessionStorage.setItem('openChatWith', JSON.stringify({userId:window._spUserId,name:window._spName})); rmGoChat()">
                    <i class="fas fa-comment-dots"></i> Message Instead
                </button>
                <button id="spLockedCancelBtn" onclick="closeLockedPopup()">Cancel</button>
            </div>
        </div>
    `;
    document.body.appendChild(el);

    const sheet = document.getElementById('spLockedSheet');
    let startY = 0, curY = 0, dragging = false;
    sheet.addEventListener('touchstart', e => {
        if (e.target.closest('button')) return;
        startY = e.touches[0].clientY; dragging = true; curY = 0;
        sheet.style.transition = 'none';
    }, { passive: true });
    sheet.addEventListener('touchmove', e => {
        if (!dragging) return;
        curY = e.touches[0].clientY - startY;
        if (curY > 0) sheet.style.transform = `translateY(${curY}px)`;
    }, { passive: true });
    sheet.addEventListener('touchend', () => {
        if (!dragging) return;
        dragging = false;
        sheet.style.transition = '';
        sheet.style.transform = '';
        if (curY > 80) closeLockedPopup();
    });
}

// Self/seller identity menu — uses the shared account-menu.js modal engine
// (account-menu.js/account-menu.css) so Portal and Profile render the exact
// same modal component. Options differ per context: viewing your OWN listing
// shows My Account/My Profile/My Listings; viewing someone ELSE's shows
// My Account/View Profile/View Listings for THAT member (dashboard.html's
// own showSellerPopup override keeps its separate, already-shipped Profile
// wording — see dashboard-script.js).
// Tapping a member on a Portal card (the Portal page has #ledgerView — Live
// Market, My Listings, Matches and the Match Engine): go straight to their
// profile through the shared opener (Me tab; Portal stays alive). Anywhere else
// the card is shown (e.g. a Profile's listings) keeps that page's own menu.
function _onPortalPage() { return !!document.getElementById('ledgerView'); }
function openCardSeller(el) {
    const l = _lcCardListings.get(String(el && el.getAttribute ? el.getAttribute('data-listing-id') : el));
    if (!l || !l.user_id) return;
    if (_onPortalPage()) { rmOpenProfileTab('dashboard.html?user_id=' + encodeURIComponent(l.user_id)); return; }
    showSellerPopup(l.user_id, l.user_name || '', l.user_img || '', l.user_job || '');
}
function openCardSelf() {
    if (_onPortalPage()) { rmOpenProfileTab('dashboard.html'); return; }
    showSelfPopup();
}

function showSelfPopup() {
    if (typeof openAccountMenu !== 'function') return;
    openAccountMenu({
        header: { type: 'title', text: 'Account Menu' },
        options: [
            {
                icon: 'fa-gear',
                title: 'My Account',
                sub: 'Manage your account and settings.',
                onClick: () => { location.href = 'settings.html'; }
            },
            {
                icon: 'fa-user',
                title: 'My Profile',
                sub: 'View your profile and profile information.',
                onClick: () => { location.href = 'dashboard.html'; }
            },
            {
                icon: 'fa-briefcase',
                title: 'My Listings',
                sub: 'View your listings and activity.',
                onClick: () => { location.href = 'dashboard.html?view=listings'; }
            }
        ]
    });
}
function closeSelfPopup() {
    if (typeof closeAccountMenu === 'function') closeAccountMenu();
}

// Open the chat with a specific member. In the app shell this switches to the
// REAL Chat tab (bottom-nav highlight + shown page stay in sync — not Portal with
// chat merely opened underneath); standalone falls back to a full navigation.
// The conversation to open is passed via sessionStorage (chat.html reads it).
function rmGoChat() {
    // Opening Chat is a shell TAB-SWITCH, not a navigation of the Portal iframe, so
    // pagehide never fires — save the Portal scroll/anchor now so tapping Portal to
    // return lands back on the exact same post (see restorePortalScroll + init).
    try { savePortalScroll(); } catch (e) {}
    try {
        if (window.self !== window.top && window.parent && typeof window.parent.rmOpen === 'function') {
            window.parent.rmOpen('chat', 'chat.html');
            return;
        }
    } catch (e) {}
    // Standalone (not in the app shell): fall back to a full navigation.
    location.href = 'chat.html';
}
function rmNavToChat(userId, name) {
    try { sessionStorage.setItem('openChatWith', JSON.stringify({ userId: userId, name: name })); } catch (e) {}
    rmGoChat();
}

function showSellerPopup(userId, name, img, job) {
    window._spUserId = userId;
    window._spName   = name;
    window._spImg    = img;
    if (typeof openAccountMenu !== 'function') return;
    openAccountMenu({
        header: { type: 'identity', avatar: img, name, job },
        options: [
            {
                icon: 'fa-user-tie',
                title: 'View Profile',
                sub: 'See this member’s realmate profile.',
                onClick: () => {
                    if (!userId) return;
                    // Blocked members' profiles can't be viewed (App Store 1.2) —
                    // say so plainly instead of silently bouncing to the feed.
                    if (window.RMBR && RMBR.isBlocked(userId, name)) {
                        if (typeof showToast === 'function') showToast('You blocked this user. Unblock in Settings to view their profile.');
                        return;
                    }
                    // Open as a shell TAB-SWITCH (keeps the Portal frame alive so Back
                    // returns to the exact post) — same path View Listings/Send Message
                    // use. A plain location.href here reloaded the Portal → landed at top.
                    rmOpenProfileTab('dashboard.html?user_id=' + userId);
                }
            },
            {
                icon: 'fa-store',
                title: 'View Listings',
                sub: 'Browse this member’s active listings.',
                onClick: () => { if (typeof handleViewListings === 'function') handleViewListings(); }
            },
            {
                icon: 'fa-comment-dots',
                title: 'Send Message',
                sub: 'Message this member directly.',
                onClick: () => { if (userId) rmNavToChat(userId, name); }
            }
        ]
    });
}

function closeSellerPopup() {
    if (typeof closeAccountMenu === 'function') closeAccountMenu();
}

function closeLockedPopup() {
    const overlay = document.getElementById('spLockedOverlay');
    if (!overlay) return;
    overlay.classList.remove('sp-open');
    document.body.style.overflow = '';
}

// Open a profile / their-listings page as a shell TAB-SWITCH into the 'me' tab,
// mirroring rmGoChat EXACTLY — the one Back flow confirmed working on device.
// Navigating the Portal's OWN iframe (the old location.href) forced a full reload
// of livemarket on Back, whose window-scroll restore is unreliable in the iOS
// WKWebView (this is why Profile/Listings kept landing at the top). Opening a
// different tab instead leaves the Portal iframe ALIVE: Back reveals it with the
// scroll intact (fast return) or reloads + restores via restorePortalScroll after
// the tab is suspended — exactly like Chat. Re-tapping "Me" force-reloads the own
// profile (rmMe uses forceSrc), so the 'me' tab is never left showing this user.
function rmOpenProfileTab(url) {
    try { savePortalScroll(); } catch (e) {}
    // The profile opens in the shell's Me tab, so it can't tell from its own
    // referrer that it came from the Portal — say so (its Back button uses it).
    url += (url.indexOf('?') >= 0 ? '&' : '?') + 'from=portal';
    try {
        if (window.self !== window.top && window.parent && typeof window.parent.rmOpen === 'function') {
            window.parent.rmOpen('me', url); return;
        }
    } catch (e) {}
    location.href = url;   // standalone / desktop web (no shell)
}

function rmViewProfileFromPopup() {
    if (!window._spUserId) { closeSellerPopup(); return; }
    const uid = window._spUserId;
    closeSellerPopup();
    rmOpenProfileTab('dashboard.html?user_id=' + uid);
}

async function handleViewListings() {
    closeSellerPopup();
    const targetId = window._spUserId;
    if (!targetId) return;

    // Get current user id
    let myId = null;
    try {
        const { data: auth } = await _sb.auth.getUser();
        myId = auth?.user?.id;
    } catch {}

    // If viewing own profile, allow directly. view=listings deep-links straight
    // to the dashboard's Listings section (see dashboard-script.js).
    if (!myId || myId === targetId) {
        rmOpenProfileTab(`dashboard.html?user_id=${targetId}&view=listings`);
        return;
    }

    // Check Realmate status by user IDs
    let areRealmates = false;
    try {
        const { data: rows } = await _sb
            .from('mates')
            .select('status')
            .or(`and(requester_id.eq.${myId},recipient_id.eq.${targetId}),and(requester_id.eq.${targetId},recipient_id.eq.${myId})`)
            .eq('status', 'accepted')
            .limit(1);
        areRealmates = !!(rows && rows.length > 0);
    } catch {}

    if (areRealmates) {
        rmOpenProfileTab(`dashboard.html?user_id=${targetId}&view=listings`);
    } else {
        _ensureLockedPopup();
        document.getElementById('spLockedOverlay').classList.add('sp-open');
        document.body.style.overflow = 'hidden';
    }
}

async function handleAddMateFromLocked() {
    const btn = document.getElementById('spLockedAddBtn');
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i> Sending...';
    try {
        const result = await sendMateRequest(window._spName, window._spImg, window._spUserId);
        if (result?.success) {
            btn.innerHTML = '<i class="fas fa-check"></i> Request Sent';
            btn.style.background = '#16a34a';
            setTimeout(closeLockedPopup, 1400);
        } else {
            const msg = result?.error || 'Could not send request';
            btn.innerHTML = `<i class="fas fa-exclamation-circle"></i> ${msg}`;
            btn.style.background = '#dc2626';
            btn.disabled = false;
            setTimeout(() => {
                btn.innerHTML = '<i class="fas fa-user-plus"></i> Add as realmate';
                btn.style.background = '';
                btn.disabled = false;
            }, 2500);
        }
    } catch {
        btn.innerHTML = '<i class="fas fa-user-plus"></i> Add as realmate';
        btn.disabled = false;
    }
}


// ── Portal: minimize the top bar on scroll-down into a floating Search FAB ──
// Scrolling down collapses the sticky top bar (tabs + filters + search) to give
// more room for listings and reveals a draggable, circular Search button. Tapping
// it instantly restores the bar in place (no scroll change — the bar is sticky, so
// it re-appears at the current viewport top). Scrolling down again minimizes it.
// The FAB's dragged position is kept in memory only (resets on refresh/reopen).
(function initPortalTopbar() {
    const topWrap = document.querySelector('.top-fixed-wrap');
    if (!topWrap) return;
    topWrap.classList.remove('nav-hidden'); // clear any legacy state

    // Floating Search button (hidden until the bar is minimized).
    const fab = document.createElement('button');
    fab.className = 'portal-search-fab';
    fab.type = 'button';
    fab.setAttribute('aria-label', 'Search');
    fab.innerHTML = '<i class="fas fa-search"></i>';
    document.body.appendChild(fab);

    const mc = document.querySelector('.main-content');
    const getScrollY = () =>
        Math.max(window.pageYOffset || 0, document.documentElement.scrollTop || 0, mc ? mc.scrollTop : 0);

    let minimized = false;
    let openedAtY = null; // scroll position where the Search button opened the bar; null otherwise
    let openedAt = 0;     // when it did
    let settling = false; // the list may still be gliding from before the press
    function setMinimized(next) {
        if (next === minimized) return;
        minimized = next;
        topWrap.classList.toggle('nav-min', next);
        fab.classList.toggle('show', next);
        openedAtY = null;
        settling = false;
    }

    // ── Scroll: down past a threshold minimizes; returning to the top expands. ──
    const TOP_ZONE   = 8;   // within this many px of the top → always expanded
    const MIN_AFTER  = 80;  // only start minimizing past this scroll depth
    const DOWN_DELTA = 6;   // downward movement needed to minimize (ignore jitter)
    let lastY = getScrollY();
    let ticking = false;
    const touchScreen = !!(window.matchMedia && window.matchMedia('(hover: none), (pointer: coarse)').matches);
    // The bar is in use — typing in one of its fields, or its search dropdown is
    // open. Closing the dropdown (tap outside, Portal scroll) frees the bar again.
    function typingInBar() {
        if (_portalSuggestOpen) return true;
        const a = document.activeElement;
        return !!a && topWrap.contains(a) && /^(INPUT|TEXTAREA)$/.test(a.tagName);
    }
    function evaluate() {
        const y = getScrollY();
        const dy = y - lastY;
        // Any real scroll closes the Recent-searches dropdown so it doesn't hang over
        // the feed; it only reopens on a fresh focus of the search box (not on scroll-up).
        // On touch screens the gesture listener beside closePortalSuggest() does
        // this instead: there the page also scrolls by itself when the keyboard
        // opens or closes, which must not close the dropdown.
        if (Math.abs(dy) >= DOWN_DELTA && !touchScreen) closePortalSuggest();
        if (y <= TOP_ZONE) { setMinimized(false); openedAtY = null; }
        // Typing in one of the bar's own fields (search, location search) keeps the
        // bar up: opening the keyboard scrolls the page, and minimizing on that
        // scroll pulled the bar from under the finger so the next tap hit a card.
        else if (!typingInBar()) {
            // The list can still be gliding when the Search button is pressed. That
            // glide is not the user scrolling away from the bar, so it must not
            // close the bar it just opened: while scroll events keep streaming in
            // without a pause since the press, only follow the position. The first
            // scroll that starts after the list has come to rest closes it.
            if (settling) {
                if (scrollGap < 150) { openedAtY = y; lastY = y; ticking = false; return; }
                settling = false;
            }
            if (dy >= DOWN_DELTA && y > MIN_AFTER) setMinimized(true);
            // Opened from the Search button partway down the list: any real scroll
            // from there — up or down — closes it again. Measured from where it was
            // opened, not frame to frame, so a slow scroll still counts.
            else if (openedAtY != null && Math.abs(y - openedAtY) >= DOWN_DELTA) setMinimized(true);
        }
        // Scrolling up leaves the bar minimized on purpose — only a FAB tap (or
        // reaching the top) brings it back.
        lastY = y;
        ticking = false;
    }
    let lastScrollAt = 0, scrollGap = Infinity; // time of the last scroll event, and the pause before the current one
    function onScroll() {
        const now = Date.now();
        if (!ticking) {
            scrollGap = now - Math.max(lastScrollAt, openedAt);
            ticking = true; requestAnimationFrame(evaluate);
        }
        lastScrollAt = now;
    }
    window.addEventListener('scroll', onScroll, { passive: true });
    if (mc) mc.addEventListener('scroll', onScroll, { passive: true });

    // ── Drag + tap. A small movement counts as a tap (restore the bar); a larger
    // one drags the button and it stays where it's dropped (this session only). ──
    let dragging = false, moved = false;
    let startX = 0, startY = 0, baseX = 0, baseY = 0;
    let posX = null, posY = null; // in-memory only (no localStorage → resets on refresh)

    function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

    fab.addEventListener('pointerdown', e => {
        dragging = true; moved = false;
        startX = e.clientX; startY = e.clientY;
        const r = fab.getBoundingClientRect();
        baseX = r.left; baseY = r.top;
        fab.classList.add('dragging');
        try { fab.setPointerCapture(e.pointerId); } catch (_) {}
    });
    fab.addEventListener('pointermove', e => {
        if (!dragging) return;
        const dx = e.clientX - startX, dy = e.clientY - startY;
        if (!moved && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) moved = true;
        if (!moved) return;
        const size = fab.offsetWidth || 48;
        posX = clamp(baseX + dx, 6, window.innerWidth  - size - 6);
        posY = clamp(baseY + dy, 6, window.innerHeight - size - 6);
        fab.style.left = posX + 'px';
        fab.style.top  = posY + 'px';
        fab.style.right = 'auto';
    });
    let dragEndedAt = 0, holdTimer = null;
    // Tap → restore the top bar (scroll unchanged).
    function openBar() {
        setMinimized(false);
        openedAtY = getScrollY();
        openedAt = Date.now();
        settling = true;
        // Restoring the bar hides this button. The browser's follow-up click
        // arrives a moment after the finger lifts, and with the button already
        // gone it used to hit whatever was underneath — e.g. a card's "View
        // Listing". Keep the button the tap target until that click (and a quick
        // second tap) has passed.
        fab.style.pointerEvents = 'auto';
        clearTimeout(holdTimer);
        holdTimer = setTimeout(() => { fab.style.pointerEvents = ''; }, 400);
    }
    function endDrag(e) {
        if (!dragging) return;
        dragging = false;
        fab.classList.remove('dragging');
        try { fab.releasePointerCapture(e.pointerId); } catch (_) {}
        if (moved) dragEndedAt = Date.now();
        // Open on the finger lifting, not on the click: iOS sends no click for a
        // tap that lands while the list is still moving, so waiting for one made
        // the button need a second press.
        else if (e.type === 'pointerup') openBar();
    }
    fab.addEventListener('pointerup', endDrag);
    fab.addEventListener('pointercancel', endDrag);
    // Keyboard activation arrives as a click with no pointer events. The click
    // that follows a tap or ends a drag lands here too and changes nothing.
    fab.addEventListener('click', () => {
        if (Date.now() - dragEndedAt < 400 || !minimized) return;
        openBar();
    });

    // Keep the dragged FAB on-screen if the viewport is resized/rotated.
    window.addEventListener('resize', () => {
        if (posX == null) return;
        const size = fab.offsetWidth || 48;
        posX = clamp(posX, 6, window.innerWidth  - size - 6);
        posY = clamp(posY, 6, window.innerHeight - size - 6);
        fab.style.left = posX + 'px';
        fab.style.top  = posY + 'px';
    }, { passive: true });
})();

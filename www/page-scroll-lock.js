// page-scroll-lock.js — the ONE page-scroll lock (moved out of livemarket.js
// 2026-12-11 so pages that don't load livemarket.js — Listing Detail — use the
// same lock). Load it BEFORE livemarket.js / dashboard-script.js.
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

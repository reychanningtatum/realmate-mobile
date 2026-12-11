// pins-store.js — the ONE place that reads and writes an account's pins
// (2026-12-11). Pins live per-account in `pinned_listings` (PK user_id +
// listing_id); localStorage 'rm_pinned' is only a first-paint cache.
// Used by the Portal (livemarket.js) and Listing Detail, which used to write
// the cache only — its pins were dropped the next time the Portal loaded.
// Load it BEFORE livemarket.js.

function rmPinsCacheRead() {
    try { return new Set(JSON.parse(localStorage.getItem('rm_pinned') || '[]').map(String)); }
    catch (e) { return new Set(); }
}
function rmPinsCacheWrite(set) {
    try { localStorage.setItem('rm_pinned', JSON.stringify([...set])); } catch (e) {}
}
// The account's pins from the backend (the source of truth). Throws on error.
async function rmPinsFetch(sb, userId) {
    const { data, error } = await sb.from('pinned_listings').select('listing_id').eq('user_id', userId);
    if (error) throw error;
    return new Set((data || []).map(r => String(r.listing_id)));
}
// Pin (upsert — never a duplicate row) or unpin one listing. Throws on error.
async function rmPinSet(sb, userId, listingId, pinning) {
    const id = String(listingId);
    const { error } = pinning
        ? await sb.from('pinned_listings').upsert({ user_id: userId, listing_id: id }, { onConflict: 'user_id,listing_id', ignoreDuplicates: true })
        : await sb.from('pinned_listings').delete().eq('user_id', userId).eq('listing_id', id);
    if (error) throw error;
}

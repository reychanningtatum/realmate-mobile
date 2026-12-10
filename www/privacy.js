/* privacy.js — RMPriv: shared account-privacy + relationship access rules.
 *
 * The whole app decides "can viewer V see owner O's listings / About"
 * through this one module, so the rules can't drift between the Profile and
 * Portal. Enforcement is client-side (consistent with the current anon-key
 * architecture — see project_security_remediation).
 *
 * Access model (2026-12-11, realmates removed — user):
 *   • Listings -> every signed-in member (Public or Private account)
 *   • About    -> anyone on a Public account; on a Private account only the
 *                 owner's APPROVED followers
 */
(function () {
  'use strict';
  var SB_URL = window.RM_ENV.url;
  var SB_KEY = window.RM_ENV.anonKey;
  function sb() {
    return window.supabaseClient || window._sb || window._supabase ||
      (window.supabase ? (window.__privClient || (window.__privClient = window.supabase.createClient(SB_URL, SB_KEY))) : null);
  }

  // Access (kind: 'listings' | 'about'; f = resolve() flags):
  //   Self              -> everything
  //   Listings          -> any signed-in member
  //   About             -> Public account: anyone; Private: approved followers
  function can(kind, f) {
    if (!f) return false;
    if (f.isSelf) return true;                               // owner sees their own everything
    if (kind === 'listings') return !!f.myId;                // every signed-in member
    if (f.ownerPublic) return true;
    return !!f.isFollower;
  }

  // Resolve the CURRENT viewer's relationship to ownerId. Fail-open to "no
  // access" (Private is the safe default) on any error.
  // -> { isSelf, ownerPublic, isFollower, myId }
  async function resolve(ownerId) {
    var out = { isSelf: false, ownerPublic: false, isFollower: false, myId: null };
    try {
      var c = sb(); if (!c || !ownerId) return out;
      var me = (await c.auth.getUser()).data.user;
      var myId = me && me.id; out.myId = myId || null;
      if (myId && String(myId) === String(ownerId)) { out.isSelf = true; out.ownerPublic = true; return out; }
      var prof = await c.from('profiles').select('is_public').eq('id', ownerId).maybeSingle();
      // Do NOT treat an account as Public just because the is_public column isn't
      // deployed yet — leave ownerPublic FALSE on a missing column / error, so a
      // Private account's About stays follower-only (the safe direction).
      out.ownerPublic = !!(prof.data && prof.data.is_public);
      if (!myId) return out;                                 // logged-out → only public content
      // isFollower counts ONLY an accepted follow — a pending request grants no access.
      var fol = await c.from('follows').select('status')
        .eq('follower_id', myId).eq('following_id', ownerId).maybeSingle();
      out.isFollower = !!(fol.data && fol.data.status === 'accepted');
    } catch (e) { /* keep the safe (no-access) default */ }
    return out;
  }

  window.RMPriv = { can: can, resolve: resolve };
})();

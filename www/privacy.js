/* privacy.js — RMPriv: shared account-privacy + relationship access rules.
 *
 * The whole app decides "can viewer V see owner O's listings / About"
 * through this one module, so the rules can't drift between the Profile and
 * Portal. Enforcement is client-side (consistent with the current anon-key
 * architecture — see project_security_remediation).
 *
 * Access model (2026-12-11 — realmates and the Privacy settings removed, user):
 *   • Listings + About -> every signed-in member (no Public/Private accounts)
 */
(function () {
  'use strict';
  var SB_URL = window.RM_ENV.url;
  var SB_KEY = window.RM_ENV.anonKey;
  function sb() {
    return window.supabaseClient || window._sb || window._supabase ||
      (window.supabase ? (window.__privClient || (window.__privClient = window.supabase.createClient(SB_URL, SB_KEY))) : null);
  }

  // Access (kind: 'listings' | 'about'; f = resolve() flags): the owner, and
  // every signed-in member.
  function can(kind, f) {
    if (!f) return false;
    if (f.isSelf) return true;
    return !!f.myId;
  }

  // Resolve the CURRENT viewer: who they are (signed in or not) and whether this
  // is their own profile. -> { isSelf, myId }
  async function resolve(ownerId) {
    var out = { isSelf: false, myId: null };
    try {
      var c = sb(); if (!c || !ownerId) return out;
      var me = (await c.auth.getUser()).data.user;
      var myId = me && me.id; out.myId = myId || null;
      if (myId && String(myId) === String(ownerId)) out.isSelf = true;
    } catch (e) { /* keep the safe (no-access) default */ }
    return out;
  }

  window.RMPriv = { can: can, resolve: resolve };
})();

// forum.js — the Community Forum (rebuilt 2026-12-11), with Anonymous Mode.
//
// Data lives in forum_posts / forum_comments / forum_likes (forum-comeback-
// migration.sql). Posts and comments are written ONLY through the server
// functions forum_create_post / forum_add_comment / forum_delete, so nobody can
// fake an author. An anonymous item has no user_id — just the account's alias
// (forum_my_alias, one per account). Who really wrote it is in the *_owners
// tables, which only the author and admins can read.
//
// App Store 1.2: the server refuses objectionable words (forum_bad_word); every
// item can be reported (RMBR.openReport) and blocked (Block post, Block user /
// Block this author — an anonymous author is blocked without revealing who).
(function () {
  'use strict';

  const sb = supabase.createClient(window.RM_ENV.url, window.RM_ENV.anonKey);
  const ANON_KEY = 'rm_forum_anon';
  const PAGE = 50;

  const st = {
    me: null, alias: null,
    posts: [], comments: {}, likes: {}, myLikes: new Set(),
    myPosts: new Set(), myComments: new Set(),
    open: new Set(), replyTo: {}, photo: null, posting: false,
  };

  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  function ago(d) {
    const m = Math.floor((Date.now() - new Date(d)) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return m + 'm ago';
    const h = Math.floor(m / 60);
    if (h < 24) return h + 'h ago';
    const dd = Math.floor(h / 24);
    if (dd < 7) return dd + 'd ago';
    return new Date(d).toLocaleDateString('en-PH', { month: 'short', day: 'numeric' });
  }
  function toast(msg, type) {
    if (typeof window.showToast === 'function') window.showToast(msg, type || 'info');
    else alert(msg);
  }
  function friendlyError(e) {
    const t = String((e && (e.message || e.hint || e.details)) || e || '');
    if (/objectionable|forum_filter/i.test(t)) return 'Please remove offensive words before posting.';
    if (/not allowed|42501/i.test(t)) return 'Only signed-in members can use the Forum.';
    if (/not found/i.test(t)) return 'That post is no longer available.';
    if (/bad image|forum_image/i.test(t)) return 'That photo could not be used. Please choose another.';
    return 'Something went wrong. Please try again.';
  }
  const anonOn = () => { try { return localStorage.getItem(ANON_KEY) === '1'; } catch (e) { return false; } };

  // ── Load ────────────────────────────────────────────────────────────────
  async function load() {
    const { data: posts, error } = await sb.from('forum_posts')
      .select('id,user_id,user_name,user_img,is_anonymous,subject,content,image_url,created_at')
      .order('created_at', { ascending: false }).limit(PAGE);
    if (error) { renderError(); console.warn('[Forum] load failed', error); return; }
    st.posts = posts || [];
    const ids = st.posts.map(p => p.id);
    st.comments = {}; st.likes = {}; st.myLikes = new Set();
    if (ids.length) {
      const [cm, lk, mp, mc] = await Promise.all([
        sb.from('forum_comments').select('id,post_id,parent_id,user_id,user_name,user_img,is_anonymous,content,created_at')
          .in('post_id', ids).order('created_at', { ascending: true }),
        sb.from('forum_likes').select('post_id,user_id').in('post_id', ids),
        sb.from('forum_post_owners').select('post_id').eq('user_id', st.me),
        sb.from('forum_comment_owners').select('comment_id').eq('user_id', st.me),
      ]);
      (cm.data || []).forEach(c => { (st.comments[c.post_id] = st.comments[c.post_id] || []).push(c); });
      (lk.data || []).forEach(l => {
        st.likes[l.post_id] = (st.likes[l.post_id] || 0) + 1;
        if (l.user_id === st.me) st.myLikes.add(l.post_id);
      });
      st.myPosts = new Set((mp.data || []).map(r => r.post_id));
      st.myComments = new Set((mc.data || []).map(r => r.comment_id));
    }
    render();
  }

  // ── Render ──────────────────────────────────────────────────────────────
  function avatar(item, size) {
    const s = size || 40;
    if (item.is_anonymous) {
      return `<div class="fm-av fm-av-anon" style="width:${s}px;height:${s}px"><i class="fas fa-user-secret"></i></div>`;
    }
    const init = `<div class="fm-av fm-av-init" style="width:${s}px;height:${s}px${item.user_img ? ';display:none' : ''}">${esc((item.user_name || '?').charAt(0).toUpperCase())}</div>`;
    // A broken photo falls back to the initial (no HTML is built from the name).
    if (item.user_img) return `<img class="fm-av" style="width:${s}px;height:${s}px" src="${esc(item.user_img)}" alt="" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">` + init;
    return init;
  }
  function author(item) {
    const tag = item.is_anonymous ? '<span class="fm-anon-tag">Anonymous</span>' : '';
    const name = esc(item.user_name || 'Member');
    const nameHtml = (!item.is_anonymous && item.user_id)
      ? `<button type="button" class="fm-name fm-name-link" data-uid="${esc(item.user_id)}" onclick="fmOpenProfile(this)">${name}</button>`
      : `<span class="fm-name">${name}</span>`;
    return nameHtml + tag;
  }
  // Only photos from our own storage are shown (the server also refuses others).
  const PHOTO_BASE = String(window.RM_ENV.url || '').replace(/\/$/, '') + '/storage/v1/object/public/images/forum/';
  const ownPhoto = (u) => typeof u === 'string' && u.indexOf(PHOTO_BASE) === 0 && !/["'<>\s]/.test(u);
  function commentHtml(c, postId) {
    const mine = st.myComments.has(c.id);
    return `<div class="fm-cm${c.parent_id ? ' fm-cm-reply' : ''}" id="fmc-${c.id}">
      ${avatar(c, c.parent_id ? 26 : 30)}
      <div class="fm-cm-body">
        <div class="fm-cm-bubble">
          <div class="fm-cm-head">${author(c)}${mine ? '<span class="fm-you">You</span>' : ''}</div>
          <div class="fm-cm-text">${esc(c.content)}</div>
        </div>
        <div class="fm-cm-meta">${ago(c.created_at)}
          <button type="button" onclick="fmReply(${postId},${c.parent_id || c.id},${c.id})">Reply</button>
          <button type="button" onclick="fmMenu('comment',${c.id})" aria-label="More"><i class="fas fa-ellipsis"></i></button>
        </div>
      </div>
    </div>`;
  }
  function postHtml(p) {
    const cms = st.comments[p.id] || [];
    const tops = cms.filter(c => !c.parent_id);
    const kids = {}; cms.filter(c => c.parent_id).forEach(c => { (kids[c.parent_id] = kids[c.parent_id] || []).push(c); });
    const liked = st.myLikes.has(p.id), nl = st.likes[p.id] || 0, mine = st.myPosts.has(p.id);
    const open = st.open.has(p.id);
    const reply = st.replyTo[p.id];
    return `<article class="fm-card fm-post" id="fmp-${p.id}">
      <div class="fm-post-head">
        ${avatar(p, 42)}
        <div class="fm-post-who">
          <div class="fm-post-name">${author(p)}${mine ? '<span class="fm-you">You</span>' : ''}</div>
          <div class="fm-post-time">${ago(p.created_at)}</div>
        </div>
        <button type="button" class="fm-icon-btn" onclick="fmMenu('post',${p.id})" aria-label="More"><i class="fas fa-ellipsis"></i></button>
      </div>
      ${p.subject ? `<div class="fm-post-subject">${esc(p.subject)}</div>` : ''}
      <div class="fm-post-text">${esc(p.content)}</div>
      ${ownPhoto(p.image_url) ? `<img class="fm-post-img" src="${esc(p.image_url)}" alt="" loading="lazy" onerror="this.remove()">` : ''}
      <div class="fm-post-actions">
        <button type="button" class="fm-act${liked ? ' liked' : ''}" onclick="fmLike(${p.id})"><i class="${liked ? 'fas' : 'far'} fa-heart"></i> ${nl || ''} <span>Like</span></button>
        <button type="button" class="fm-act" onclick="fmToggleComments(${p.id})"><i class="far fa-comment"></i> ${cms.length || ''} <span>Comment${cms.length === 1 ? '' : 's'}</span></button>
      </div>
      ${open ? `<div class="fm-comments">
        ${tops.map(c => commentHtml(c, p.id) + (kids[c.id] || []).map(k => commentHtml(k, p.id)).join('')).join('') || '<div class="fm-cm-none">No comments yet.</div>'}
        <div class="fm-cm-compose">
          ${reply ? `<div class="fm-replying">Replying to <strong>${esc(reply.name)}</strong> <button type="button" onclick="fmReply(${p.id},null)">Cancel</button></div>` : ''}
          <div class="fm-cm-row">
            <textarea class="fm-cm-input" id="fmci-${p.id}" rows="1" maxlength="2000" placeholder="${anonOn() ? 'Comment anonymously…' : 'Write a comment…'}"></textarea>
            <button type="button" class="fm-cm-send" onclick="fmSendComment(${p.id})" aria-label="Send"><i class="fas fa-paper-plane"></i></button>
          </div>
        </div>
      </div>` : ''}
    </article>`;
  }
  function render() {
    const box = document.getElementById('fmFeed');
    if (!box) return;
    // Keep what the member is typing in open comment boxes across a re-render.
    const drafts = {};
    box.querySelectorAll('.fm-cm-input').forEach(t => { if (t.value) drafts[t.id] = t.value; });
    const focused = document.activeElement && document.activeElement.id;
    box.innerHTML = st.posts.length ? st.posts.map(postHtml).join('')
      : '<div class="fm-empty"><i class="fas fa-bullhorn"></i><div>No discussions yet.</div><div class="fm-empty-sub">Start the first one above.</div></div>';
    Object.keys(drafts).forEach(id => { const t = document.getElementById(id); if (t) t.value = drafts[id]; });
    if (focused && /^fmci-/.test(focused)) { const t = document.getElementById(focused); if (t) t.focus(); }
  }
  function renderError() {
    const box = document.getElementById('fmFeed');
    if (box) box.innerHTML = '<div class="fm-empty"><i class="fas fa-triangle-exclamation"></i><div>Could not load the Forum.</div><button type="button" class="fm-ghost-btn" onclick="fmReload()">Try again</button></div>';
  }

  // ── Composer ────────────────────────────────────────────────────────────
  async function ensureAlias() {
    if (st.alias) return st.alias;
    const { data, error } = await sb.rpc('forum_my_alias');
    if (!error && data) st.alias = data;
    return st.alias;
  }
  window.fmAnonChanged = async function () {
    const on = document.getElementById('fmAnon').checked;
    try { localStorage.setItem(ANON_KEY, on ? '1' : '0'); } catch (e) {}
    const note = document.getElementById('fmAnonNote');
    document.getElementById('fmComposer').classList.toggle('fm-anon-on', on);
    note.style.display = on ? '' : 'none';
    if (on) document.getElementById('fmAliasName').textContent = (await ensureAlias()) || 'your alias';
    document.querySelectorAll('.fm-cm-input').forEach(t => { t.placeholder = on ? 'Comment anonymously…' : 'Write a comment…'; });
  };
  function reencodePhoto(file, maxPx) {
    const max = maxPx || 1600;
    return new Promise((resolve) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const scale = Math.min(1, max / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale)), h = Math.max(1, Math.round(img.height * scale));
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        c.toBlob(b => resolve(b ? new File([b], 'photo.jpg', { type: 'image/jpeg' }) : null), 'image/jpeg', 0.85);
      };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
      img.src = url;
    });
  }
  window.fmPickPhoto = async function (ev) {
    const f = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    if (!f || !/^image\//.test(f.type)) return;
    // ALWAYS redraw the photo: a fresh JPEG carries no hidden data (GPS
    // location, camera, date) that could reveal an anonymous poster. If it
    // can't be redrawn, the photo is refused — the original file is never sent.
    st.photo = await reencodePhoto(f);
    if (!st.photo) { toast('That photo could not be used. Please choose another.', 'error'); return; }
    const img = document.getElementById('fmPhotoImg');
    img.src = URL.createObjectURL(st.photo);
    document.getElementById('fmPhotoPreview').style.display = '';
  };
  window.fmClearPhoto = function () {
    st.photo = null;
    document.getElementById('fmPhotoPreview').style.display = 'none';
    document.getElementById('fmPhotoImg').removeAttribute('src');
  };
  async function uploadPhoto(file) {
    // Random file name — never the account id, so an anonymous post's photo
    // link can't reveal who posted it.
    const id = (crypto.randomUUID ? crypto.randomUUID() : (Date.now() + '-' + Math.random().toString(36).slice(2)));
    const path = 'forum/' + id + '.jpg';
    const { error } = await sb.storage.from('images').upload(path, file, { contentType: file.type || 'image/jpeg', upsert: false });
    if (error) throw error;
    return sb.storage.from('images').getPublicUrl(path).data.publicUrl;
  }
  window.fmSubmitPost = async function () {
    if (st.posting) return;
    const subject = document.getElementById('fmSubject').value.trim();
    const text = document.getElementById('fmText').value.trim();
    const status = document.getElementById('fmStatus');
    if (!text) { status.textContent = 'Write something first.'; status.className = 'fm-status err'; return; }
    st.posting = true;
    const btn = document.getElementById('fmPostBtn');
    btn.disabled = true; status.textContent = 'Posting…'; status.className = 'fm-status';
    try {
      const url = st.photo ? await uploadPhoto(st.photo) : null;
      const { error } = await sb.rpc('forum_create_post', { p_subject: subject || null, p_content: text, p_image_url: url, p_anonymous: anonOn() });
      if (error) throw error;
      document.getElementById('fmSubject').value = '';
      document.getElementById('fmText').value = '';
      window.fmClearPhoto();
      status.textContent = ''; status.className = 'fm-status';
      await load();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (e) {
      console.warn('[Forum] post failed', e);
      status.textContent = friendlyError(e); status.className = 'fm-status err';
    } finally { st.posting = false; btn.disabled = false; }
  };

  // ── Likes & comments ────────────────────────────────────────────────────
  window.fmLike = async function (id) {
    const liked = st.myLikes.has(id);
    // Instant on screen; put back if the save fails.
    if (liked) { st.myLikes.delete(id); st.likes[id] = Math.max(0, (st.likes[id] || 1) - 1); }
    else { st.myLikes.add(id); st.likes[id] = (st.likes[id] || 0) + 1; }
    render();
    const q = liked ? sb.from('forum_likes').delete().eq('post_id', id).eq('user_id', st.me)
                    : sb.from('forum_likes').insert({ post_id: id, user_id: st.me });
    const { error } = await q;
    if (error) {
      if (liked) { st.myLikes.add(id); st.likes[id] = (st.likes[id] || 0) + 1; }
      else { st.myLikes.delete(id); st.likes[id] = Math.max(0, (st.likes[id] || 1) - 1); }
      render(); toast('Could not save your like.', 'error');
    }
  };
  window.fmToggleComments = function (id) {
    if (st.open.has(id)) st.open.delete(id); else st.open.add(id);
    render();
    if (st.open.has(id)) { const t = document.getElementById('fmci-' + id); if (t) t.focus({ preventScroll: true }); }
  };
  // Ids only in the handler; the name is looked up here (never pasted into onclick).
  window.fmReply = function (postId, parentId, commentId) {
    if (parentId == null) delete st.replyTo[postId];
    else { const c = find('comment', commentId); st.replyTo[postId] = { id: parentId, name: (c && c.user_name) || '' }; }
    st.open.add(postId);
    render();
    const t = document.getElementById('fmci-' + postId); if (t) t.focus();
  };
  window.fmSendComment = async function (postId) {
    const t = document.getElementById('fmci-' + postId);
    const text = t ? t.value.trim() : '';
    if (!text) return;
    const reply = st.replyTo[postId];
    t.disabled = true;
    try {
      const { error } = await sb.rpc('forum_add_comment', { p_post_id: postId, p_parent_id: reply ? reply.id : null, p_content: text, p_anonymous: anonOn() });
      if (error) throw error;
      // Clear by id: a live update may already have redrawn this box.
      const clear = () => { const x = document.getElementById('fmci-' + postId); if (x) x.value = ''; };
      clear();
      delete st.replyTo[postId];
      await load();
      clear();
    } catch (e) { console.warn('[Forum] comment failed', e); toast(friendlyError(e), 'error'); }
    finally { const t2 = document.getElementById('fmci-' + postId); if (t2) t2.disabled = false; }
  };

  // ── Menu: delete / report / block ───────────────────────────────────────
  function find(kind, id) {
    if (kind === 'post') return st.posts.find(p => p.id === id);
    for (const k in st.comments) { const c = st.comments[k].find(x => x.id === id); if (c) return c; }
    return null;
  }
  window.fmMenu = function (kind, id) {
    const item = find(kind, id); if (!item) return;
    const mine = kind === 'post' ? st.myPosts.has(id) : st.myComments.has(id);
    const noun = kind === 'post' ? 'post' : 'comment';
    const rows = mine
      ? [`<button type="button" class="danger" onclick="fmDelete('${kind}',${id})"><i class="fas fa-trash"></i> Delete ${noun}</button>`]
      : [
          `<button type="button" onclick="fmReport('${kind}',${id})"><i class="fas fa-flag"></i> Report ${noun}</button>`,
          `<button type="button" onclick="fmBlockItem('${kind}',${id})"><i class="fas fa-eye-slash"></i> Block ${noun}</button>`,
          `<button type="button" class="danger" onclick="fmBlockAuthor('${kind}',${id})"><i class="fas fa-ban"></i> ${item.is_anonymous ? 'Block this author' : 'Block user'}</button>`,
        ];
    document.getElementById('fmSheet').innerHTML = '<div class="fm-sheet-grip"></div>' + rows.join('')
      + '<button type="button" onclick="fmCloseSheet()"><i class="fas fa-xmark"></i> Cancel</button>';
    document.getElementById('fmSheetOv').classList.add('open');
    if (typeof rmLockPageScroll === 'function') rmLockPageScroll('fmSheet', '#fmSheet');
  };
  window.fmCloseSheet = function () {
    document.getElementById('fmSheetOv').classList.remove('open');
    if (typeof rmUnlockPageScroll === 'function') rmUnlockPageScroll('fmSheet');
  };
  async function confirmBox(title, message, ok) {
    if (typeof showConfirmDialog === 'function') return showConfirmDialog({ title, message, confirmText: ok });
    return true;
  }
  window.fmDelete = async function (kind, id) {
    window.fmCloseSheet();
    if (!(await confirmBox(kind === 'post' ? 'Delete this post?' : 'Delete this comment?', 'This cannot be undone.', 'Delete'))) return;
    const { data, error } = await sb.rpc('forum_delete', { p_kind: kind, p_id: id });
    if (error || !data) { toast('Could not delete. Please try again.', 'error'); return; }
    toast(kind === 'post' ? 'Post deleted.' : 'Comment deleted.', 'success');
    await load();
  };
  window.fmReport = function (kind, id) {
    window.fmCloseSheet();
    const item = find(kind, id); if (!item || !window.RMBR) return;
    RMBR.openReport({ type: kind, contentId: id, userId: item.user_id || null, userName: item.user_name || null });
  };
  window.fmBlockItem = async function (kind, id) {
    window.fmCloseSheet();
    const item = find(kind, id); if (!item || !window.RMBR) return;
    const ok = await RMBR.blockPost(kind, id, (item.user_name ? item.user_name + ' — ' : '') + String(item.subject || item.content || '').slice(0, 60));
    if (ok) await load();
  };
  window.fmBlockAuthor = async function (kind, id) {
    window.fmCloseSheet();
    const item = find(kind, id); if (!item) return;
    if (!item.is_anonymous && item.user_id && window.RMBR) {
      const ok = await RMBR.blockUser(item.user_id, item.user_name);   // the normal account block (with its own confirm)
      if (ok) await load();
      return;
    }
    if (!(await confirmBox('Block this author?', 'You won’t see anything “' + (item.user_name || 'this author') + '” posts in the Forum. You can undo this in Settings.', 'Block'))) return;
    const { error } = await sb.rpc('forum_block_author', { p_kind: kind, p_id: id });
    if (error) { toast('Could not block. Please try again.', 'error'); return; }
    toast('Author blocked. You won’t see their posts.', 'success');
    await load();
  };

  window.fmOpenProfile = function (el) {
    const uid = el && el.getAttribute('data-uid');
    if (!uid || !/^[0-9a-f-]{36}$/i.test(uid)) return;
    location.href = 'dashboard.html?user_id=' + encodeURIComponent(uid);
  };
  window.fmReload = load;

  // ── Live updates: anyone's new post / comment / like shows up here ──────
  let _t = null;
  function soon() { clearTimeout(_t); _t = setTimeout(load, 400); }
  function subscribe() {
    try {
      sb.channel('forum-live')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'forum_posts' }, soon)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'forum_comments' }, soon)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'forum_likes' }, soon)
        .subscribe();
    } catch (e) { console.warn('[Forum] live updates unavailable', e); }
  }
  // A block made here or on another page/device changes what the server shows.
  document.addEventListener('rmbr:changed', soon);

  async function init() {
    const { data } = await sb.auth.getUser();
    st.me = data && data.user ? data.user.id : null;
    if (!st.me) return;   // auth-guard sends signed-out visitors away
    const cb = document.getElementById('fmAnon');
    if (cb) { cb.checked = anonOn(); if (cb.checked) window.fmAnonChanged(); }
    await load();
    subscribe();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();

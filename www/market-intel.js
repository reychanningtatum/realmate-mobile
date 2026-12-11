/* market-intel.js — Home › Market Insights (2026-12-12, user picked A + B + C).
 *
 * Display only. Built from the posts Home already loaded and filtered (visible to
 * this viewer, not sold, owner not deactivated / hidden / blocked). Every post
 * detail (area, unit type, price, budget) comes from the shared engine
 * (RM_MATCH.parseListing, on l._p) — no second parser here.
 *
 *  A. Market pulse  — active posts by property type (donut) + new posts per week,
 *                     listings vs requirements (stacked bars, last 8 weeks).
 *  B. Asking prices — average asking price of listings and average buyer budget,
 *                     by area + unit type; movement = posts of the last 30 days vs
 *                     older ones, only when each side has 2+ prices.
 *  C. Supply vs demand — listings vs requirements by area, and the area + unit
 *                     pairs where buyers (or sellers) outnumber the other side.
 *
 * Prices are ASKING prices and budgets from member posts, not sold prices.
 */
(function (global) {
  'use strict';

  var DAY = 864e5, WEEK = 7 * DAY;
  var REQ = { 'WILLING TO BUY': 'sale', 'WILLING TO LEASE': 'lease' };
  var LST = { 'FOR SALE': 'sale', 'FOR LEASE': 'lease', 'FOR RENT': 'lease' };
  var WEEKS = 8, RECENT = 30 * DAY, MIN_PRICES = 2;

  // Property-type groups for the donut (order = legend order when counts tie).
  var GROUPS = [
    { key: 'Condo', color: '#2563eb', test: /^(studio|\d+ bedrooms?|penthouse)$/i },
    { key: 'Office', color: '#7c3aed', test: /^office/i },
    { key: 'House', color: '#0d9488', test: /^(house and lot|townhouse)$/i },
    { key: 'Lot', color: '#ea580c', test: /lot$|^island$/i },
    { key: 'Commercial', color: '#db2777', test: /^(commercial space|building)$/i }
  ];
  var OTHER = { key: 'Other', color: '#94a3b8' };
  var NONE = { key: 'Type not stated', color: '#cbd5e1' };

  function cat(l) { return String((l && l.category) || '').toUpperCase().trim(); }
  function side(l) { var c = cat(l); return REQ[c] ? 'req' : (LST[c] ? 'lst' : ''); }
  function deal(l) { var c = cat(l); return REQ[c] || LST[c] || ''; }
  function unitType(l) { var p = l._p; return (p && p.unitTypes && p.unitTypes[0]) ? String(p.unitTypes[0]) : ''; }
  function area(l) { var p = l._p; return (p && p.locations && p.locations[0]) ? String(p.locations[0]) : ''; }
  function group(t) {
    if (!t) return NONE;
    for (var i = 0; i < GROUPS.length; i++) if (GROUPS[i].test.test(t)) return GROUPS[i];
    return OTHER;
  }
  // A listing's asking price, or a requirement's budget (its upper end).
  function amount(l) {
    var p = l._p; if (!p) return 0;
    var v = side(l) === 'req' ? ((p.budget && p.budget.max) || p.price) : p.price;
    v = Number(v);
    return v > 0 && isFinite(v) ? v : 0;
  }
  function time(l) { var t = new Date(l.created_at).getTime(); return isFinite(t) ? t : 0; }
  function avg(a) { return a.length ? a.reduce(function (s, v) { return s + v; }, 0) / a.length : 0; }

  function compute(rows, now) {
    now = now || Date.now();
    var posts = (rows || []).filter(function (l) { return side(l); });

    // A1. By property type.
    var byType = {};
    posts.forEach(function (l) {
      var g = group(unitType(l));
      (byType[g.key] = byType[g.key] || { key: g.key, color: g.color, n: 0 }).n++;
    });
    var order = GROUPS.concat([OTHER, NONE]).map(function (g) { return g.key; });
    var types = Object.keys(byType).map(function (k) { return byType[k]; }).sort(function (a, b) {
      if ((a.key === NONE.key) !== (b.key === NONE.key)) return a.key === NONE.key ? 1 : -1;
      return b.n - a.n || order.indexOf(a.key) - order.indexOf(b.key);
    });

    // A2. New posts per week (oldest first; the last bucket ends now).
    var weeks = [];
    for (var i = WEEKS - 1; i >= 0; i--) weeks.push({ start: now - (i + 1) * WEEK, end: now - i * WEEK, lst: 0, req: 0 });
    posts.forEach(function (l) {
      var t = time(l);
      for (var j = 0; j < weeks.length; j++) {
        if (t >= weeks[j].start && t < weeks[j].end) { weeks[j][side(l)]++; break; }
      }
    });

    // B. Prices by area + unit type + sale/lease.
    var pb = {};
    posts.forEach(function (l) {
      var a = area(l), t = unitType(l), v = amount(l);
      if (!a || !t || !v) return;
      var key = (a + '|' + t + '|' + deal(l)).toLowerCase();
      var b = pb[key] = pb[key] || { area: a, type: t, deal: deal(l), ask: [], askNew: [], askOld: [], bud: [] };
      if (side(l) === 'lst') {
        b.ask.push(v);
        (now - time(l) < RECENT ? b.askNew : b.askOld).push(v);
      } else b.bud.push(v);
    });
    var prices = Object.keys(pb).map(function (k) {
      var b = pb[k];
      var change = (b.askNew.length >= MIN_PRICES && b.askOld.length >= MIN_PRICES)
        ? Math.round((avg(b.askNew) - avg(b.askOld)) / avg(b.askOld) * 1000) / 10 : null;
      return {
        area: b.area, type: b.type, deal: b.deal,
        ask: b.ask.length ? { avg: avg(b.ask), n: b.ask.length, min: Math.min.apply(null, b.ask), max: Math.max.apply(null, b.ask) } : null,
        bud: b.bud.length ? { avg: avg(b.bud), n: b.bud.length } : null,
        n: b.ask.length + b.bud.length,
        change: change
      };
    }).filter(function (r) { return r.n >= MIN_PRICES; })
      .sort(function (a, b) { return b.n - a.n || (b.ask ? b.ask.n : 0) - (a.ask ? a.ask.n : 0) || a.area.localeCompare(b.area); })
      .slice(0, 5);

    // C1. By area.
    var ba = {};
    posts.forEach(function (l) {
      var a = area(l); if (!a) return;
      var r = ba[a.toLowerCase()] = ba[a.toLowerCase()] || { area: a, lst: 0, req: 0 };
      r[side(l)]++;
    });
    var areas = Object.keys(ba).map(function (k) { return ba[k]; })
      .sort(function (a, b) { return (b.lst + b.req) - (a.lst + a.req) || a.area.localeCompare(b.area); })
      .slice(0, 6);

    // C2. Where one side outnumbers the other (area + unit type, 2+ posts).
    var bh = {};
    posts.forEach(function (l) {
      var a = area(l), t = unitType(l); if (!a || !t) return;
      var key = (a + '|' + t).toLowerCase();
      var r = bh[key] = bh[key] || { area: a, type: t, lst: 0, req: 0 };
      r[side(l)]++;
    });
    var hot = Object.keys(bh).map(function (k) { return bh[k]; })
      .filter(function (r) { return r.lst + r.req >= 2 && r.lst !== r.req; })
      .map(function (r) { r.lead = r.req > r.lst ? 'buyers' : 'sellers'; return r; })
      .sort(function (a, b) {
        return Math.abs(b.req - b.lst) - Math.abs(a.req - a.lst) || (b.lst + b.req) - (a.lst + a.req) || a.area.localeCompare(b.area);
      })
      .slice(0, 3);

    return { total: posts.length, types: types, weeks: weeks, prices: prices, areas: areas, hot: hot };
  }

  // ── Rendering (h = { esc, peso } from Home) ──
  var GREEN = '#18a94f', AMBER = '#f59e0b';

  function donut(types, total, esc) {
    var r = 15.9155, off = 0, segs = '';
    types.forEach(function (t) {
      var pct = total ? t.n / total * 100 : 0;
      // 0.6 gap between slices when there is more than one.
      var len = types.length > 1 ? Math.max(pct - 0.6, 0.01) : pct;
      segs += '<circle cx="21" cy="21" r="' + r + '" fill="none" stroke="' + t.color + '" stroke-width="6"'
        + ' stroke-dasharray="' + len.toFixed(2) + ' ' + (100 - len).toFixed(2) + '" stroke-dashoffset="' + (25 - off).toFixed(2) + '"/>';
      off += pct;
    });
    var label = types.map(function (t) { return t.key + ' ' + t.n; }).join(', ');
    return '<svg class="hd-mi-donut" viewBox="0 0 42 42" role="img" aria-label="' + esc('Active posts by property type: ' + label) + '">'
      + '<circle cx="21" cy="21" r="' + r + '" fill="none" stroke="var(--hd-line)" stroke-width="6"/>' + segs
      + '<text x="21" y="21" text-anchor="middle" class="hd-mi-donut-n">' + total + '</text>'
      + '<text x="21" y="26.5" text-anchor="middle" class="hd-mi-donut-l">posts</text></svg>';
  }

  function bars(weeks, esc) {
    var W = 320, H = 120, top = 14, base = 96, gap = 10;
    var bw = (W - gap * (weeks.length + 1)) / weeks.length;
    var max = Math.max(1, Math.max.apply(null, weeks.map(function (w) { return w.lst + w.req; })));
    var fmt = function (t) { return new Date(t).toLocaleDateString('en-PH', { month: 'short', day: 'numeric' }); };
    var out = '';
    weeks.forEach(function (w, i) {
      var x = gap + i * (bw + gap), hl = (base - top) * w.lst / max, hr = (base - top) * w.req / max;
      if (w.lst) out += '<rect x="' + x.toFixed(1) + '" y="' + (base - hl).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + hl.toFixed(1) + '" rx="3" fill="' + GREEN + '"/>';
      if (w.req) out += '<rect x="' + x.toFixed(1) + '" y="' + (base - hl - hr - (w.lst ? 1.5 : 0)).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + hr.toFixed(1) + '" rx="3" fill="' + AMBER + '"/>';
      var n = w.lst + w.req;
      out += '<text x="' + (x + bw / 2).toFixed(1) + '" y="' + (base - hl - hr - (w.lst && w.req ? 1.5 : 0) - 3).toFixed(1) + '" text-anchor="middle" class="hd-mi-bar-n">' + (n || '') + '</text>';
      if (i % 2 === 1 || weeks.length <= 4) out += '<text x="' + (x + bw / 2).toFixed(1) + '" y="' + (base + 14) + '" text-anchor="middle" class="hd-mi-axis">' + esc(fmt(w.start + DAY)) + '</text>';
    });
    var label = weeks.map(function (w) { return fmt(w.start + DAY) + ': ' + w.lst + ' listings, ' + w.req + ' requirements'; }).join('; ');
    return '<svg class="hd-mi-bars" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc('New posts per week. ' + label) + '">'
      + '<line x1="0" y1="' + base + '" x2="' + W + '" y2="' + base + '" stroke="var(--hd-line)"/>' + out + '</svg>';
  }

  function legend() {
    return '<div class="hd-mi-key"><span><i style="background:' + GREEN + '"></i>Listings</span><span><i style="background:' + AMBER + '"></i>Requirements</span></div>';
  }

  function cardPulse(s, h) {
    if (!s.total) return '<article class="hd-mi-card"><h3>Market pulse</h3><p class="hd-mi-none">No active posts yet.</p></article>';
    var rows = s.types.map(function (t) {
      return '<li><i style="background:' + t.color + '"></i><span>' + h.esc(t.key) + '</span><b>' + Math.round(t.n / s.total * 100) + '%</b></li>';
    }).join('');
    var week = s.weeks[s.weeks.length - 1];
    return '<article class="hd-mi-card">'
      + '<h3>Market pulse</h3><p class="hd-mi-sub">' + s.total + ' active posts by property type</p>'
      + '<div class="hd-mi-pulse">' + donut(s.types, s.total, h.esc) + '<ul class="hd-mi-types">' + rows + '</ul></div>'
      + '<div class="hd-mi-split"><div class="hd-mi-row-head"><b>New posts per week</b><span>This week: ' + (week.lst + week.req) + '</span></div>'
      + legend() + bars(s.weeks, h.esc) + '</div></article>';
  }

  function cardPrices(s, h) {
    var body;
    if (!s.prices.length) {
      body = '<p class="hd-mi-none">Prices show here once 2 or more posts name the same area and unit type.</p>';
    } else {
      body = '<ul class="hd-mi-prices">' + s.prices.map(function (r) {
        var per = r.deal === 'lease' ? ' / mo' : '';
        var chg = r.change == null ? ''
          : '<span class="hd-mi-chg ' + (r.change > 0 ? 'up' : r.change < 0 ? 'down' : 'flat') + '">'
            + (r.change > 0 ? '▲ ' : r.change < 0 ? '▼ ' : '') + Math.abs(r.change) + '%</span>';
        var ask = r.ask
          ? '<b>' + h.esc(h.peso(r.ask.avg) + per) + '</b>' + chg
            + (r.ask.n > 1 && r.ask.max > r.ask.min ? '<em>' + h.esc(h.peso(r.ask.min) + '–' + h.peso(r.ask.max)) + '</em>' : '')
          : '<b class="hd-mi-dim">No listings yet</b>';
        var bud = r.bud ? '<em class="hd-mi-bud">Buyers ' + h.esc(h.peso(r.bud.avg) + per) + '</em>' : '';
        var counts = [r.ask ? r.ask.n + (r.ask.n === 1 ? ' listing' : ' listings') : '', r.bud ? r.bud.n + (r.bud.n === 1 ? ' requirement' : ' requirements') : '']
          .filter(Boolean).join(' · ');
        return '<li><div class="hd-mi-p-l"><b>' + h.esc(r.area) + ' · ' + h.esc(r.type) + '</b>'
          + '<span>' + (r.deal === 'lease' ? 'Lease' : 'Sale') + ' · ' + counts + '</span></div>'
          + '<div class="hd-mi-p-r">' + ask + bud + '</div></li>';
      }).join('') + '</ul>';
    }
    return '<article class="hd-mi-card"><h3>Asking prices</h3>'
      + '<p class="hd-mi-sub">Average asking price and buyer budget by area and unit</p>' + body
      + '<p class="hd-mi-foot">From member posts, not sold prices. ▲▼ = last 30 days vs older posts.</p></article>';
  }

  function cardDemand(s, h) {
    if (!s.areas.length) return '<article class="hd-mi-card"><h3>Supply vs demand</h3><p class="hd-mi-none">No areas named in posts yet.</p></article>';
    var max = Math.max.apply(null, s.areas.map(function (a) { return Math.max(a.lst, a.req); })) || 1;
    var rows = s.areas.map(function (a) {
      return '<div class="hd-mi-dv" role="img" aria-label="' + h.esc(a.area + ': ' + a.lst + ' listings, ' + a.req + ' requirements') + '">'
        + '<div class="hd-mi-dv-l"><span>' + (a.lst || '') + '</span><i style="width:' + (a.lst / max * 100).toFixed(1) + '%"></i></div>'
        + '<div class="hd-mi-dv-c">' + h.esc(a.area) + '</div>'
        + '<div class="hd-mi-dv-r"><i style="width:' + (a.req / max * 100).toFixed(1) + '%"></i><span>' + (a.req || '') + '</span></div></div>';
    }).join('');
    var hot = s.hot.length ? '<div class="hd-mi-split"><div class="hd-mi-row-head"><b>Hot right now</b></div><ul class="hd-mi-hot">'
      + s.hot.map(function (r) {
        return '<li><div><b>' + h.esc(r.area) + ' · ' + h.esc(r.type) + '</b><span>' + r.req + (r.req === 1 ? ' requirement' : ' requirements') + ' · ' + r.lst + (r.lst === 1 ? ' listing' : ' listings') + '</span></div>'
          + '<em class="hd-mi-lead ' + r.lead + '">More ' + r.lead + '</em></li>';
      }).join('') + '</ul></div>' : '';
    return '<article class="hd-mi-card"><h3>Supply vs demand</h3><p class="hd-mi-sub">Listings vs requirements by area</p>'
      + legend() + '<div class="hd-mi-dvs">' + rows + '</div>' + hot + '</article>';
  }

  function render(el, s, h) {
    if (!el) return;
    el.innerHTML = cardPulse(s, h) + cardPrices(s, h) + cardDemand(s, h);
  }

  global.RMMarketIntel = { compute: compute, render: render, group: function (t) { return group(t).key; } };
})(typeof window !== 'undefined' ? window : globalThis);

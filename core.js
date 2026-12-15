// Pure logic: CSV parsing, Letterboxd library, taste profile, scoring, moods.
// No DOM and no network here, so it can be tested in Node.
(function (root) {
  const GENRES = {
    28: 'Action', 12: 'Adventure', 16: 'Animation', 35: 'Comedy', 80: 'Crime',
    99: 'Documentary', 18: 'Drama', 10751: 'Family', 14: 'Fantasy', 36: 'History',
    27: 'Horror', 10402: 'Music', 9648: 'Mystery', 10749: 'Romance', 878: 'Sci-Fi',
    53: 'Thriller', 10752: 'War', 37: 'Western', 10770: 'TV movie'
  };

  // Each mood is a set of filters. g = any of these genres, ng = none of these,
  // vc = [min, max] vote count (a rough popularity proxy), rt = [min, max] runtime.
  const MOODS = [
    { id: 'any', name: 'Anything good', ng: [99] },
    // Indie = made or released by an arthouse/indie studio (see INDIE_STUDIOS), not a vote count.
    { id: 'indie', name: 'Small indie', co: true, ng: [16, 10751, 10752, 99], vc: [30, null] },
    { id: 'action', name: 'Brainless action', g: [28], ng: [99, 36], vc: [400, null], rt: [null, 130] },
    { id: 'comfort', name: 'Comfort watch', g: [35, 10749, 10751, 16], ng: [27, 53, 10752, 80] },
    { id: 'tense', name: 'Edge of my seat', g: [53, 80, 9648], ng: [16, 10751] },
    { id: 'scary', name: 'Scare me', g: [27] },
    { id: 'mind', name: 'Mind-bender', g: [878, 9648], ng: [16, 10751] },
    { id: 'epic', name: 'Big and epic', g: [12, 14, 878, 36, 10752], rt: [125, null], vc: [800, null] },
    { id: 'acclaimed', name: 'Acclaimed', vmin: 7.5, vc: [1500, null] },
    { id: 'short', name: 'Under 95 minutes', rt: [null, 95] },
    { id: 'doc', name: 'Documentary', g: [99] }
  ];

  // The services Mike has or rotates through, matched against TMDB's UK provider names.
  const SERVICES = [
    { id: 'iplayer', name: 'iPlayer', re: /iplayer/i, on: true },
    { id: 'apple', name: 'Apple TV', re: /^apple tv( ?\+| plus)?$/i, on: true },
    { id: 'disney', name: 'Disney+', re: /^disney ?(\+|plus)/i, on: true },
    { id: 'prime', name: 'Prime Video', re: /^amazon prime video/i, on: true },
    { id: 'netflix', name: 'Netflix', re: /^netflix/i, on: false },
    { id: 'paramount', name: 'Paramount+', re: /^paramount ?(\+|plus)/i, on: false },
    { id: 'mubi', name: 'MUBI', re: /^mubi/i, on: false },
    { id: 'hbo', name: 'HBO Max', re: /^(hbo )?max$|^hbo max/i, on: false },
    { id: 'channel4', name: 'Channel 4', re: /^channel 4/i, on: false },
    { id: 'itvx', name: 'ITVX', re: /^itvx/i, on: false }
  ];

  // TMDB company ids for indie and arthouse studios and distributors.
  const INDIE_STUDIOS = [
    41077, 293354, // A24 (US, UK)
    90733,         // Neon
    6705,          // Film4
    7281,          // BFI
    288,           // BBC Film
    204957,        // MUBI
    43, 127929,    // (Fox) Searchlight
    10146,         // Focus Features
    58,            // Sony Pictures Classics
    13184,         // Annapurna Pictures
    307,           // IFC Films
    1030,          // Magnolia Pictures
    3353,          // Element Pictures
    20277,         // Protagonist Pictures
    12180,         // Warp Films
    1422,          // Killer Films
    4748,          // Oscilloscope
    911,           // Roadside Attractions
    167986,        // Bleecker Street
    11486, 52005   // Picturehouse
  ];

  // Films Mike named as the kind of indie he likes. Their directors and similar
  // films get a boost in the indie mood.
  const INDIE_SEEDS = [443463, 502422, 398181]; // Leave No Trace, Thunder Road, You Were Never Really Here

  function parseCSV(text) {
    const rows = []; let row = []; let cell = ''; let q = false;
    text = text.replace(/^﻿/, '');
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
        else cell += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(cell); rows.push(row); row = []; cell = '';
      } else cell += c;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows.filter(r => r.length > 1 || r[0] !== '');
  }

  function csvObjects(text) {
    if (!text) return [];
    const rows = parseCSV(text);
    const h = rows.findIndex(r => r.includes('Name') && r.includes('Year'));
    if (h < 0) return [];
    const head = rows[h];
    return rows.slice(h + 1).map(r => Object.fromEntries(head.map((k, i) => [k, r[i] ?? ''])));
  }

  // Find a CSV in the export by its path, ignoring deleted/ and orphaned/ copies.
  function pickFile(files, want) {
    const names = Object.keys(files).filter(n => !/(^|\/)(deleted|orphaned)\//.test(n));
    const hit = names.find(n => n === want || n.endsWith('/' + want));
    if (!hit) return null;
    if (!want.includes('/') && /(^|\/)(likes|lists)\//.test(hit)) {
      const top = names.find(n => n.split('/').pop() === want && !/(likes|lists)\//.test(n));
      return top ? files[top] : null;
    }
    return files[hit];
  }

  function buildLibrary(files) {
    const byKey = new Map();
    const add = r => {
      const year = parseInt(r.Year, 10) || null;
      const k = r.Name.toLowerCase().trim() + '|' + (year || '');
      let f = byKey.get(k);
      if (!f) {
        f = { name: r.Name, year, watched: false, watchlist: false, rating: null, liked: false, rewatch: 0, logs: 0, last: null, id: null };
        byKey.set(k, f);
      }
      return f;
    };
    const later = (a, b) => (!a || (b && b > a)) ? b : a;
    for (const r of csvObjects(pickFile(files, 'watched.csv'))) { const f = add(r); f.watched = true; f.last = later(f.last, r.Date); }
    for (const r of csvObjects(pickFile(files, 'ratings.csv'))) { const f = add(r); f.watched = true; if (r.Rating) f.rating = +r.Rating; }
    for (const r of csvObjects(pickFile(files, 'diary.csv'))) {
      const f = add(r); f.watched = true; f.logs++;
      if (r.Rewatch === 'Yes') f.rewatch++;
      f.last = later(f.last, r['Watched Date'] || r.Date);
      if (r.Rating && f.rating == null) f.rating = +r.Rating;
    }
    for (const r of csvObjects(pickFile(files, 'likes/films.csv'))) { const f = add(r); f.liked = true; f.watched = true; }
    for (const r of csvObjects(pickFile(files, 'watchlist.csv'))) { const f = add(r); if (!f.watched) f.watchlist = true; }
    return [...byKey.values()];
  }

  // How much a watched film says "more like this". Unrated films still count as a mild yes,
  // since most of Mike's unrated history is films he chose to watch.
  function weight(f, today) {
    let w = f.rating != null ? (f.rating - 2.5) / 1.5 : 0.4;
    if (f.liked) w += 0.8;
    w += Math.min(f.rewatch, 3) * 0.3;
    if (w > 0 && f.last && today && (today - Date.parse(f.last)) / 864e5 < 730) w *= 1.15;
    return w;
  }

  function normalise(m) {
    const max = Math.max(0, ...Object.values(m));
    if (max > 0) for (const k in m) m[k] = m[k] / max;
    return m;
  }

  // details[id] = { t, y, g:[genre], k:[keyword], d:[director], c:[cast], recs:[id] }
  function buildProfile(lib, details, today) {
    const G = {}, GC = {}, K = {}, KC = {}, P = {}, PC = {}, R = {}, RS = {}, Y = {};
    const seen = new Set(), seenT = new Set();
    for (const f of lib) {
      // Title+year backup, so a film that failed to match to TMDB still counts as seen.
      if (f.watched) seenT.add(normTitle(f.name) + '|' + (f.year || ''));
      if (!f.watched || !f.id) continue;
      seen.add(f.id);
      const d = details[f.id];
      if (!d) continue;
      const w = weight(f, today);
      if (d.y) Y[d.y] = (Y[d.y] || 0) + 1;
      for (const g of d.g) { G[g] = (G[g] || 0) + w; GC[g] = (GC[g] || 0) + 1; }
      for (const k of d.k) { K[k] = (K[k] || 0) + w; KC[k] = (KC[k] || 0) + 1; }
      for (const p of d.d) { P[p] = (P[p] || 0) + w; PC[p] = (PC[p] || 0) + 1; }
      for (const p of d.c) { P[p] = (P[p] || 0) + w * 0.5; PC[p] = (PC[p] || 0) + 1; }
      if (w > 0) d.recs.forEach((r, i) => {
        const s = w * (1 - i / 40);
        R[r] = (R[r] || 0) + s;
        if (!RS[r] || RS[r][1] < s) RS[r] = [f.id, s];
      });
    }
    // Genre taste: how much more he likes a genre than his average film, plus a smaller
    // pull for how often he watches it. Without the first part Drama wins every time.
    const all = Object.keys(G), avgAll = all.reduce((s, g) => s + G[g], 0) / Math.max(1, all.reduce((s, g) => s + GC[g], 0));
    const maxC = Math.max(1, ...Object.values(GC));
    for (const g of all) G[g] = (G[g] / GC[g] - avgAll) + 0.4 * Math.log1p(GC[g]) / Math.log1p(maxC);
    for (const k in K) if (KC[k] < 2) delete K[k];
    for (const p in P) if (PC[p] < 2) delete P[p];
    // Era taste: how many of his films came out within 5 years of a given year.
    const E = {};
    for (let y = 1900; y <= 2040; y++) { let n = 0; for (let d = -5; d <= 5; d++) n += Y[y + d] || 0; E[y] = n; }
    return { E: normalise(E), G: normalise(G), GC, K: normalise(K), P: normalise(P), PC, R: normalise(R), RS, seen, seenT };
  }

  // c = { id, g, v, vc, k?, p? }. Returns 0..1-ish plus the parts, for the reason line.
  function score(c, pr) {
    const gf = c.g && c.g.length ? c.g.reduce((s, g) => s + (pr.G[g] || 0), 0) / c.g.length : 0;
    const rf = pr.R[c.id] || 0;
    let kf = 0;
    if (c.k) kf = Math.min(1, c.k.reduce((s, k) => s + Math.max(0, pr.K[k] || 0), 0) / 2);
    let pf = 0, pTop = null;
    if (c.p) for (const p of c.p) { const v = pr.P[p] || 0; if (v > pf) { pf = v; pTop = p; } }
    const q = c.vc >= 50 ? Math.max(0, Math.min(1, (c.v - 5.5) / 2.5)) * Math.min(1, c.vc / 400) : 0.15;
    const ef = c.y && pr.E ? Math.sqrt(pr.E[c.y] || 0) : 0.5;
    const total = 0.17 * gf + 0.33 * rf + 0.14 * kf + 0.11 * pf + 0.13 * q + 0.12 * ef;
    return { total, ef, gf, rf, kf, pf, pTop, q };
  }

  // Does a candidate fit the filters we can check without fetching more data?
  function fits(c, f) {
    const mood = MOODS.find(m => m.id === f.mood) || MOODS[0];
    const want = f.genres.length ? f.genres : (mood.g || []);
    const ban = (mood.ng || []).filter(g => !f.genres.includes(g));
    const g = c.g || [];
    if (want.length && !g.some(x => want.includes(x))) return false;
    if (g.some(x => ban.includes(x) || x === 10770)) return false;
    if (c.y && ((f.yFrom && c.y < f.yFrom) || (f.yTo && c.y > f.yTo))) return false;
    if (c.vc != null && mood.vc) {
      if (mood.vc[0] != null && c.vc < mood.vc[0]) return false;
      if (mood.vc[1] != null && c.vc > mood.vc[1]) return false;
    }
    if (mood.vmin && c.v != null && c.v < mood.vmin) return false;
    if (f.minV && c.v != null && c.v < f.minV) return false;
    if (mood.co && c.co && !c.co.some(x => INDIE_STUDIOS.includes(x))) return false;
    if (c.rt) {
      const [lo, hi] = runtimeBounds(f);
      if (c.rt < Math.max(lo || 0, 70) || (hi && c.rt > hi)) return false;
    }
    return true;
  }

  function runtimeBounds(f) {
    const mood = MOODS.find(m => m.id === f.mood) || MOODS[0];
    let [lo, hi] = mood.rt || [null, null];
    if (f.maxRt && (!hi || f.maxRt < hi)) hi = f.maxRt;
    return [lo, hi];
  }

  // Weighted random choice among the best few, so the top film doesn't win every time.
  function weightedPick(list, n, rand) {
    rand = rand || Math.random;
    const pool = list.slice(0, 25).map(x => ({ x, w: Math.exp(x.s.total * 8) }));
    const out = [];
    while (out.length < n && pool.length) {
      const sum = pool.reduce((a, b) => a + b.w, 0);
      let r = rand() * sum, i = 0;
      while (i < pool.length - 1 && (r -= pool[i].w) > 0) i++;
      out.push(pool.splice(i, 1)[0].x);
    }
    return out;
  }

  const normTitle = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').replace(/^the /, '').trim();

  function bestMatch(f, results) {
    const want = normTitle(f.name);
    let best = null, bestScore = -1;
    for (const r of results) {
      const titles = [normTitle(r.title), normTitle(r.original_title)];
      let t = 0;
      if (titles.includes(want)) t = 3;
      else if (titles.some(x => x.startsWith(want + ' ') || want.startsWith(x + ' '))) t = 1.5;
      if (!t) continue;
      const y = parseInt((r.release_date || '').slice(0, 4), 10) || null;
      let yearFit;
      if (!f.year) yearFit = 1;
      else if (!y) yearFit = t === 3 ? 0.2 : -1;          // undated: only an exact title will do
      else yearFit = [2, 1.2, t === 3 ? 0.6 : -1][Math.abs(y - f.year)] ?? -1; // festival vs release year drift
      if (yearFit < 0) continue;
      const s = t + yearFit + Math.log10((r.vote_count || 0) + 1);
      if (s > bestScore) { bestScore = s; best = r.id; }
    }
    return best;
  }

  function isSeen(c, pr) {
    if (pr.seen.has(c.id)) return true;
    const t = normTitle(c.t);
    return [c.y, c.y - 1, c.y + 1, ''].some(y => pr.seenT.has(t + '|' + (y || '')));
  }

  // Merge two hidden-film maps. Each entry carries `at` (when it was last changed);
  // the newer one wins, and `del` marks an undo so it isn't brought back by another device.
  function mergeHidden(a, b, now) {
    const out = {};
    for (const id of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
      const x = (a || {})[id], y = (b || {})[id];
      const w = !x ? y : !y ? x : ((y.at || 0) > (x.at || 0) ? y : x);
      if (w.del && now - (w.at || 0) > 30 * 864e5) continue;      // old undo markers
      if (!w.del && w.until && w.until < now) continue;            // expired "not tonight"
      out[id] = w;
    }
    return out;
  }

  const api = { mergeHidden, INDIE_STUDIOS, INDIE_SEEDS, GENRES, normTitle, bestMatch, isSeen, MOODS, SERVICES, parseCSV, csvObjects, pickFile, buildLibrary, weight, buildProfile, score, fits, runtimeBounds, weightedPick };
  if (typeof module !== 'undefined') module.exports = api; else root.Core = api;
})(this);

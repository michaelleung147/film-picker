{
const C = window.Core;
const API = 'https://api.themoviedb.org/3';
const IMG = 'https://image.tmdb.org/t/p/';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const yearOf = d => d ? parseInt(d.slice(0, 4), 10) || null : null;
const DAY = 864e5;

// ---------- storage ----------
const store = {
  get(k, d) { try { const v = localStorage.getItem('fp.' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('fp.' + k, JSON.stringify(v)); return true; } catch (e) { console.warn('save failed', k, e); return false; } }
};
let settings = store.get('settings', {});
let lib = store.get('lib', []);
let details = store.get('details', {});
let recMeta = store.get('recMeta', {});
let names = store.get('names', {});
let cache = store.get('cache', {});
let providers = store.get('providers', null);
let profile = null;
let lastPicks = [];

const defaults = { token: '', services: C.SERVICES.filter(s => s.on).map(s => s.id), mood: 'any', genres: [], yFrom: null, yTo: null, maxRt: null, seen: 'unseen', src: { watchlist: true, similar: true, discover: true } };
settings = Object.assign({}, defaults, settings, { src: Object.assign({}, defaults.src, settings.src) });
const saveSettings = () => store.set('settings', settings);

// ---------- TMDB ----------
async function tmdb(path, params = {}) {
  const u = new URL(API + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
  for (let i = 0; i < 5; i++) {
    const r = await fetch(u, { headers: { Authorization: 'Bearer ' + settings.token, accept: 'application/json' } });
    if (r.status === 429) { await sleep(800 * (i + 1)); continue; }
    if (r.status === 401) throw new Error('TMDB rejected the token. Check it in Settings.');
    if (!r.ok) throw new Error('TMDB error ' + r.status);
    return r.json();
  }
  throw new Error('TMDB is rate limiting. Try again in a minute.');
}

async function runPool(items, n, fn, onTick) {
  let i = 0, done = 0;
  const out = new Array(items.length);
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) {
      const j = i++;
      try { out[j] = await fn(items[j]); } catch (e) { if (/token/.test(e.message)) throw e; console.warn(e); out[j] = null; }
      onTick && onTick(++done, items.length);
    }
  }));
  return out;
}

// Search with and without the year, then choose the result whose title, year and
// popularity fit best. Taking the first result alone picks obscure films too often.
async function matchFilm(f) {
  const tries = f.year ? [{ year: f.year }, {}] : [{}];
  const results = (await Promise.all(tries.map(p => tmdb('/search/movie', { query: f.name, include_adult: false, ...p }))))
    .flatMap(r => (r.results || []).slice(0, 10));
  return C.bestMatch(f, results);
}

function keepNames(list) { for (const x of list) names[x.id] = x.name; }

async function loadDetails(id) {
  const d = await tmdb('/movie/' + id, { append_to_response: 'keywords,credits,recommendations' });
  const dirs = (d.credits?.crew || []).filter(x => x.job === 'Director');
  const cast = (d.credits?.cast || []).slice(0, 4);
  keepNames(dirs); keepNames(cast);
  const recs = (d.recommendations?.results || []).filter(x => !x.adult);
  for (const x of recs) if (!recMeta[x.id]) recMeta[x.id] = [x.title, yearOf(x.release_date), x.genre_ids || [], +(x.vote_average || 0).toFixed(1), x.vote_count || 0, x.poster_path || ''];
  details[id] = {
    t: d.title, y: yearOf(d.release_date), g: (d.genres || []).map(x => x.id),
    k: (d.keywords?.keywords || []).slice(0, 20).map(x => x.id),
    d: dirs.map(x => x.id), c: cast.map(x => x.id), recs: recs.map(x => x.id),
    rt: d.runtime || null, v: +(d.vote_average || 0).toFixed(1), vc: d.vote_count || 0, po: d.poster_path || ''
  };
}

// ---------- import ----------
async function readExport(file) {
  const files = {};
  if (/\.zip$/i.test(file.name) || file.type.includes('zip')) {
    const z = fflate.unzipSync(new Uint8Array(await file.arrayBuffer()), { filter: f => /\.csv$/i.test(f.name) });
    for (const [n, d] of Object.entries(z)) files[n] = fflate.strFromU8(d);
  } else files[file.name] = await file.text();
  return files;
}

async function importExport(file) {
  const bar = $('#sync-bar'), msg = $('#sync-msg');
  const step = (t, done, total) => { msg.textContent = t; bar.style.width = total ? (100 * done / total).toFixed(1) + '%' : '0'; };
  $('#sync').hidden = false;
  try {
    const files = await readExport(file);
    const fresh = C.buildLibrary(files);
    if (!fresh.length) throw new Error('No films found. Upload the zip from Letterboxd, Settings, Data, Export your data.');
    const old = new Map(lib.map(f => [f.name.toLowerCase() + '|' + f.year, f.id]));
    for (const f of fresh) f.id = old.get(f.name.toLowerCase() + '|' + f.year) || null;
    const toMatch = fresh.filter(f => !f.id);
    await runPool(toMatch, 6, async f => { f.id = await matchFilm(f); }, (d, t) => step(`Matching your films to TMDB: ${d} of ${t}`, d, t));
    // Second, slower pass for any that failed on a network hiccup or rate limit.
    const retry = toMatch.filter(f => !f.id);
    if (retry.length) await runPool(retry, 2, async f => { f.id = await matchFilm(f); }, (d, t) => step(`Retrying ${t} films that didn't match first time: ${d} of ${t}`, d, t));
    const ids = [...new Set(fresh.filter(f => f.id && !details[f.id]).map(f => f.id))];
    await runPool(ids, 6, loadDetails, (d, t) => step(`Reading genres, directors and similar films: ${d} of ${t}`, d, t));
    const missing = ids.filter(id => !details[id]);
    if (missing.length) await runPool(missing, 2, loadDetails, (d, t) => step(`Retrying ${t} films: ${d} of ${t}`, d, t));
    lib = fresh; profile = null;
    const ok = store.set('lib', lib) && store.set('details', details) && store.set('recMeta', recMeta) && store.set('names', names);
    settings.syncedAt = new Date().toISOString(); saveSettings();
    step(ok ? 'Done.' : 'Done, but your browser would not save everything. It will work until you close the page.', 1, 1);
    setTimeout(() => { $('#sync').hidden = true; }, 1500);
    render();
  } catch (e) {
    step(e.message, 0, 0);
  }
}

// ---------- providers ----------
async function ensureProviders() {
  if (providers && Date.now() - providers.at < 7 * DAY) return;
  const r = await tmdb('/watch/providers/movie', { watch_region: 'GB' });
  providers = { at: Date.now(), list: (r.results || []).map(p => [p.provider_id, p.provider_name]) };
  store.set('providers', providers);
}
function serviceIds(ids) {
  const out = [];
  for (const s of C.SERVICES) if (ids.includes(s.id)) for (const [pid, n] of providers?.list || []) if (s.re.test(n)) out.push(pid);
  return out;
}
function providerName(pid) {
  const n = (providers?.list || []).find(p => p[0] === pid)?.[1] || '';
  return C.SERVICES.find(s => s.re.test(n))?.name || n;
}

// ---------- candidates ----------
async function candDetails(id) {
  const c = cache[id];
  if (c && Date.now() - c.at < 3 * DAY) return c;
  const d = await tmdb('/movie/' + id, { append_to_response: 'keywords,credits,watch/providers' });
  const gb = d['watch/providers']?.results?.GB || {};
  const streams = [...(gb.flatrate || []), ...(gb.free || []), ...(gb.ads || [])].map(x => x.provider_id);
  const dirs = (d.credits?.crew || []).filter(x => x.job === 'Director');
  const cast = (d.credits?.cast || []).slice(0, 4);
  keepNames(dirs); keepNames(cast);
  const out = cache[id] = {
    at: Date.now(), id, t: d.title, y: yearOf(d.release_date), g: (d.genres || []).map(x => x.id),
    k: (d.keywords?.keywords || []).slice(0, 20).map(x => x.id), d: dirs.map(x => x.id), p: [...dirs, ...cast].map(x => x.id),
    rt: d.runtime || null, v: +(d.vote_average || 0).toFixed(1), vc: d.vote_count || 0, po: d.poster_path || '',
    ov: (d.overview || '').slice(0, 400), streams, link: gb.link || ''
  };
  return out;
}
function trimCache() {
  const ids = Object.keys(cache).sort((a, b) => cache[b].at - cache[a].at);
  for (const id of ids.slice(500)) delete cache[id];
  store.set('cache', cache);
}

function getProfile() {
  if (!profile) profile = C.buildProfile(lib, details, Date.now());
  return profile;
}

async function discover(f, prov) {
  const mood = C.MOODS.find(m => m.id === f.mood) || C.MOODS[0];
  const want = f.genres.length ? f.genres : (mood.g || []);
  const ban = (mood.ng || []).filter(g => !f.genres.includes(g));
  const [lo, hi] = C.runtimeBounds(f);
  const base = {
    watch_region: 'GB', with_watch_providers: prov.join('|'), with_watch_monetization_types: 'flatrate|free|ads',
    with_genres: want.join('|'), without_genres: [...ban, 10770].join(','), include_adult: false,
    'primary_release_date.gte': f.yFrom ? f.yFrom + '-01-01' : '', 'primary_release_date.lte': f.yTo ? f.yTo + '-12-31' : '',
    'with_runtime.gte': Math.max(lo || 0, 70), 'with_runtime.lte': hi || '',
    'vote_count.gte': Math.max(mood.vc?.[0] ?? 0, 60), 'vote_count.lte': mood.vc?.[1] ?? '', 'vote_average.gte': mood.vmin ?? ''
  };
  const first = await tmdb('/discover/movie', { ...base, sort_by: 'popularity.desc', page: 1 });
  const pages = Math.min(first.total_pages || 1, 15);
  const extra = [2, 2 + Math.floor(Math.random() * Math.max(1, pages - 2))].filter((p, i, a) => p <= pages && a.indexOf(p) === i);
  const more = await Promise.all([
    ...extra.map(page => tmdb('/discover/movie', { ...base, sort_by: 'popularity.desc', page })),
    tmdb('/discover/movie', { ...base, sort_by: 'vote_average.desc', 'vote_count.gte': mood.vc?.[1] ? base['vote_count.gte'] : Math.max(base['vote_count.gte'], 1500), page: 1 })
  ]);
  return [first, ...more].flatMap(r => r.results || []).map(x => ({
    id: x.id, t: x.title, y: yearOf(x.release_date), g: x.genre_ids || [], v: x.vote_average, vc: x.vote_count, po: x.poster_path, src: 'discover'
  }));
}

async function pick() {
  const f = settings;
  const btn = $('#pick'), status = $('#status');
  btn.disabled = true; status.textContent = 'Thinking…';
  try {
    await ensureProviders();
    const prov = serviceIds(f.services);
    if (!prov.length) throw new Error('Tick at least one streaming service in Filters.');
    const pr = getProfile();
    const pool = new Map();
    const add = c => { if (!pool.has(c.id) && C.fits(c, f)) pool.set(c.id, c); };
    const shown = new Set(lastPicks);

    if (f.seen !== 'unseen') {
      for (const x of lib) if (x.watched && x.id && details[x.id] && C.weight(x, Date.now()) >= 1) {
        const d = details[x.id]; add({ id: x.id, t: d.t, y: d.y, g: d.g, v: d.v, vc: d.vc, rt: d.rt, po: d.po, src: 'rewatch' });
      }
    }
    if (f.seen !== 'seen') {
      if (f.src.watchlist) for (const x of lib) if (x.watchlist && x.id && details[x.id]) {
        const d = details[x.id]; add({ id: x.id, t: d.t, y: d.y, g: d.g, v: d.v, vc: d.vc, rt: d.rt, po: d.po, src: 'watchlist' });
      }
      if (f.src.similar) for (const id in pr.R) {
        const m = recMeta[id]; if (!m) continue;
        const c = { id: +id, t: m[0], y: m[1], g: m[2], v: m[3], vc: m[4], po: m[5], src: 'similar' };
        if (!C.isSeen(c, pr)) add(c);
      }
      if (f.src.discover) for (const c of await discover(f, prov)) if (!C.isSeen(c, pr)) add(c);
    }
    if (!pool.size) throw new Error('Nothing fits those filters. Try a wider year range or another mood.');

    // Rough score, then fetch full details and UK availability for the best 45.
    let ranked = [...pool.values()].map(c => ({ c, s: C.score(c, pr) }))
      .filter(x => !shown.has(x.c.id) || pool.size < 10)
      .sort((a, b) => b.s.total - a.s.total).slice(0, 45);
    status.textContent = 'Checking what is streaming…';
    const full = await runPool(ranked.map(x => x.c.id), 8, candDetails);
    trimCache();
    ranked = full.filter(Boolean)
      .filter(d => d.streams.some(p => prov.includes(p)))
      .filter(d => f.seen !== 'unseen' || !C.isSeen(d, pr))
      .map(d => ({ ...d, src: pool.get(d.id).src }))
      .filter(d => C.fits(d, f))
      .map(d => ({ c: d, s: C.score(d, pr) }))
      .sort((a, b) => b.s.total - a.s.total);
    if (!ranked.length) throw new Error('Nothing that fits is on your services right now. Try ticking another service or a different mood.');
    const picks = C.weightedPick(ranked, 3);
    lastPicks = picks.map(x => x.c.id);
    showPicks(picks, prov);
    status.textContent = '';
  } catch (e) {
    status.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

// ---------- reasons ----------
function stars(r) { return '★'.repeat(Math.floor(r)) + (r % 1 ? '½' : ''); }
function reason(c, s) {
  const pr = getProfile();
  const src = pr.RS[c.id] && lib.find(x => x.id === pr.RS[c.id][0]);
  if (c.src === 'rewatch') { const x = lib.find(l => l.id === c.id); return x?.rating ? `A rewatch. You gave it ${stars(x.rating)}` : 'A rewatch of one you loved'; }
  if (c.src === 'watchlist') return 'Straight off your watchlist';
  if (src && s.rf >= 0.03) return `Because you ${src.rating >= 3.5 ? 'gave ' + src.name + ' ' + stars(src.rating) : src.liked ? 'loved ' + src.name : 'watched ' + src.name}`;
  if (s.pTop && s.pf > 0.25) return `${names[s.pTop] || 'Someone you like'} is in ${pr.PC[s.pTop]} films you've logged`;
  const g = (c.g || []).slice().sort((a, b) => (pr.G[b] || 0) - (pr.G[a] || 0))[0];
  if (g && pr.G[g] > 0.5) return `${C.GENRES[g]} is one of your strongest genres`;
  return 'Well rated, and on one of your services';
}

function showPicks(picks, prov) {
  const card = (x, main) => {
    const c = x.c;
    const on = [...new Set(c.streams.filter(p => prov.includes(p)).map(providerName))].filter(Boolean);
    const meta = [c.y, c.rt ? c.rt + ' min' : '', (c.g || []).slice(0, 3).map(g => C.GENRES[g]).join(', ')].filter(Boolean).join(' · ');
    return `<article class="${main ? 'pick main' : 'pick'}">
      ${c.po ? `<img src="${IMG}${main ? 'w500' : 'w185'}${esc(c.po)}" alt="" loading="lazy">` : '<div class="noposter"></div>'}
      <div class="info">
        <h2>${esc(c.t)}</h2>
        <p class="meta">${esc(meta)}${c.v ? ` · TMDB ${esc(c.v)}` : ''}</p>
        <p class="why">${esc(reason(c, x.s))}</p>
        <p class="on">${on.map(n => `<span>${esc(n)}</span>`).join('')}</p>
        ${main && c.ov ? `<p class="ov">${esc(c.ov)}</p>` : ''}
        <p class="links"><a href="https://letterboxd.com/tmdb/${c.id}" target="_blank" rel="noopener">Letterboxd</a>${c.link ? ` <a href="${esc(c.link)}" target="_blank" rel="noopener">Where to watch</a>` : ''}</p>
      </div></article>`;
  };
  $('#result').innerHTML = card(picks[0], true) + (picks.length > 1 ? `<h3>Or one of these</h3><div class="backups">${picks.slice(1).map(p => card(p, false)).join('')}</div>` : '');
  $('#result').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
}

// ---------- UI ----------
function chips(el, items, isOn, onTap) {
  el.innerHTML = items.map(([id, label]) => `<button type="button" class="chip" data-id="${esc(id)}" aria-pressed="${isOn(id)}">${esc(label)}</button>`).join('');
  el.onclick = e => { const b = e.target.closest('.chip'); if (b) { onTap(b.dataset.id); render(); } };
}

function render() {
  const ready = settings.token && lib.length;
  $('#setup').hidden = !!ready;
  $('#main').hidden = !ready;
  $('#token').value = settings.token || '';
  if (!ready) return;

  chips($('#moods'), C.MOODS.map(m => [m.id, m.name]), id => settings.mood === id, id => { settings.mood = id; settings.genres = []; saveSettings(); });
  chips($('#genres'), Object.entries(C.GENRES).filter(([id]) => id !== '10770'), id => settings.genres.includes(+id), id => {
    id = +id; settings.genres = settings.genres.includes(id) ? settings.genres.filter(g => g !== id) : [...settings.genres, id]; saveSettings();
  });
  chips($('#services'), C.SERVICES.map(s => [s.id, s.name]), id => settings.services.includes(id), id => {
    settings.services = settings.services.includes(id) ? settings.services.filter(s => s !== id) : [...settings.services, id]; saveSettings();
  });
  chips($('#seen'), [['unseen', 'Not seen'], ['seen', 'Seen (rewatch)'], ['any', 'Either']], id => settings.seen === id, id => { settings.seen = id; saveSettings(); });
  chips($('#sources'), [['watchlist', 'My watchlist'], ['similar', 'Like films I loved'], ['discover', 'Anything that fits']], id => settings.src[id], id => { settings.src[id] = !settings.src[id]; saveSettings(); });
  $('#yFrom').value = settings.yFrom || '';
  $('#yTo').value = settings.yTo || '';
  $('#maxRt').value = settings.maxRt || '';

  const on = C.SERVICES.filter(s => settings.services.includes(s.id)).map(s => s.name);
  const mood = C.MOODS.find(m => m.id === settings.mood)?.name;
  const bits = [settings.genres.length ? settings.genres.map(g => C.GENRES[g]).join(' or ') : mood,
    settings.yFrom || settings.yTo ? `${settings.yFrom || '…'}–${settings.yTo || 'now'}` : '',
    settings.maxRt ? `under ${settings.maxRt} min` : '', settings.seen === 'unseen' ? 'not seen' : settings.seen === 'seen' ? 'rewatch' : ''];
  $('#summary').textContent = `${bits.filter(Boolean).join(', ')}. On ${on.join(', ') || 'no services'}.`;
  renderTaste();
}

function renderTaste() {
  const pr = getProfile();
  const matched = lib.filter(f => f.id).length, total = lib.length;
  const missed = lib.filter(f => !f.id);
  const top = (m, n, label) => Object.entries(m).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `<li><span>${esc(label(k))}</span><i style="width:${(v * 100).toFixed(0)}%"></i></li>`).join('');
  $('#taste').innerHTML = `
    <p>${matched} of ${total} films matched to TMDB${settings.syncedAt ? `, imported ${new Date(settings.syncedAt).toLocaleDateString('en-GB')}` : ''}.</p>
    <h4>Genres you lean towards</h4><ul class="bars">${top(pr.G, 8, k => C.GENRES[k] || k)}</ul>
    <h4>Directors and actors you keep coming back to</h4><ul class="bars">${top(pr.P, 8, k => names[k] || k)}</ul>
    ${missed.length ? `<details><summary>${missed.length} films not matched</summary><p class="small">${missed.map(f => esc(f.name + (f.year ? ' (' + f.year + ')' : ''))).join(', ')}</p></details>` : ''}`;
}

$('#pick').onclick = pick;
$('#token').onchange = e => { settings.token = e.target.value.trim(); saveSettings(); };
$('#setup-token').onchange = e => { settings.token = e.target.value.trim(); saveSettings(); };
const onFile = e => { const file = e.target.files[0]; if (!file) return; if (!settings.token) { $('#sync').hidden = false; $('#sync-msg').textContent = 'Paste your TMDB token first.'; return; } profile = null; importExport(file); e.target.value = ''; };
$('#setup-file').onchange = onFile;
$('#reimport').onchange = onFile;
for (const id of ['yFrom', 'yTo', 'maxRt']) $('#' + id).onchange = e => { settings[id] = parseInt(e.target.value, 10) || null; saveSettings(); render(); };
$('#reset').onclick = () => { settings = Object.assign({}, defaults, { token: settings.token, services: settings.services }); saveSettings(); render(); };
render();
}

// Comic Shelf: an offline comic library. Collections are EPUB files kept in the app's private
// storage on the device; a catalog file adds eras, storylines, characters, film & TV links,
// issue keys and event checklists. Every view points at the same files, and reading progress is
// kept per issue, so an issue read from any view is checked off everywhere.
// Nothing is ever sent anywhere: there is no server behind this app.
"use strict";
const $ = (s, r = document) => r.querySelector(s);
const view = $("#view");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------- storage ----------
const W = new Worker("worker.js");
let wid = 0; const pending = {};
W.onmessage = (e) => {
  const m = e.data, p = pending[m.id]; if (!p) return;
  if (m.progress != null && p.onp) p.onp(m.progress);
  if (m.done) { delete pending[m.id]; p.res(); }
  if (m.error) { delete pending[m.id]; p.rej(new Error(m.error)); }
};
const wcall = (msg, onp) => new Promise((res, rej) => { const id = ++wid; pending[id] = { res, rej, onp }; W.postMessage({ ...msg, id }); });
async function readFile(path) {
  const parts = path.split("/"); let d = await navigator.storage.getDirectory();
  for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p);
  return (await d.getFileHandle(parts[parts.length - 1])).getFile();
}
async function readJSON(path) { try { return JSON.parse(await (await readFile(path)).text()); } catch { return null; } }
const writeJSON = (path, obj) => wcall({ type: "write", path, blob: new Blob([JSON.stringify(obj)]) });

const LS = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
let books = LS("books", []);
let prog = LS("prog", {});          // book id -> { page, max, t }: where to resume each book
let read = LS("read", null);        // issue key -> time it was finished
let fav = LS("fav", {});            // collection title -> time favorited
let marks = LS("marks", []);        // bookmarks: { id, page, label, t }
let ctxs = LS("ctxs", {});          // checklist / reading path in progress -> { kind, ref, name, id, page, t }
let catalog = null;
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const saveBooks = () => save("books", books), saveProg = () => save("prog", prog), saveRead = () => save("read", read);
const byId = (id) => books.find((b) => b.id === id);
const byTitle = (t) => books.find((b) => b.title === t);
const meta = (t) => (catalog && catalog.collections && catalog.collections[t]) || {};
const slug = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "book";
const CAT = (k) => (catalog && catalog.version >= 2 && catalog[k]) || []; // older catalogs had a different shape

const idxCache = {}, fileCache = {}, thumbCache = {};
async function getIdx(id) { return idxCache[id] || (idxCache[id] = await readJSON(`idx/${id}.json`)); }
async function bookFile(id) { return fileCache[id] || (fileCache[id] = await readFile(`books/${id}.epub`)); }
async function pageBlob(id, i) {
  const [idx, f] = await Promise.all([getIdx(id), bookFile(id)]);
  return f.slice(idx.o[i], idx.o[i] + idx.s[i], "image/jpeg");
}
async function thumbURL(id, page) {
  const k = id + "/" + page;
  if (!thumbCache[k]) thumbCache[k] = readFile(`thumbs/${id}/${page}.jpg`).then((f) => URL.createObjectURL(f)).catch(() => "");
  return thumbCache[k];
}

// ---------- issues: every chapter gets a key; the same comic in two books shares one key ----------
const EXTRA = /cover|extras|bonus|front matter|introduction|afterword|credits|contents|gallery|sketch|designs/i;
let issueIdx = new Map();           // key -> [{ b, ci }] in imported books
let keyHome = new Map();            // key -> [book titles] across the whole catalog (imported or not)
function buildIndex() {
  const al = (catalog && catalog.alias) || {}, I = (catalog && catalog.issues) || {}, maps = {};
  keyHome = new Map();
  for (const t in I) {
    const m = new Map();
    for (const [l, k0] of I[t]) { const k = al[k0] || k0; if (!m.has(l)) m.set(l, k); if (!keyHome.has(k)) keyHome.set(k, []); if (!keyHome.get(k).includes(t)) keyHome.get(k).push(t); }
    maps[t] = m;
  }
  issueIdx = new Map(); RO.clear();
  for (const b of books) {
    b.keys = b.chapters.map((c) => (maps[b.title] && maps[b.title].get(c.label)) || `${b.title} :: ${c.label}`);
    b.keys.forEach((k, ci) => { if (ci > 0 && b.keys[ci - 1] === k) return; if (!issueIdx.has(k)) issueIdx.set(k, []); issueIdx.get(k).push({ b, ci }); });
  }
  if (read === null) {               // first run of this version: carry over the old "furthest page" progress
    read = {};
    for (const b of books) { const p = prog[b.id]; if (p) b.chapters.forEach((c, ci) => { if (chapterEnd(b, ci) <= p.max) read[b.keys[ci]] = p.t || 1; }); }
    saveRead();
  }
}
const chapterEnd = (b, ci) => (ci + 1 < b.chapters.length ? b.chapters[ci + 1].page - 1 : b.pages - 1);
function chapterAt(b, page) { let c = 0; b.chapters.forEach((ch, i) => { if (ch.page <= page) c = i; }); return c; }
const isExtra = (b, ci) => { const l = b.chapters[ci].label; return l === "Start" || (EXTRA.test(l) && !/#\d/.test(l)); };
const isRead = (b, ci) => !!read[b.keys[ci]];
function span(b, ci) { let e = ci; while (e + 1 < b.chapters.length && b.keys[e + 1] === b.keys[ci]) e++; return { id: b.id, start: b.chapters[ci].page, end: chapterEnd(b, e) }; }
const units = (b) => b.chapters.map((c, ci) => ci).filter((ci) => !isExtra(b, ci) && (ci === 0 || b.keys[ci - 1] !== b.keys[ci]));
function bookPct(b) { const u = units(b); return u.length ? Math.round(100 * u.filter((ci) => isRead(b, ci)).length / u.length) : 0; }
function firstUnread(b) { const u = new Set(units(b)); return readingOrder(b).order.find((ci) => u.has(ci) && !isRead(b, ci)); }
// A collection's reading order. Omnibuses often print the main series first and the tie-ins after it;
// when a checklist covers this book, its order wins. Anything the checklist leaves out stays right after
// whatever precedes it in print. Returns { order: unit-start chapter indices, from: checklist name or "" }.
const RO = new Map();
function readingOrder(b) {
  if (RO.has(b.id)) return RO.get(b.id);
  const us = b.chapters.map((c, ci) => ci).filter((ci) => !(ci > 0 && b.keys[ci - 1] === b.keys[ci]));
  let best = [], from = "";
  for (const c of CAT("checklists")) c.paths.forEach((P, p) => {
    const its = checklistItems(c, p), W = ckWhere(its), seq = [];
    for (const it of its) { const w = it.key && W(it.key); if (w && w.b === b && !seq.includes(w.ci)) seq.push(w.ci); }
    if (seq.length > best.length) { best = seq; from = ckName(c, p); }
  });
  let r = { order: us, from: "" };
  if (best.length >= 3 && best.some((ci, i) => i && ci < best[i - 1])) {
    const listed = new Set(best), after = new Map([[-1, []]]); let prev = -1;
    for (const u of us) { if (listed.has(u)) prev = u; else { if (!after.has(prev)) after.set(prev, []); after.get(prev).push(u); } }
    r = { order: [...after.get(-1), ...best.flatMap((u) => [u, ...(after.get(u) || [])])], from };
  }
  RO.set(b.id, r); return r;
}
// the reader's playlist for a collection: its reading order, with runs that are already consecutive in print merged
function bookSegs(b) {
  const segs = [];
  for (const ci of readingOrder(b).order) { const sp = span(b, ci), last = segs[segs.length - 1];
    if (last && last.end + 1 === sp.start) last.end = sp.end; else segs.push(sp); }
  return segs.length ? segs : [{ id: b.id, start: 0, end: b.pages - 1 }];
}
function openBook(b, page) {
  const segs = bookSegs(b); page = page ?? 0;
  const si = Math.max(0, segs.findIndex((g) => page >= g.start && page <= g.end));
  return Reader.open(segs, si, page);
}
const where = (key) => issueIdx.get(key) || [];
const startYear = (t) => { const m = meta(t); return m.start ?? (parseInt(m.years, 10) || 9999); };
const timelineOrder = () => {
  const E = CAT("eras"); if (E.length) { const o = E.flatMap((e) => e.books.map((x) => x.book)); return o.map(byTitle).filter(Boolean).concat(books.filter((b) => !o.includes(b.title))); }
  return [...books].sort((a, b) => startYear(a.title) - startYear(b.title) || a.title.localeCompare(b.title));
};
function toggleRead(key) { if (read[key]) delete read[key]; else read[key] = Date.now(); saveRead(); }

// ---------- import ----------
async function makeThumb(blob, w = 300) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image(); img.src = url; await img.decode();
    let sx = 0, sw = img.naturalWidth; const sh = img.naturalHeight;
    if (sw > sh * 1.1) { sx = Math.floor(sw / 2); sw = sw - sx; } // wraparound cover: keep the front (right) half
    const h = Math.round(sh * w / sw);
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    c.getContext("2d").drawImage(img, sx, 0, sw, sh, 0, 0, w, h);
    return await new Promise((r) => c.toBlob(r, "image/jpeg", 0.8));
  } finally { URL.revokeObjectURL(url); }
}
async function importEpub(file, status) {
  const title = file.name.replace(/\.epub$/i, "");
  const id = slug(title);
  status(`Copying ${title}…`, 0);
  await wcall({ type: "write", path: `books/${id}.epub`, blob: file }, (p) => status(`Copying ${title}…`, p * 0.8));
  delete fileCache[id]; delete idxCache[id];
  const f = await bookFile(id);
  const ents = await Zip.entries(f);
  const imgs = Object.keys(ents).filter((n) => /^OEBPS\/images\/p\d+\.jpg$/.test(n)).sort();
  if (!imgs.length) throw new Error(`${title}: no comic pages found`);
  const o = new Array(imgs.length), s = new Array(imgs.length);
  for (let i = 0; i < imgs.length; i += 64) {
    await Promise.all(imgs.slice(i, i + 64).map(async (n, k) => { const e = ents[n]; o[i + k] = await Zip.dataStart(f, e); s[i + k] = e.csize; }));
    status(`Indexing ${title}…`, 0.8 + 0.1 * (i / imgs.length));
  }
  const pos = {}; imgs.forEach((n, i) => (pos[n.slice(13, -4)] = i)); // "p0004" -> index
  let chapters = [];
  if (ents["OEBPS/nav.xhtml"]) {
    const nav = await Zip.text(f, ents["OEBPS/nav.xhtml"]);
    const tocPart = nav.split(/epub:type="landmarks"/)[0];
    const tmp = document.createElement("textarea");
    for (const m of tocPart.matchAll(/href="pages\/(p\d+)\.xhtml"[^>]*>([^<]*)</g)) {
      if (pos[m[1]] == null) continue;
      tmp.innerHTML = m[2];
      chapters.push({ label: tmp.value.trim(), page: pos[m[1]] });
    }
  }
  if (!chapters.length || chapters[0].page !== 0) chapters.unshift({ label: "Start", page: 0 });
  await writeJSON(`idx/${id}.json`, { o, s });
  const wanted = [...new Set(chapters.map((c) => c.page))];
  for (let i = 0; i < wanted.length; i++) {
    const p = wanted[i];
    const t = await makeThumb(f.slice(o[p], o[p] + s[p], "image/jpeg"));
    await wcall({ type: "write", path: `thumbs/${id}/${p}.jpg`, blob: t });
    delete thumbCache[id + "/" + p];
    status(`Making covers for ${title}…`, 0.9 + 0.1 * (i / wanted.length));
  }
  books = books.filter((b) => b.id !== id);
  books.push({ id, title, pages: imgs.length, chapters, size: file.size, added: Date.now() });
  saveBooks();
}
async function importFiles(fileList) {
  const box = $("#importStatus");
  const status = (msg, p) => { if (box) box.innerHTML = `<div>${esc(msg)}</div><progress max="1" value="${p || 0}"></progress>`; };
  if (navigator.storage && navigator.storage.persist) { try { await navigator.storage.persist(); } catch {} }
  const files = [...fileList], errors = [];
  let done = 0;
  for (const f of files.filter((f) => /\.json$/i.test(f.name))) {
    try {
      const c = JSON.parse(await f.text());
      if (!c.collections) throw new Error("not a catalog file");
      await writeJSON("catalog.json", c); catalog = c; done++;
    } catch (e) { errors.push(`${f.name}: ${e.message}`); }
  }
  for (const f of files.filter((f) => /\.epub$/i.test(f.name))) {
    try { await importEpub(f, status); done++; } catch (e) { errors.push(`${f.name}: ${e.message}`); if (/storage space/.test(e.message)) break; }
  }
  buildIndex();
  if (box) box.innerHTML = `<div>${done} file(s) added.</div>` + errors.map((e) => `<div class="err">${esc(e)}</div>`).join("");
  setTimeout(render, errors.length ? 4000 : 800);
}
async function removeBook(id) {
  const b = byId(id); if (!b || !confirm(`Remove "${b.title}" from this device?`)) return;
  for (const p of [`books/${id}.epub`, `idx/${id}.json`, `thumbs/${id}`]) await wcall({ type: "remove", path: p });
  books = books.filter((x) => x.id !== id); delete prog[id]; marks = marks.filter((m) => m.id !== id);
  saveBooks(); saveProg(); save("marks", marks); buildIndex(); render();
}

// ---------- small view helpers ----------
const thumb = (b, page = 0, cls = "cv") => b ? `<img class="${cls}" data-thumb="${b.id}/${page}" alt="">` : `<span class="${cls} ph"></span>`;
function hydrateThumbs() {
  const io = new IntersectionObserver((es) => es.forEach(async (e) => {
    if (!e.isIntersecting) return; io.unobserve(e.target);
    const [id, p] = e.target.dataset.thumb.split("/"); const u = await thumbURL(id, p); if (u) e.target.src = u;
  }), { rootMargin: "400px" });
  view.querySelectorAll("img[data-thumb]").forEach((i) => io.observe(i));
}
const head = (title, back, sub) => `<header class="top">${back ? `<a class="back" href="${back[1]}">‹ ${esc(back[0])}</a>` : ""}<h1>${esc(title)}</h1>${sub ? `<p class="sub">${sub}</p>` : ""}</header>`;
const segs = (items, on) => `<nav class="seg">${items.map(([label, href], i) => `<a href="${href}" class="${i === on ? "on" : ""}">${esc(label)}</a>`).join("")}</nav>`;
const bar = (pct) => `<i class="pbar"><i style="width:${pct}%"></i></i>`;
const card = (b, sub) => `<a class="card" href="#/book/${b.id}">${thumb(b)}${bar(bookPct(b))}<b>${esc(b.title)}</b>${sub ? `<small>${esc(sub)}</small>` : ""}</a>`;
const row = (title, list) => list.length ? `<section><h2 class="h2">${title}</h2><div class="scroller">${list.join("")}</div></section>` : "";
function bookRow(t, extra = "") {
  const b = byTitle(t), m = meta(t);
  if (!b) return `<div class="brow off"><span class="cv ph"></span><div class="tx"><b>${esc(t)}</b><small>${esc(extra || m.years || "")} · not on this device</small></div></div>`;
  const pct = bookPct(b);
  return `<a class="brow" href="#/book/${b.id}">${thumb(b)}<div class="tx"><b>${esc(t)}</b><small>${esc(extra || m.years || "")}</small>${pct ? bar(pct) : ""}</div><span class="chev">›</span></a>`;
}
function tileArt(titles) {
  let bs = [...new Set(titles.map(byTitle).filter(Boolean))];
  if (!bs.length) bs = books.slice();
  const fill = Array.from({ length: 12 }, (_, i) => bs[(i * 5) % bs.length]); // repeat covers so the collage has no gaps
  return `<div class="art">${fill.map((b) => thumb(b)).join("")}</div>`;
}
function empty() {
  return `<div class="empty"><h1>Your comic shelf is empty</h1><p>Go to Library and tap Import to add your collections (.epub files) and the catalog file.</p><a class="btn primary" href="#/library">Go to Library</a></div>`;
}
function eras() {
  const E = CAT("eras"); if (E.length) return E;
  const g = {}; for (const b of timelineOrder()) { const d = Math.floor(startYear(b.title) / 10) * 10; (g[d] = g[d] || []).push({ book: b.title, dates: meta(b.title).years || "" }); }
  return Object.keys(g).map((d) => ({ name: `${d}s`, from: +d, to: +d + 9, books: g[d] }));
}
const eraYears = (e) => e.to == null ? `${e.from} onward` : e.to === e.from ? `${e.from}` : `${e.from}–${e.to}`;
function checklistItems(c, p) { const P = c.paths[p]; return P.groups ? P.groups.flatMap((g) => g.items) : P.items; }
// where to read an issue inside a checklist: the book that holds the most of that checklist, to avoid hopping between books
function ckWhere(items) {
  const n = new Map(); for (const i of items) for (const w of where(i.key || "")) n.set(w.b, (n.get(w.b) || 0) + 1);
  return (key) => { const ws = where(key || ""); return ws.length ? ws.reduce((a, w) => (n.get(w.b) > n.get(a.b) ? w : a)) : null; };
}
const ckName = (c, p) => `${c.name} checklist${c.paths.length > 1 ? " · " + c.paths[p].name.replace(/\s*checklist$/i, "") : ""}`;
// the reader's playlist for a checklist path: one segment per owned issue; `grp` limits it to one group of the path
function ckSegs(id, p, from = 0, grp) {
  const c = CAT("checklists").find((x) => x.id === id); if (!c) return null;
  p = Math.min(+p || 0, c.paths.length - 1); from = +from || 0;
  const P = c.paths[p]; let items = checklistItems(c, p);
  if (grp && P.groups) { let n = 0; for (const g of P.groups) { if (from < n + g.items.length) { items = g.items; from -= n; break; } n += g.items.length; } }
  const list = []; let si = 0; const W = ckWhere(checklistItems(c, p));
  items.forEach((it, i) => { const w = it.key && W(it.key); if (!w) return; if (i === from) si = list.length; else if (i < from) si = list.length + 1; list.push(span(w.b, w.ci)); });
  return list.length ? { segs: list, si: Math.min(si, list.length - 1), name: ckName(c, p), src: { kind: "ck", ref: `${id}|${p}`, key: `ck:${id}|${p}` } } : null;
}
function storySegs(i) {
  const s = CAT("storylines")[+i]; if (!s) return null;
  const bs = s.books.map((x) => byTitle(x.book)).filter(Boolean);
  return bs.length ? { segs: bs.map((b) => ({ id: b.id, start: 0, end: b.pages - 1 })), si: 0, name: `${s.name} reading path`, src: { kind: "story", ref: String(i), key: `story:${i}` } } : null;
}
function ctxPct(x) {
  if (x.kind === "story") { const s = CAT("storylines")[+x.ref]; return s ? storyPct(s) : 0; }
  const [id, p] = x.ref.split("|"), c = CAT("checklists").find((y) => y.id === id); if (!c) return 0;
  const st = ckStats(checklistItems(c, +p)); return st.own ? Math.round(100 * st.done / st.own) : 0;
}
// pick a checklist or reading path back up exactly where it was left
function resumeCtx(key) {
  const x = ctxs[key]; if (!x) return;
  const r = x.kind === "ck" ? ckSegs(...x.ref.split("|")) : storySegs(x.ref), b = byId(x.id);
  if (!r) { delete ctxs[key]; save("ctxs", ctxs); return render(); }
  const si = r.segs.findIndex((g) => g.id === x.id && x.page >= g.start && x.page <= g.end);
  if (si < 0) return b ? openBook(b, x.page) : Reader.open(r.segs, 0, null, r.name, r.src);
  Reader.open(r.segs, si, x.page, r.name, r.src);
}
const allItems = (c) => c.paths.flatMap((p, i) => checklistItems(c, i)).filter((x, i, a) => a.findIndex((y) => (y.key || y.label) === (x.key || x.label)) === i);
function storyPct(s) { let n = 0, r = 0; for (const x of s.books) { const b = byTitle(x.book); if (!b) continue; const u = units(b); n += u.length; r += u.filter((ci) => isRead(b, ci)).length; } return n ? Math.round(100 * r / n) : 0; }
function ckStats(items) { const own = items.filter((i) => i.key && where(i.key).length); return { own: own.length, done: own.filter((i) => read[i.key]).length, total: items.length }; }

// ---------- views ----------
const V = {
  home() {
    if (!books.length) return empty();
    const recent = [
      ...books.filter((b) => prog[b.id] && !(prog[b.id].via && ctxs[prog[b.id].via])).map((b) => ({ t: prog[b.id].t, b })),
      ...Object.entries(ctxs).filter(([, x]) => byId(x.id)).map(([k, x]) => ({ t: x.t, k, x, b: byId(x.id) })),
    ].sort((a, z) => z.t - a.t).slice(0, 12);
    const cont = recent.map((r) => {
      const b = r.b, pg = r.x ? r.x.page : prog[b.id].page, ci = chapterAt(b, pg);
      if (r.x) return `<a class="card ctx" href="javascript:void 0" data-rctx="${esc(r.k)}">${thumb(b, b.chapters[ci].page)}<span class="ctag">${r.x.kind === "ck" ? "Checklist" : "Reading path"}</span>${bar(ctxPct(r.x))}<b>${esc(r.x.name.replace(/ (checklist|reading path)/, ""))}</b><small>${esc(b.chapters[ci].label)}</small></a>`;
      return `<a class="card" href="javascript:void 0" data-resume="${b.id}">${thumb(b, b.chapters[ci].page)}${bar(bookPct(b))}<b>${esc(b.title)}</b><small>${esc(b.chapters[ci].label)}</small></a>`;
    });
    const E = eras(), S = CAT("storylines"), CH = CAT("characters"), SC = CAT("screen");
    const tile = (href, title, sub, titles, tag) => `<a class="tile" href="${href}">${tileArt(titles)}<i class="shade"></i>${tag ? `<span class="tag">${tag}</span>` : ""}<span class="lbl"><b>${title}</b><small>${sub}</small></span></a>`;
    const favs = books.filter((b) => fav[b.title]).sort((a, b) => fav[b.title] - fav[a.title]).map((b) => card(b));
    return `<header class="top"><h1>${esc((catalog && catalog.title) || "Comic Shelf")}</h1><p class="sub">${books.length} collections on this device</p></header>
      <a class="search" href="#/search">⌕ Search titles, characters or issues</a>` +
      row("Continue reading", cont) +
      `<h2 class="h2">Browse</h2><div class="tiles">` +
      tile("#/eras", "Timeline &amp; Eras", `${E.length} eras${CAT("checklists").length ? ` · ${CAT("checklists").length} checklists` : ""}`, timelineOrder().map((b) => b.title)) +
      tile("#/stories", "Storylines &amp; Events", `${S.length} reading paths · ${CAT("events").length} events`, S.flatMap((s) => s.books.map((x) => x.book)).filter((t, i, a) => a.indexOf(t) === i).reverse()) +
      tile("#/characters", "Characters &amp; Teams", `${CH.length} heroes, villains and teams`, CH.flatMap((c) => c.books.map((x) => x.book)).reverse()) +
      tile("#/screen", "MCU Film &amp; TV", `${SC.length} movies and shows`, SC.flatMap((s) => s.books.map((x) => x.book)).filter((t, i, a) => a.indexOf(t) === i)) +
      `</div>` + row("Favorites", favs);
  },
  eras(mode) {
    const E = eras(), CL = CAT("checklists");
    let h = head("Timeline & Eras", ["Home", "#/home"]) + segs([["Collections", "#/eras"], ["Chronological checklists", "#/eras/checklists"]], mode === "checklists" ? 1 : 0);
    if (mode === "checklists") {
      if (!CL.length) return h + `<div class="empty"><p>No checklists yet. They come from the catalog file.</p></div>`;
      const order = E.map((e) => e.name);
      for (const c of [...CL].sort((a, b) => order.indexOf(a.era) - order.indexOf(b.era))) {
        const st = ckStats(allItems(c));
        const pic = allItems(c).map((i) => where(i.key || "")[0]).find(Boolean);
        h += `<a class="ck" href="#/checklist/${c.id}">${pic ? thumb(pic.b, pic.b.chapters[pic.ci].page) : `<span class="cv ph"></span>`}<div class="tx"><em>${esc(c.years)} · ${esc(c.era || "")}</em><b>${esc(c.name)}</b><p>${esc(c.description)}</p>${bar(st.own ? Math.round(100 * st.done / st.own) : 0)}<small>${st.own ? `${st.done} of ${st.own} read` : "Not on this device yet"} · ${c.paths.length > 1 ? c.paths.length + " reading paths" : st.total + " issues"}</small></div><span class="chev">›</span></a>`;
      }
      return h;
    }
    E.forEach((e, i) => {
      const own = e.books.map((x) => byTitle(x.book)).filter(Boolean);
      h += `<a class="era" href="#/era/${i}"><div class="stack">${own.slice(0, 4).map((b) => thumb(b)).join("") || `<span class="cv ph"></span>`}</div><div class="tx"><em>${esc(eraYears(e))}</em><b>${esc(e.name)}</b><p>${esc(e.books.slice(0, 3).map((x) => x.book).join(", "))}${e.books.length > 3 ? "…" : ""}</p></div><div class="n"><b>${own.length}</b>${own.length === e.books.length ? "books" : `of ${e.books.length}`}</div></a>`;
    });
    return h;
  },
  era(i) {
    const e = eras()[+i]; if (!e) return empty();
    return head(e.name, ["Timeline & Eras", "#/eras"], `${esc(eraYears(e))} · ${e.books.length} collections`) + e.books.map((x) => {
      const b = byTitle(x.book), m = meta(x.book);
      if (!b) return `<div class="ebook off"><span class="cv ph"></span><div class="tx"><em>${esc(x.dates)}</em><b>${esc(x.book)}</b><p>${esc(m.description || "")}</p><small>Not on this device</small></div></div>`;
      const n = units(b).length;
      return `<a class="ebook" href="#/book/${b.id}">${thumb(b)}<div class="tx"><em>${esc(x.dates)}</em><b>${esc(x.book)}</b><p>${esc(m.description || "")}</p><small>${n > 1 ? `${n} issues` : "Read as one continuous book"}${x.note ? " · " + esc(x.note) : ""}</small>${bookPct(b) ? bar(bookPct(b)) : ""}</div></a>`;
    }).join("");
  },
  checklist(id, p) {
    const c = CAT("checklists").find((x) => x.id === id); if (!c) return empty();
    const pi = Math.min(+p || 0, c.paths.length - 1), P = c.paths[pi], items = checklistItems(c, pi), st = ckStats(items);
    const W = ckWhere(items), next = items.findIndex((i) => i.key && where(i.key).length && !read[i.key]);
    let h = head(c.name, ["Checklists", "#/eras/checklists"], `${esc(c.years)} · ${esc(c.description)}`);
    if (c.paths.length > 1) h += segs(c.paths.map((x, k) => [x.name, `#/checklist/${id}/${k}`]), pi);
    h += `<div class="ckhead"><p>${esc(P.description || "")}</p>${bar(st.own ? Math.round(100 * st.done / st.own) : 0)}<small>${st.done} of ${st.own} owned issues read${st.total > st.own ? ` · ${st.total - st.own} not in this library` : ""}</small>` +
      (next >= 0 ? `<button class="btn primary" data-ck="${id}|${pi}|${next}">${st.done ? "Continue" : "Start"}: ${esc(items[next].label)}</button>` : "") + `</div>`;
    const line = (it, k) => {
      const w = it.key ? W(it.key) : null, done = it.key && read[it.key];
      const badge = it.essential ? `<span class="badge">Essential</span>` : it.optional ? `<span class="badge o">Optional</span>` : "";
      if (!w) {
        const home = it.key && keyHome.get(it.key);
        return `<div class="iss off"><span class="ck0"></span><span class="mini ph"></span><div class="tx">${esc(it.label)}${badge}<small>${home ? `In ${esc(home[0])} · not on this device` : "Not in this library"}</small></div></div>`;
      }
      const other = where(it.key).find((x) => x.b !== w.b), also = other ? ` · also in ${esc(other.b.title)}` : "";
      return `<div class="iss ${done ? "read" : ""}"><button class="ck0 ${done ? "on" : ""}" data-tog="${esc(it.key)}" aria-label="Mark read">${done ? "✓" : ""}</button><a class="row1" href="javascript:void 0" data-ck="${id}|${pi}|${k}">${thumb(w.b, w.b.chapters[w.ci].page, "mini")}<div class="tx">${esc(it.label)}${badge}<small>${esc(w.b.title)}${also}</small></div></a></div>`;
    };
    if (P.groups) {
      let k = 0;
      h += P.groups.map((g) => { const s = ckStats(g.items), start = k; const body = g.items.map((it) => line(it, k++)).join("");
        return `<details class="sec${s.own ? "" : " off"}"${s.done && s.done < s.own ? " open" : ""}><summary>${esc(g.name)}<span>${s.own ? `${s.own} issues${s.done ? ` · ${s.done} read` : ""}` : `${s.total} issues · not on this device`}</span></summary>${body}${s.own ? `<button class="btn sm" data-ck="${id}|${pi}|${start}|group">Read ${esc(g.name)}</button>` : ""}</details>`; }).join("");
    } else h += `<div class="list">${items.map(line).join("")}</div>`;
    return h;
  },
  stories(tab) {
    const S = CAT("storylines"), EV = CAT("events"), CL = CAT("checklists");
    let h = head("Storylines & Events", ["Home", "#/home"]) + segs([["Reading paths", "#/stories"], ["Event lookup", "#/stories/events"]], tab === "events" ? 1 : 0);
    if (tab === "events") {
      return h + `<div class="list">` + EV.map((e) => {
        const b = byTitle(e.book), ck = CL.find((c) => c.name === e.event || e.event.startsWith(c.name));
        const target = ck ? `#/checklist/${ck.id}` : b ? `#/book/${b.id}` : null;
        return target ? `<a class="evt" href="${target}"><b>${esc(e.event)}</b><small>${ck ? "Checklist · " : ""}${esc(e.book)}${e.note ? " (" + esc(e.note) + ")" : ""}</small><span class="chev">›</span></a>`
          : `<div class="evt off"><b>${esc(e.event)}</b><small>${esc(e.book)} · not on this device</small></div>`;
      }).join("") + `</div>`;
    }
    if (CL.length) h += `<h2 class="h2">Event checklists</h2><div class="scroller">` + CL.map((c) => { const st = ckStats(allItems(c));
      return `<a class="pill" href="#/checklist/${c.id}"><b>${esc(c.name)}</b><small>${esc(c.years)} · ${st.own ? `${st.done}/${st.own} read` : "not on this device"}</small></a>`; }).join("") + `</div>`;
    if (!S.length) return h + `<div class="empty"><p>No storylines yet. They come from the catalog file.</p></div>`;
    h += `<h2 class="h2">Reading paths</h2>`;
    return h + S.map((s, i) => {
      const own = s.books.map((x) => byTitle(x.book)).filter(Boolean), pct = storyPct(s);
      const yrs = [s.books[0], s.books[s.books.length - 1]].map((x) => parseInt(x.dates, 10)).filter(Boolean);
      const span = yrs.length ? (yrs[0] === yrs[1] ? `${yrs[0]}` : `${Math.min(...yrs)}–${Math.max(...yrs)}`) : "";
      return `<a class="spath" href="#/story/${i}"><div class="fan">${(own.length ? own.slice(0, 3) : [null]).map((b) => thumb(b, 0, "cv")).join("")}</div>` +
        `<div class="tx"><em>${esc(span)}</em><b>${esc(s.name)}</b><p>${esc(s.summary || s.map || "")}</p>` +
        `<small>${s.books.length} ${s.books.length === 1 ? "collection" : "collections"}${own.length < s.books.length ? ` · ${own.length} on this device` : ""}${pct ? ` · ${pct}% read` : ""}</small>${pct ? bar(pct) : ""}</div><span class="chev">›</span></a>`;
    }).join("");
  },
  story(i) {
    // laid out like the printed index: a year rule, a large cover, title, summary and the issues in reading order
    const s = CAT("storylines")[+i]; if (!s) return empty();
    const own = s.books.filter((x) => byTitle(x.book)), MAX = 8;
    let h = head(s.name, ["Storylines & Events", "#/stories"], esc(s.summary || "")) +
      (s.map && s.summary ? `<p class="route">${esc(s.map)}</p>` : "") +
      (own.length ? `<div class="acts"><button class="btn primary" data-story="${i}">Read in order</button></div>` : "");
    h += s.books.map((x) => {
      const b = byTitle(x.book), m = meta(x.book), yr = `<div class="year">${esc(x.dates)}</div>`;
      if (!b) return `${yr}<div class="pdf off"><span class="cv ph"></span><div class="tx"><h3>${esc(x.book)}</h3><p>${esc(m.description || "")}</p><small>Not on this device</small></div></div>`;
      const u = units(b), shown = u.slice(0, MAX);
      return `${yr}<div class="pdf"><a href="#/book/${b.id}">${thumb(b, 0, "cv")}</a><div class="tx"><a href="#/book/${b.id}"><h3>${esc(x.book)}</h3></a><p>${esc(m.description || "")}</p>` +
        (x.note ? `<p class="note">${esc(x.note)}</p>` : "") +
        `<ul>${shown.map((ci) => `<li class="${isRead(b, ci) ? "read" : ""}"><a href="javascript:void 0" data-play="${b.id}" data-page="${b.chapters[ci].page}">${esc(b.chapters[ci].label)}</a></li>`).join("")}</ul>` +
        (u.length > MAX ? `<a class="more" href="#/book/${b.id}">and ${u.length - MAX} more ${u.length - MAX === 1 ? "issue" : "issues"} ›</a>` : "") + `</div></div>`;
    }).join("");
    return h;
  },
  characters(tab) {
    const CH = CAT("characters"), SH = CAT("character_shortcuts");
    let h = head("Characters & Teams", ["Home", "#/home"]) + segs([["A–Z", "#/characters"], ["Also appearing in…", "#/characters/also"]], tab === "also" ? 1 : 0);
    if (tab === "also") return h + `<div class="list">${SH.map((s) => `<div class="evt"><b>${esc(s.name)}</b><small>${esc(s.where)}</small></div>`).join("")}</div>`;
    if (!CH.length) {
      const g = {}; for (const b of books) for (const c of (meta(b.title).characters || ["Other"])) (g[c] = g[c] || []).push(b.title);
      return h + Object.keys(g).sort().map((n) => `<h2 class="h2">${esc(n)}</h2><div class="list">${g[n].map((t) => bookRow(t)).join("")}</div>`).join("");
    }
    return h + `<div class="az">` + CH.map((c, i) => {
      const nm = c.name.replace(/ \(team\)$/, "").replace(/ and other anthology casts$/, ""), sub = c.subtitle || (/team/.test(c.name) ? "Team & ensemble" : "");
      const pick = [...c.books].reverse().map((x) => byTitle(x.book)).find(Boolean);
      return `<a class="ch" href="#/character/${i}">${pick ? thumb(pick, 0, "av") : `<span class="av ph"></span>`}<div class="tx"><b>${esc(nm)}</b><small>${esc(sub.charAt(0).toUpperCase() + sub.slice(1))}</small></div><span class="n">${c.books.length}</span></a>`;
    }).join("") + `</div>`;
  },
  character(i) {
    const c = CAT("characters")[+i]; if (!c) return empty();
    return head(c.name.replace(/ \(team\)$/, "") + (c.subtitle ? " — " + c.subtitle : ""), ["Characters & Teams", "#/characters"]) +
      `<div class="list">${c.books.map((x) => bookRow(x.book, x.dates)).join("")}</div>`;
  },
  screen(tab) {
    const L = tab === "beyond" ? CAT("screen_beyond") : CAT("screen");
    let h = head("MCU Film & TV", ["Home", "#/home"]) + segs([[`MCU in release order (${CAT("screen").length})`, "#/screen"], [`Beyond the MCU (${CAT("screen_beyond").length})`, "#/screen/beyond"]], tab === "beyond" ? 1 : 0);
    if (!L.length) return h + `<div class="empty"><p>No film and TV links yet. They come from the catalog file.</p></div>`;
    return h + L.map((s) => `<section class="mcu"><div class="mh"><em>${esc(s.year)}</em><b>${esc(s.title)}</b></div>${s.books.map((x) => {
      const b = byTitle(x.book);
      return b ? `<a class="mb" href="#/book/${b.id}">${thumb(b, 0, "mini")}<div class="tx">${esc(x.book)}<small>${esc(x.note || x.dates)}</small></div></a>`
        : `<div class="mb off"><span class="mini ph"></span><div class="tx">${esc(x.book)}<small>${esc(x.note || x.dates)} · not on this device</small></div></div>`;
    }).join("")}</section>`).join("");
  },
  book(id) {
    const b = byId(id); if (!b) return empty();
    const m = meta(b.title), p = prog[b.id], u = units(b), done = u.filter((ci) => isRead(b, ci)).length, fu = firstUnread(b);
    const era = eras().find((e) => e.books.some((x) => x.book === b.title));
    const chips = [m.years, ...(m.characters || []), era && era.name].filter(Boolean).map((c) => `<span>${esc(c)}</span>`).join("");
    const resume = p ? chapterAt(b, p.page) : fu;
    let h = `<div class="bookpage"><div class="bh">${thumb(b, 0, "big")}<div class="tx"><div class="bt"><h1>${esc(b.title)}</h1><button class="fav ${fav[b.title] ? "on" : ""}" data-fav="${esc(b.title)}" aria-label="Favorite">${fav[b.title] ? "♥" : "♡"}</button></div>
      <div class="chips">${chips}</div>${m.description ? `<p>${esc(m.description)}</p>` : ""}
      ${u.length > 1 ? `${bar(Math.round(100 * done / u.length))}<small class="pl">${done} of ${u.length} issues read</small>` : ""}
      <div class="acts">${resume != null ? `<button class="btn primary" data-play="${b.id}" data-page="${p ? p.page : b.chapters[resume].page}">▶ ${p || done ? "Continue" : "Start"}: ${esc(b.chapters[resume].label)}</button>` : ""}<button class="btn" data-play="${b.id}" data-page="0">From the start</button></div></div></div>
      <h2 class="h2">Issues <small>${u.length} · in reading order</small></h2>`;
    // one list in the book's own reading order; covers and extras stay where they are in the book, without a checkbox
    const RD = readingOrder(b), list = RD.order.filter((ci) => b.chapters[ci].label !== "Start");
    if (RD.from) h += `<p class="rdnote">Shown and read in reading order, following the ${esc(RD.from)}. The printed book has some of these in a different order.</p>`;
    h += `<div class="list ord">` + list.map((ci) => {
      const c = b.chapters[ci], ex = isExtra(b, ci), done = !ex && isRead(b, ci), others = ex ? [] : (keyHome.get(b.keys[ci]) || []).filter((t) => t !== b.title);
      const now = p && ci === chapterAt(b, p.page) && !done;
      const sub = [now ? `Reading · page ${p.page - c.page + 1}` : "", others.length ? `Also in ${esc(others[0])}` : ""].filter(Boolean).join(" · ");
      return `<div class="iss ${done ? "read" : ""}${ex ? " extra" : ""}${now ? " now" : ""}">${ex ? `<span class="ck0"></span>` : `<button class="ck0 ${done ? "on" : ""}" data-tog="${esc(b.keys[ci])}" aria-label="Mark read">${done ? "✓" : ""}</button>`}<a class="row1" href="javascript:void 0" data-play="${b.id}" data-page="${c.page}">${thumb(b, c.page, "mini")}<div class="tx">${esc(c.label)}${sub ? `<small>${sub}</small>` : ""}</div></a></div>`;
    }).join("") + `</div>`;
    return h + `</div>`;
  },
  search(q) {
    return head("Search") + `<div class="sbox"><input id="q" type="search" placeholder="Search titles, characters or issues" value="${esc(q || "")}" autocomplete="off"></div>
      <nav class="seg" id="qtabs">${["All", "Collections", "Characters", "Issues"].map((t, i) => `<a href="javascript:void 0" data-qt="${i}" class="${i === searchTab ? "on" : ""}">${t}</a>`).join("")}</nav><div id="qres">${searchResults(q || "")}</div>`;
  },
  favorites() {
    const favs = books.filter((b) => fav[b.title]).sort((a, b) => fav[b.title] - fav[a.title]);
    let h = head("Favorites");
    h += favs.length ? `<div class="grid">${favs.map((b) => card(b)).join("")}</div>` : `<div class="empty small"><p>Tap ♡ on a collection to keep it here.</p></div>`;
    h += `<h2 class="h2">Bookmarks</h2>`;
    const ms = marks.filter((m) => byId(m.id)).sort((a, b) => b.t - a.t);
    h += ms.length ? `<div class="list">${ms.map((m, i) => { const b = byId(m.id);
      return `<div class="iss"><a class="row1" href="javascript:void 0" data-play="${b.id}" data-page="${m.page}">${thumb(b, b.chapters[chapterAt(b, m.page)].page, "mini")}<div class="tx">${esc(m.label)}<small>${esc(b.title)} · page ${m.page + 1}</small></div></a><button class="x" data-unmark="${m.id}|${m.page}" aria-label="Remove">✕</button></div>`; }).join("")}</div>`
      : `<div class="empty small"><p>While reading, tap the bookmark button to save a page here.</p></div>`;
    return h;
  },
  library() {
    const list = [...books].sort((a, b) => a.title.localeCompare(b.title));
    const gb = (n) => n >= 1e9 ? (n / 1e9).toFixed(2) + " GB" : Math.max(1, Math.round(n / 1e6)) + " MB";
    const v = catalog ? (catalog.version === 2 ? `Catalog loaded: ${Object.keys(catalog.collections).length} collections, ${CAT("checklists").length} checklists.` : "An older catalog is loaded: import the new catalog file for eras, checklists and film & TV.") : "No catalog loaded yet.";
    return head("Library", null, `${books.length} collections · ${gb(books.reduce((n, b) => n + b.size, 0))}`) +
      `<section class="panel"><label class="btn primary">Import files<input id="picker" type="file" multiple hidden></label>
      <a class="btn" href="#/covers">All covers</a>
      <p class="hint">Pick collection files (.epub) and the catalog file (.json). They're copied into this app, so they stay on this device and work offline. Importing the same collection again replaces it.</p>
      <p class="hint">${esc(v)}</p><div id="importStatus"></div><p class="hint" id="storeInfo"></p></section>
      <h2 class="h2">All collections (A–Z)</h2><div class="list">${list.map((b) => `<div class="line"><a href="#/book/${b.id}">${esc(b.title)}</a><span class="yr">${gb(b.size)}</span><button class="x" data-remove="${b.id}" aria-label="Remove">✕</button></div>`).join("")}</div>`;
  },
  covers() {
    return head("All covers", ["Library", "#/library"]) + timelineOrder().map((b) =>
      `<section class="cgrid"><h2><a href="#/book/${b.id}">${esc(b.title)}</a></h2><div>${units(b).map((ci) => `<a href="javascript:void 0" data-play="${b.id}" data-page="${b.chapters[ci].page}" title="${esc(b.chapters[ci].label)}">${thumb(b, b.chapters[ci].page, "cc")}</a>`).join("")}</div></section>`).join("");
  },
};
let searchTab = 0;
function searchResults(q) {
  q = q.trim().toLowerCase(); if (q.length < 2) return `<div class="empty small"><p>Type at least two letters.</p></div>`;
  const hit = (s) => String(s || "").toLowerCase().includes(q), mark = (s) => esc(s).replace(new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "ig"), (x) => `<mark>${x}</mark>`);
  const cols = books.filter((b) => hit(b.title) || (meta(b.title).characters || []).some(hit)).slice(0, 30);
  const chars = CAT("characters").map((c, i) => ({ c, i })).filter(({ c }) => hit(c.name) || hit(c.subtitle));
  const seen = new Set(), iss = [];
  for (const b of timelineOrder()) b.chapters.forEach((c, ci) => { if (iss.length < 60 && !isExtra(b, ci) && hit(c.label) && !seen.has(b.keys[ci])) { seen.add(b.keys[ci]); iss.push({ b, ci }); } });
  const evs = CAT("events").filter((e) => hit(e.event)), cks = CAT("checklists").filter((c) => hit(c.name));
  const T = searchTab, parts = [];
  if ((T === 0 || T === 2) && chars.length) parts.push(`<h2 class="h2">Characters</h2><div class="list">${chars.map(({ c, i }) => `<a class="evt" href="#/character/${i}"><b>${mark(c.name)}</b><small>${esc(c.subtitle || "")} · ${c.books.length} collections</small><span class="chev">›</span></a>`).join("")}</div>`);
  if ((T === 0 || T === 1) && (cols.length || evs.length || cks.length)) parts.push(`<h2 class="h2">Collections &amp; events</h2><div class="list">` +
    cks.map((c) => `<a class="evt" href="#/checklist/${c.id}"><b>${mark(c.name)}</b><small>Event checklist · ${esc(c.years)}</small><span class="chev">›</span></a>`).join("") +
    cols.map((b) => `<a class="brow" href="#/book/${b.id}">${thumb(b)}<div class="tx"><b>${mark(b.title)}</b><small>${esc([meta(b.title).years, ...(meta(b.title).characters || [])].filter(Boolean).join(" · "))}</small></div><span class="chev">›</span></a>`).join("") +
    evs.filter((e) => !cks.some((c) => c.name === e.event)).map((e) => { const b = byTitle(e.book); return b ? `<a class="evt" href="#/book/${b.id}"><b>${mark(e.event)}</b><small>Event · ${esc(e.book)}</small><span class="chev">›</span></a>` : ""; }).join("") + `</div>`);
  if ((T === 0 || T === 3) && iss.length) parts.push(`<h2 class="h2">Issues</h2><div class="list">${iss.map(({ b, ci }) => `<div class="iss ${isRead(b, ci) ? "read" : ""}"><a class="row1" href="javascript:void 0" data-play="${b.id}" data-page="${b.chapters[ci].page}">${thumb(b, b.chapters[ci].page, "mini")}<div class="tx">${mark(b.chapters[ci].label)}<small>in ${esc(b.title)}</small></div></a></div>`).join("")}</div>`);
  return parts.join("") || `<div class="empty small"><p>Nothing found for “${esc(q)}”.</p></div>`;
}

async function render() {
  const [r, a1, a2] = location.hash.replace(/^#\//, "").split("/").map((x) => decodeURIComponent(x || ""));
  const name = V[r] ? r : "home";
  const tab = { home: "home", eras: "home", era: "home", checklist: "home", stories: "home", story: "home", characters: "home", character: "home", screen: "home", book: "home", covers: "library" }[name] || name;
  document.querySelectorAll("#tabs a").forEach((a) => a.classList.toggle("on", a.dataset.tab === tab));
  const y = name === lastView.name && a1 === lastView.a1 ? window.scrollY : 0;
  view.innerHTML = V[name](a1, a2);
  window.scrollTo(0, y); lastView = { name, a1 };
  hydrateThumbs();
  const pk = $("#picker"); if (pk) pk.onchange = () => importFiles(pk.files);
  const q = $("#q");
  if (q) { q.oninput = () => { $("#qres").innerHTML = searchResults(q.value); hydrateThumbs(); history.replaceState(null, "", "#/search/" + encodeURIComponent(q.value)); }; if (!a1) q.focus(); }
  const si = $("#storeInfo");
  if (si && navigator.storage && navigator.storage.estimate) {
    const e = await navigator.storage.estimate(), pers = navigator.storage.persisted ? await navigator.storage.persisted() : false;
    si.textContent = `Using ${(e.usage / 1e9).toFixed(1)} GB of about ${(e.quota / 1e9).toFixed(0)} GB available to this app. ${pers ? "Storage is marked as permanent." : ""}`;
  }
}
let lastView = {};
view.addEventListener("click", (e) => {
  const t = e.target.closest("[data-play],[data-resume],[data-rctx],[data-story],[data-remove],[data-ck],[data-tog],[data-fav],[data-unmark],[data-qt]"); if (!t) return;
  e.preventDefault();
  const d = t.dataset;
  if (d.remove) return removeBook(d.remove);
  if (d.tog) { toggleRead(d.tog); return render(); }
  if (d.fav) { if (fav[d.fav]) delete fav[d.fav]; else fav[d.fav] = Date.now(); save("fav", fav); return render(); }
  if (d.unmark) { const [id, pg] = d.unmark.split("|"); marks = marks.filter((m) => !(m.id === id && m.page === +pg)); save("marks", marks); return render(); }
  if (d.qt) { searchTab = +d.qt; document.querySelectorAll("#qtabs a").forEach((a) => a.classList.toggle("on", a === t)); $("#qres").innerHTML = searchResults($("#q").value); return hydrateThumbs(); }
  if (d.rctx) return resumeCtx(d.rctx);
  if (d.story) { const r = storySegs(d.story); return r && Reader.open(r.segs, 0, null, r.name, r.src); }
  if (d.ck) { const r = ckSegs(...d.ck.split("|")); return r && Reader.open(r.segs, r.si, null, r.name, r.src); }
  const b = byId(d.play || d.resume); if (!b) return;
  openBook(b, d.resume ? prog[b.id].page : +d.page);
});

// ---------- reader ----------
const Reader = {
  segs: [], si: 0, page: 0, urls: new Map(), ctx: "", src: null,
  el: $("#reader"), img: $("#page"),
  async open(segs, si, page, ctx, src) {
    this.segs = segs; this.si = si; this.ctx = ctx || ""; this.src = (ctx && src) || null;
    this.page = page ?? segs[si].start;
    this.el.hidden = false; document.body.classList.add("reading");
    $("#chrome").classList.remove("on"); $("#sheet").hidden = true;
    await this.show();
  },
  close() {
    this.el.hidden = true; document.body.classList.remove("reading");
    for (const u of this.urls.values()) u.then((x) => URL.revokeObjectURL(x));
    this.urls.clear(); this.img.removeAttribute("src"); render();
  },
  seg() { return this.segs[this.si]; },
  url(id, p) {
    const k = id + "/" + p;
    if (!this.urls.has(k)) this.urls.set(k, pageBlob(id, p).then((bl) => URL.createObjectURL(bl)));
    return this.urls.get(k);
  },
  leave(page) {                      // stop following the checklist / path and read on in this book
    const b = byId(this.seg().id); this.segs = bookSegs(b); this.si = Math.max(0, this.segs.findIndex((g) => page >= g.start && page <= g.end)); this.ctx = ""; this.src = null; this.page = page; this.show();
  },
  bookNext() {                       // the next issue in this book, whatever list is being followed
    const b = byId(this.seg().id), o = readingOrder(b).order; let ci = chapterAt(b, this.page);
    while (ci > 0 && b.keys[ci - 1] === b.keys[ci]) ci--;
    const n = o.slice(o.indexOf(ci) + 1).find((x) => !isExtra(b, x));
    return n != null ? { page: b.chapters[n].page, label: b.chapters[n].label } : null;
  },
  nextTarget() {                     // the next issue: inside this segment, or the start of the next one
    const s = this.seg(), b = byId(s.id), ci = chapterAt(b, this.page);
    let n = ci + 1; while (n < b.chapters.length && b.keys[n] === b.keys[ci]) n++;
    if (n < b.chapters.length && b.chapters[n].page <= s.end) return { si: this.si, page: b.chapters[n].page, label: b.chapters[n].label };
    if (this.si + 1 < this.segs.length) { const ns = this.segs[this.si + 1], nb = byId(ns.id); return { si: this.si + 1, page: ns.start, label: nb.chapters[chapterAt(nb, ns.start)].label }; }
    return null;
  },
  async show() {
    const s = this.seg(), b = byId(s.id); if (!b) return this.close();
    const myPage = this.page, mySi = this.si;
    const u = await this.url(s.id, this.page);
    if (myPage !== this.page || mySi !== this.si) return;
    this.img.src = u;
    // keep only the pages around the current one in memory
    const keep = new Set([-1, 0, 1, 2].map((d) => s.id + "/" + (this.page + d)));
    for (const [k, v] of this.urls) if (!keep.has(k)) { v.then((x) => URL.revokeObjectURL(x)); this.urls.delete(k); }
    if (this.page < s.end) this.url(s.id, this.page + 1);
    if (this.page > s.start) this.url(s.id, this.page - 1);
    const ci = chapterAt(b, this.page);
    $("#rBook").textContent = this.ctx ? `${this.ctx} · in ${b.title}` : b.title;
    $("#reader").classList.toggle("inctx", !!this.ctx);
    $("#rIssue").textContent = b.chapters[ci].label;
    const sl = $("#rSlider"); sl.min = s.start; sl.max = s.end; sl.value = this.page;
    $("#rCount").textContent = `Page ${this.page - s.start + 1} of ${s.end - s.start + 1}`;
    const nt = this.nextTarget(), nb = $("#rNext");
    nb.hidden = !nt; if (nt) nb.textContent = `Next: ${nt.label} ›`;
    $("#rMark").classList.toggle("on", marks.some((m) => m.id === b.id && m.page === this.page));
    const p = prog[b.id] || { max: -1 };
    prog[b.id] = { page: this.page, max: Math.max(p.max, this.page), t: Date.now(), ...(this.src ? { via: this.src.key } : {}) }; saveProg();
    if (this.src) { ctxs[this.src.key] = { kind: this.src.kind, ref: this.src.ref, name: this.ctx, id: b.id, page: this.page, t: Date.now() }; save("ctxs", ctxs); }
    if (this.page === chapterEnd(b, ci) && !read[b.keys[ci]] && !isExtra(b, ci)) { read[b.keys[ci]] = Date.now(); saveRead(); }
  },
  flash(msg) { const f = $("#flash"); f.textContent = msg; f.classList.add("on"); clearTimeout(this.ft); this.ft = setTimeout(() => f.classList.remove("on"), 1600); },
  next() {
    const s = this.seg(), b = byId(s.id);
    if (this.page < s.end) {
      const before = chapterAt(b, this.page); this.page++;
      const after = chapterAt(b, this.page); if (after !== before) this.flash(b.chapters[after].label);
    } else if (this.si < this.segs.length - 1) {
      this.si++; this.page = this.seg().start; const nb = byId(this.seg().id);
      this.flash(nb.chapters[chapterAt(nb, this.page)].label);
    } else return this.end();
    this.show();
  },
  prev() {
    const s = this.seg();
    if (this.page > s.start) this.page--;
    else if (this.si > 0) { this.si--; this.page = this.seg().end; }
    else return;
    this.show();
  },
  jumpNext() { const nt = this.nextTarget(); if (!nt) return this.end(); this.si = nt.si; this.page = nt.page; this.flash(nt.label); this.show(); },
  toggleMark() {
    const b = byId(this.seg().id), i = marks.findIndex((m) => m.id === b.id && m.page === this.page);
    if (i >= 0) { marks.splice(i, 1); this.flash("Bookmark removed"); }
    else { marks.push({ id: b.id, page: this.page, label: b.chapters[chapterAt(b, this.page)].label, t: Date.now() }); this.flash(`Bookmark saved · page ${this.page + 1}`); }
    save("marks", marks); $("#rMark").classList.toggle("on", i < 0);
  },
  end() {
    const s = this.seg(), b = byId(s.id), order = timelineOrder(), nb = !this.ctx ? order[order.indexOf(b) + 1] : null, bn = this.ctx ? this.bookNext() : null;
    if (this.src) { delete ctxs[this.src.key]; save("ctxs", ctxs); }   // finished: drop it from Continue reading
    const sh = $("#sheet");
    sh.innerHTML = `<div class="endcard"><h2>You've reached the end${this.ctx ? " of the " + esc(this.ctx) : " of " + esc(b.title)}</h2>` +
      (nb ? `<p>Next in the timeline:</p><button class="btn primary" data-next="${nb.id}">${esc(nb.title)}</button>` : "") +
      (bn ? `<p>Or read on in ${esc(b.title)}:</p><button class="btn primary" data-leave="${bn.page}">${esc(bn.label)}</button>` : "") +
      `<button class="btn" data-close>Close</button></div>`;
    sh.hidden = false;
  },
  issues() {
    const b = byId(this.seg().id), cur = chapterAt(b, this.page), sh = $("#sheet");
    let top = "";
    if (this.ctx) {
      // following a checklist or reading path: say so, list it, and offer the book's own next issue when it differs
      const nt = this.nextTarget(), bn = this.bookNext(), differs = bn && (!nt || nt.si !== this.si || nt.page !== bn.page);
      top = `<div class="ctxbox"><small>Next issue follows the</small><b>${esc(this.ctx)}</b>` +
        `<p>Next here: ${nt ? esc(nt.label) : "this is the last one"}</p>` +
        (differs ? `<button class="btn" data-leave="${bn.page}">Read on in this book instead: ${esc(bn.label)} ›</button>` : "") + `</div>` +
        `<h3 class="shh">${esc(this.ctx.replace(/ (checklist|reading path)/, ""))}</h3>` +
        this.segs.map((g, k) => { const gb = byId(g.id), gc = chapterAt(gb, g.start), whole = g.start === 0 && g.end === gb.pages - 1;
          return `<a href="javascript:void 0" data-seg="${k}" class="${k === this.si ? "cur" : ""} ${!whole && isRead(gb, gc) ? "read" : ""}">${esc(whole ? gb.title : gb.chapters[gc].label)}${whole ? "" : `<small>${esc(gb.title)}</small>`}</a>`; }).join("") +
        `<h3 class="shh">All of ${esc(b.title)}</h3>`;
    }
    sh.innerHTML = `<div class="list"><div class="sh"><h2>${this.ctx ? "Issues" : esc(b.title)}</h2><button class="btn" data-close>Done</button></div>` + top +
      b.chapters.map((c, i) => `<a href="javascript:void 0" data-jump="${c.page}" class="${!this.ctx && i === cur ? "cur" : ""} ${isRead(b, i) ? "read" : ""}">${esc(c.label)}</a>`).join("") + `</div>`;
    sh.hidden = false;
    const curEl = sh.querySelector(".cur"); if (curEl) curEl.scrollIntoView({ block: "center" });
  },
};
$("#rClose").onclick = () => Reader.close();
$("#rIssues").onclick = () => Reader.issues();
$("#rMark").onclick = () => Reader.toggleMark();
$("#rNext").onclick = () => Reader.jumpNext();
$("#rSlider").oninput = (e) => { Reader.page = +e.target.value; Reader.show(); };
$("#sheet").addEventListener("click", (e) => {
  const t = e.target.closest("[data-jump],[data-next],[data-close],[data-leave],[data-seg]"); if (!t) return;
  $("#sheet").hidden = true;
  if (t.dataset.jump != null) {
    const b = byId(Reader.seg().id), p = +t.dataset.jump, s = Reader.seg();
    if (p < s.start || p > s.end) return Reader.leave(p);
    Reader.page = p; Reader.show();
  } else if (t.dataset.leave != null) { Reader.leave(+t.dataset.leave);
  } else if (t.dataset.seg != null) { Reader.si = +t.dataset.seg; Reader.page = Reader.seg().start; Reader.show();
  } else if (t.dataset.next) openBook(byId(t.dataset.next), 0);
});
(() => {
  const st = $("#stage"); let x0 = null, y0 = 0, t0 = 0;
  st.addEventListener("pointerdown", (e) => { x0 = e.clientX; y0 = e.clientY; t0 = Date.now(); });
  st.addEventListener("pointerup", (e) => {
    if (x0 == null || !$("#sheet").hidden) return;
    const dx = e.clientX - x0, dy = e.clientY - y0; x0 = null;
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) return dx < 0 ? Reader.next() : Reader.prev();
    if (Math.abs(dx) < 10 && Math.abs(dy) < 10 && Date.now() - t0 < 500) {
      const w = window.innerWidth;
      if (e.clientX < w * 0.3) Reader.prev(); else if (e.clientX > w * 0.7) Reader.next(); else $("#chrome").classList.toggle("on");
    }
  });
  document.addEventListener("keydown", (e) => {
    if (Reader.el.hidden) return;
    if (e.key === "ArrowRight" || e.key === " ") Reader.next();
    else if (e.key === "ArrowLeft") Reader.prev();
    else if (e.key === "Escape") Reader.close();
  });
})();

// ---------- start ----------
window.addEventListener("hashchange", render);
(async () => {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  catalog = await readJSON("catalog.json");
  buildIndex();
  render();
})();

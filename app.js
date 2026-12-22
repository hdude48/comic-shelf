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
W.onerror = (e) => { for (const id in pending) { pending[id].rej(new Error("The copier stopped" + (e.message ? ": " + e.message : ""))); delete pending[id]; } };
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
// The list of books and the reading progress live in two places: localStorage, and a copy next to the comics.
// A device that fills up can lose localStorage while the comics themselves are fine. The copy alternates
// between two files, so a write that fails on a full device never damages the last good one.
const Safe = {
  USER: ["prog", "read", "fav", "marks", "ctxs", "setupDone"], at: {}, slot: { books: 0, user: 0 }, timer: {}, chain: Promise.resolve(), ready: false,
  group(k) { return k === "books" ? "books" : this.USER.includes(k) ? "user" : ""; },
  touch(k) {
    const g = this.group(k); if (!g || !this.ready) return;
    this.at[g] = Date.now(); try { localStorage.setItem("at-" + g, this.at[g]); } catch {}
    clearTimeout(this.timer[g]); this.timer[g] = setTimeout(() => this.flush(g), 800);
  },
  flush(g) {
    clearTimeout(this.timer[g]); this.timer[g] = 0;
    const v = g === "books" ? { books } : { prog, read, fav, marks, ctxs, setupDone: LS("setupDone", false) }, body = { t: this.at[g], v };
    const job = () => { const n = this.slot[g]; return writeJSON(`state/${g}-${n}.json`, body).then(() => { this.slot[g] = 1 - n; }).catch(() => {}); };
    return (this.chain = this.chain.then(job));
  },
  async restore() {
    for (const g of ["books", "user"]) {
      const c = (await Promise.all([0, 1].map(async (n) => ({ n, d: await readJSON(`state/${g}-${n}.json`) })))).filter((x) => x.d && x.d.v).sort((a, b) => b.d.t - a.d.t)[0];
      if (!c) continue;
      this.slot[g] = 1 - c.n;
      if (c.d.t <= LS("at-" + g, 0)) continue;
      const v = c.d.v;
      if (g === "books") books = v.books;
      else ({ prog, read, fav, marks, ctxs } = v);
      for (const k in v) { try { localStorage.setItem(k, JSON.stringify(v[k])); } catch {} }
      try { localStorage.setItem("at-" + g, c.d.t); } catch {}
    }
    this.ready = true;
  },
};
document.addEventListener("visibilitychange", () => { if (document.hidden) for (const g in Safe.timer) if (Safe.timer[g]) Safe.flush(g); });
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} Safe.touch(k); };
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
  for (const c of CAT("checklists").filter((x) => x.kind !== "run")) c.paths.forEach((P, p) => {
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
  const url = URL.createObjectURL(blob), img = new Image(), c = document.createElement("canvas");
  try {
    img.src = url; await img.decode();
    let sx = 0, sw = img.naturalWidth; const sh = img.naturalHeight;
    if (sw > sh * 1.1) { sx = Math.floor(sw / 2); sw = sw - sx; } // wraparound cover: keep the front (right) half
    const h = Math.round(sh * w / sw);
    c.width = w; c.height = h;
    c.getContext("2d").drawImage(img, sx, 0, sw, sh, 0, 0, w, h);
    return await new Promise((r) => c.toBlob(r, "image/jpeg", 0.8));
  } finally { URL.revokeObjectURL(url); img.src = ""; c.width = c.height = 0; }   // free the full-size page now: iPads shut an app down for using too much memory
}
async function importEpub(file, status) {
  const title = file.name.replace(/\.epub$/i, "");
  if (title === "All Covers" && !fav[title]) { fav[title] = Date.now(); save("fav", fav); }   // the covers book starts out saved
  const id = slug(title);
  status(`Copying ${title}…`, 0);
  await wcall({ type: "write", path: `books/${id}.epub`, blob: file }, (p) => status(`Copying ${title}…`, p * 0.8));
  delete fileCache[id]; delete idxCache[id];
  const f = await bookFile(id);
  if (f.size !== file.size) throw new Error("didn't copy completely, add it again");
  await indexBook(id, title, f, status);
}
// Reads a stored book's pages and chapters and lists it. "again": the book was indexed before, so only fill in what's missing.
async function indexBook(id, title, f, status, again) {
  const ents = await Zip.entries(f);
  const imgs = Object.keys(ents).filter((n) => /^OEBPS\/images\/p\d+\.jpg$/.test(n)).sort();
  if (!imgs.length) throw new Error(`${title}: no comic pages found`);
  const old = again ? await readJSON(`idx/${id}.json`) : null, has = old && old.o && old.o.length === imgs.length;
  const o = has ? old.o : new Array(imgs.length), s = has ? old.s : new Array(imgs.length);
  if (!has) for (let i = 0; i < imgs.length; i += 64) {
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
  if (!has) await writeJSON(`idx/${id}.json`, { o, s });
  const wanted = [...new Set(chapters.map((c) => c.page))];
  for (let i = 0; i < wanted.length; i++) {
    const p = wanted[i];
    if (again) { const have = await readFile(`thumbs/${id}/${p}.jpg`).catch(() => null); if (have && have.size) continue; }
    try {
      const t = await makeThumb(f.slice(o[p], o[p] + s[p], "image/jpeg"));
      await wcall({ type: "write", path: `thumbs/${id}/${p}.jpg`, blob: t });
    } catch (e) { if (!again) throw e; }                 // a missing cover picture is no reason to leave a book out
    delete thumbCache[id + "/" + p];
    status(`Making covers for ${title}…`, 0.9 + 0.1 * (i / wanted.length));
  }
  books = books.filter((b) => b.id !== id);
  books.push({ id, title, pages: imgs.length, chapters, size: f.size, added: Date.now() });
  saveBooks();
}
// Comics that are stored but missing from the list (the list was lost) are listed again; books whose file is gone are dropped.
async function recoverBooks() {
  const files = new Map();
  try {
    const d = await (await navigator.storage.getDirectory()).getDirectoryHandle("books");
    for await (const h of d.values()) if (h.name.endsWith(".epub")) files.set(h.name.slice(0, -5), (await h.getFile()).size);
  } catch (e) { if (e.name !== "NotFoundError") return; }   // couldn't look: change nothing
  const want = {}, part = [];
  for (const p of (catalog && catalog.setup && catalog.setup.parts) || []) for (const [t, n] of p) want[slug(t)] = n;
  for (const [id, n] of files) if (!byId(id) && (!n || (want[id] && n < want[id]))) part.push(id);   // cut off while copying: only takes up space
  for (const id of part) { try { await wcall({ type: "remove", path: `books/${id}.epub` }); files.delete(id); } catch {} }
  if (part.length) logTry(`cleaned up ${part.length} half-copied`);
  const n0 = books.length; books = books.filter((b) => files.get(b.id) === b.size);
  const dropped = n0 - books.length, titles = {};
  for (const t in (catalog && catalog.collections) || {}) titles[slug(t)] = t;
  const lost = [...files].filter(([id, n]) => n && !byId(id) && (!want[id] || want[id] === n));
  let back = 0;
  for (const [i, [id]] of lost.entries()) {
    view.innerHTML = `<div class="empty setup"><h1>Finding your comics</h1><p>${lost.length} are already on this device. Putting them back on the shelf…</p><progress max="${lost.length}" value="${i}"></progress></div>`;
    try { await indexBook(id, titles[id] || id.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()), await bookFile(id), () => {}, true); back++; } catch {}
  }
  if (lost.length || dropped) { if (dropped) saveBooks(); logTry(`list rebuilt: ${back} of ${lost.length} put back${dropped ? `, ${dropped} missing` : ""}`); }
  if (byTitle("All Covers") && back && !Object.keys(fav).length) { fav["All Covers"] = Date.now(); save("fav", fav); }
}
let importing = false;
async function importFiles(fileList) {
  if (importing) return;
  importing = true; stopWaiting();
  const picked = [...fileList];                          // take the list now, before anything can pause
  logTry(`received ${picked.length} files, ${(picked.reduce((n, f) => n + f.size, 0) / 1e9).toFixed(1)} GB`);
  let lock = null;                                       // keep the screen on: iPad pauses the app when it locks
  const awake = async () => { try { if (navigator.wakeLock && !document.hidden) lock = await navigator.wakeLock.request("screen"); } catch {} };
  document.addEventListener("visibilitychange", awake); awake();   // never wait for it: some iPads don't answer
  const show = (h) => { const box = $("#importStatus"); if (box) box.innerHTML = h; };
  const inSetup = !!$(".setup"), errors = [];
  if (inSetup) document.body.classList.add("busy");
  let done = 0, skipped = 0, full = false;
  show(`<div><b>Found ${picked.filter((f) => /\.epub$/i.test(f.name)).length} comics.</b> Getting ready…</div><progress></progress>`);
  try {
    if (navigator.storage && navigator.storage.persist) await Promise.race([navigator.storage.persist().catch(() => {}), new Promise((ok) => setTimeout(ok, 3000))]);
    const files = picked.filter((f) => !f.name.startsWith("."));
    for (const f of files.filter((f) => /\.json$/i.test(f.name))) {
      try {
        const c = JSON.parse(await f.text());
        if (!c.collections) throw new Error("not a catalog file");
        await writeJSON("catalog.json", c); catalog = c; done++;
      } catch (e) { errors.push(`${f.name}: ${e.message}`); }
    }
    for (const f of files.filter((f) => TILE_RE.test(f.name))) {   // home tile pictures: tile-release.jpg, tile-stories.jpg, ...
      try { await wcall({ type: "write", path: `tiles/${f.name.match(TILE_RE)[1].toLowerCase()}`, blob: f }); done++; } catch (e) { errors.push(`${f.name}: ${e.message}`); }
    }
    await loadTiles();
    // a collection that is already here at the same size is skipped, so an interrupted import just carries on
    const all = files.filter((f) => /\.epub$/i.test(f.name));
    const todo = all.filter((f) => { const b = byTitle(f.name.replace(/\.epub$/i, "")); return !(all.length > 1 && b && b.size === f.size); }).sort((a, b) => a.size - b.size);   // smallest first: more is finished if it gets interrupted
    skipped = all.length - todo.length;
    const total = todo.reduce((n, f) => n + f.size, 0), t0 = Date.now(); let before = 0;
    for (const [n, f] of todo.entries()) {
      const status = (msg, p) => {
        const got = before + f.size * (p || 0), s = (Date.now() - t0) / 1000, left = got > 5e7 ? Math.ceil((total - got) * s / got / 60) : 0;
        show(`<div><b>Adding ${n + 1} of ${todo.length}</b>${left ? ` · about ${left} min left` : ""}</div><progress max="1" value="${total ? got / total : 0}"></progress><div class="now">${esc(msg)}</div>`);
      };
      logTry(`adding ${n + 1} of ${todo.length}: ${f.name.replace(/\.epub$/i, "")}`);
      try { await importEpub(f, status); done++; }
      catch (e) { errors.push(`${f.name}: ${e.message}`); if (/storage space/.test(e.message)) { full = true; break; } }
      before += f.size;
    }
  } catch (e) { errors.push(String(e && e.message || e)); }
  finally {
    importing = false; document.body.classList.remove("busy"); document.removeEventListener("visibilitychange", awake);
    if (lock) lock.release().catch(() => {});
  }
  logTry(`finished: ${done} added, ${skipped} skipped, ${errors.length} failed${errors.length ? " (" + errors[0] + ")" : ""}`);
  buildIndex();
  if (inSetup) {
    setupNote = { done, skipped, full, errors };
    if (location.hash === "#/setup") render(); else location.hash = "#/setup";
    return;
  }
  show(`<div>${done} file(s) added${skipped ? `, ${skipped} already here` : ""}.</div>` + errors.map((e) => `<div class="err">${esc(e)}</div>`).join(""));
  setTimeout(render, errors.length ? 4000 : 800);
}
// From tapping the button until the iPad hands the files over, the app hears nothing (a 5 GB folder takes minutes),
// so show a running clock: it proves the app is alive and says what is being waited for.
let waiting = 0;
// The last few import steps are kept on the device and shown on the setup screen, so a screenshot tells what went wrong.
const APPV = "18";
const logTry = (t) => save("tries", [...LS("tries", []).filter((x, i, a) => !(i === a.length - 1 && /^adding/.test(t) && / adding \d/.test(x))), `${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} ${t}`].slice(-5));
if (/picker opened|received|adding \d/.test(LS("tries", []).slice(-1)[0] || "")) logTry("app restarted before it finished");
async function showDiag() {
  const el = $("#diag"); if (!el) return;
  let n = 0, size = 0, use = "?", cap = "?";
  try { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle("books"); for await (const h of d.values()) { n++; size += (await h.getFile()).size; } } catch {}
  try { const e = await navigator.storage.estimate(); use = (e.usage / 1e9).toFixed(1); cap = (e.quota / 1e9).toFixed(0); } catch {}
  el.innerHTML = `<b>Status</b> · version ${APPV} · folders ${FOLDERS ? "yes" : "no"}<br>Comics inside this app: ${books.length} listed, ${n} stored (${(size / 1e9).toFixed(1)} GB)<br>App storage: ${use} of ${cap} GB` + LS("tries", []).map((t) => `<br>${esc(t)}`).join("");
}
function stopWaiting() { clearInterval(waiting); waiting = 0; const box = $("#importStatus"); if (box) box.innerHTML = ""; }
function startWaiting(folder) {
  stopWaiting(); logTry(`picker opened (${folder ? "folder" : "files"})`); const t0 = Date.now();
  const tick = () => {
    const box = $("#importStatus"); if (!box) return stopWaiting();
    const s = Math.floor((Date.now() - t0) / 1000);
    box.innerHTML = `<div><b>Waiting for the iPad to hand over the files · ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}</b></div><progress></progress><div class="wait">${folder ? "A whole part is about 5 GB and can take 10 minutes or more here. Copying starts by itself." : "Big files take a few minutes. Copying starts by itself."} Keep this screen open.</div>`;
  };
  tick(); waiting = setInterval(tick, 1000);
}
function wirePicker(el) {
  if (!el) return;
  el.onclick = () => { el.value = ""; startWaiting(el.webkitdirectory); };   // cleared so choosing the same folder again still counts
  el.addEventListener("cancel", () => { stopWaiting(); logTry("picker closed, nothing chosen"); showDiag(); });
  el.onchange = () => importFiles(el.files);
}
// ---------- first-time setup ----------
let setupNote = null;
const FOLDERS = "cookieStore" in window || !("ontouchend" in document);   // iPadOS 18.4+ can hand over a whole folder; older ones pick files
function setupState() {
  const P = (catalog && catalog.setup && catalog.setup.parts) || [];
  const has = ([t, n]) => { const b = byTitle(t); return b && b.size === n; };
  const parts = P.map((p) => ({ total: p.length, have: p.filter(has).length, left: p.filter((x) => !has(x)) }));
  return { parts, total: parts.reduce((n, p) => n + p.total, 0), have: parts.reduce((n, p) => n + p.have, 0), next: parts.findIndex((p) => p.have < p.total) };
}
const setupBanner = () => {
  const S = setupState(); if (!S.parts.length || S.next < 0 || LS("setupDone", false)) return "";
  return `<a class="evt setupbar" href="#/setup"><b>Finish setting up</b><small>${S.have} of ${S.total} collections added</small><span class="chev">›</span></a>`;
};
async function removeBook(id) {
  const b = byId(id); if (!b || !confirm(`Remove "${b.title}" from this device?`)) return;
  for (const p of [`books/${id}.epub`, `idx/${id}.json`, `thumbs/${id}`]) await wcall({ type: "remove", path: p });
  books = books.filter((x) => x.id !== id); delete prog[id]; marks = marks.filter((m) => m.id !== id);
  saveBooks(); saveProg(); save("marks", marks); buildIndex(); render();
}

// ---------- small view helpers ----------
// covers from the catalog, for collections and stories that aren't on this device
const catThumb = (kind, k, cls = "cv") => { const src = catalog && catalog.thumbs && catalog.thumbs[kind] && catalog.thumbs[kind][k]; return src ? `<img class="${cls}" src="${src}" alt="">` : `<span class="${cls} ph"></span>`; };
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
  if (!b) return `<div class="brow off">${catThumb("collections", t)}<div class="tx"><b>${esc(t)}</b><small>${esc(extra || m.years || "")} · not on this device</small></div></div>`;
  const pct = bookPct(b);
  return `<a class="brow" href="#/book/${b.id}">${thumb(b)}<div class="tx"><b>${esc(t)}</b><small>${esc(extra || m.years || "")}</small>${pct ? bar(pct) : ""}</div><span class="chev">›</span></a>`;
}
// Home tile pictures are imported with the collections (kept on the device, not in the app's code)
const TILE_RE = /^tile-(release|stories|characters|mcu)\.(jpe?g|png|webp)$/i, TILES = {};
const TILE_POS = { release: "50% 35%", stories: "50% 20%", characters: "50% 30%", mcu: "50% 30%" };
async function loadTiles() {
  for (const k of Object.keys(TILE_POS)) {
    try { const b = await readFile(`tiles/${k}`); if (b && b.size) { if (TILES[k]) URL.revokeObjectURL(TILES[k]); TILES[k] = URL.createObjectURL(b); } } catch {}
  }
}
function tileArt(titles, key) {
  if (key && TILES[key]) return `<img class="tilepic" src="${TILES[key]}" style="object-position:${TILE_POS[key]}" alt="">`;
  let bs = [...new Set(titles.map(byTitle).filter(Boolean))];
  if (!bs.length) bs = books.slice();
  const fill = Array.from({ length: 12 }, (_, i) => bs[(i * 5) % bs.length]); // repeat covers so the collage has no gaps
  return `<div class="art">${fill.map((b) => thumb(b)).join("")}</div>`;
}
const empty = () => V.setup();
function setupView() {
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const wrap = (h) => `<div class="empty setup"><h1>${esc((catalog && catalog.title) || "Welcome to your Marvel Library")}</h1>${h}</div>`;
  if (ios && !(navigator.storage && navigator.storage.estimate)) return wrap(`<p><b>This iPad needs an update first.</b> Open Settings → General → Software Update, install the newest iPadOS, then come back to this page.</p>`);
  if (ios && !navigator.standalone) return wrap(`<p class="step"><i>1</i><span>Tap the <b>Share</b> button at the top of Safari (a square with an arrow pointing up). If you don't see it, tap <b>•••</b> first.</span></p>
    <p class="step"><i>2</i><span>Tap <b>Add to Home Screen</b>, then <b>Add</b>. Leave <b>Open as Web App</b> on if you see it.</span></p>
    <p class="step"><i>3</i><span>Close Safari and open <b>Comic Shelf</b> from the Home Screen. Setup carries on there.</span></p>`);
  const S = setupState(), N = setupNote;
  if (S.parts.length && S.next < 0) return wrap(`<p class="allset">You're all set!</p><p>All ${S.total} collections are on this device and work without the internet. You can unplug the drive.</p>
    <a class="btn primary" href="#/home">Start reading</a><p class="hint">Last thing: restart the iPad once. That frees the space it used while copying.</p>`);
  const part = S.next < 0 ? 1 : S.next + 1, dots = S.parts.map((p, i) => `<li class="${p.have === p.total ? "ok" : i === S.next ? "cur" : ""}">${p.have === p.total ? "✓" : i + 1}<small>${p.have}/${p.total}</small></li>`).join("");
  const note = N ? (N.full ? `<p class="err">The iPad ran out of space. Everything added so far is kept. Close Comic Shelf completely, free up some space, then open it and carry on.</p>`
    : N.errors.length ? `<p class="err">${N.errors.length} couldn't be added. Check the drive is plugged in and choose the same folder again: finished ones are skipped.<br><small>${N.errors.slice(0, 3).map(esc).join("<br>")}</small></p>`
    : !N.done && !N.skipped ? `<p class="err">There were no comics in that folder. Open <b>Comic Shelf</b> on the drive and choose <b>Part ${part}</b>.</p>` : "") : "";
  const how = FOLDERS ? `Tap the button, find the drive on the left, open <b>Comic Shelf</b>, open <b>Part ${part}</b>, then tap <b>Open</b>.`
    : `Tap the button, tap <b>Choose Files</b>, find the drive on the left, open <b>Comic Shelf</b>, open <b>Part ${part}</b>, select every file in it, then tap <b>Open</b>.`;
  const cur = S.parts[S.next], sz = (n) => n >= 1e9 ? (n / 1e9).toFixed(1) + " GB" : Math.round(n / 1e6) + " MB";
  const left = cur && cur.have ? `<div class="left"><b>Still to add from Part ${part}: ${cur.left.length} comics, ${sz(cur.left.reduce((n, x) => n + x[1], 0))}</b><ul>${[...cur.left].sort((a, b) => a[0].localeCompare(b[0])).map(([t, n]) => `<li>${esc(t)} <small>${sz(n)}</small></li>`).join("")}</ul><small>Short on space? Use “Choose files instead” and pick a few of these at a time.</small></div>` : "";
  return wrap(`${dots ? `<ol class="dots">${dots}</ol>` : ""}${note}
    ${left}<div class="pick"><p>${S.have ? `<b>Next: Part ${part} of ${S.parts.length}.</b> ` : "<b>Plug in the drive.</b> "}${how}</p>
    <label class="btn primary">Add Part ${part}<input id="picker" type="file" multiple ${FOLDERS ? "webkitdirectory" : ""} hidden></label>
    ${FOLDERS ? `<p class="hint">After you tap Open, the iPad reads the folder first. That can take several minutes. A running clock appears below while it works.</p>` : ""}</div>
    <div id="importStatus"></div>
    <p class="hint">Keep Comic Shelf open and the drive plugged in while it copies. If it's interrupted, choose the same part again and it carries on where it stopped.</p>
    ${S.have ? `<p class="hint idle">The iPad needs about twice a part's size free while copying. If it says it's full, the comics already added are safe. Free up some space, then carry on.</p>` : ""}
    ${FOLDERS ? `<p class="hint">Folder not working? <label class="lnk">Choose files instead<input id="picker2" type="file" multiple hidden></label></p>` : ""}
    ${books.length ? `<p class="hint"><a href="#/home" data-setupdone>Stop here and start reading</a></p>` : ""}
    <p class="hint" id="diag"></p>`);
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
  if (x.kind === "story" || x.kind === "char") { const s = CAT(x.kind === "story" ? "storylines" : "characters")[+x.ref]; return s ? storyPct(s) : 0; }
  const [id, p] = x.ref.split("|"), c = CAT("checklists").find((y) => y.id === id); if (!c) return 0;
  const st = ckStats(checklistItems(c, +p)); return st.own ? Math.round(100 * st.done / st.own) : 0;
}
// pick a checklist or reading path back up exactly where it was left
function resumeCtx(key) {
  const x = ctxs[key]; if (!x) return;
  const r = x.kind === "ck" ? ckSegs(...x.ref.split("|")) : x.kind === "char" ? charSegs(x.ref) : storySegs(x.ref), b = byId(x.id);
  if (!r) { delete ctxs[key]; save("ctxs", ctxs); return render(); }
  const si = r.segs.findIndex((g) => g.id === x.id && x.page >= g.start && x.page <= g.end);
  if (si < 0) return b ? openBook(b, x.page) : Reader.open(r.segs, 0, null, r.name, r.src);
  Reader.open(r.segs, si, x.page, r.name, r.src);
}
const allItems = (c) => c.paths.flatMap((p, i) => checklistItems(c, i)).filter((x, i, a) => a.findIndex((y) => (y.key || y.label) === (x.key || x.label)) === i);
// one collection laid out like the printed index: year rule, large cover, title, summary, issue bullets in reading order
function pdfEntry(t, dates, note) {
  const b = byTitle(t), m = meta(t), MAX = 8, yr = `<div class="year">${esc(dates || m.years || "")}</div>`;
  if (!b) return `${yr}<div class="pdf off">${catThumb("collections", t)}<div class="tx"><h3>${esc(t)}</h3><p>${esc(m.description || "")}</p><small>Not on this device</small></div></div>`;
  const u = new Set(units(b)), order = readingOrder(b).order.filter((ci) => u.has(ci)), shown = order.slice(0, MAX);
  return `${yr}<div class="pdf"><a href="#/book/${b.id}">${thumb(b, 0, "cv")}</a><div class="tx"><a href="#/book/${b.id}"><h3>${esc(t)}</h3></a><p>${esc(m.description || "")}</p>` +
    (note ? `<p class="note">${esc(note)}</p>` : "") +
    `<ul>${shown.map((ci) => `<li class="${isRead(b, ci) ? "read" : ""}"><a href="javascript:void 0" data-play="${b.id}" data-page="${b.chapters[ci].page}">${esc(b.chapters[ci].label)}</a></li>`).join("")}</ul>` +
    (order.length > MAX ? `<a class="more" href="#/book/${b.id}">and ${order.length - MAX} more ${order.length - MAX === 1 ? "issue" : "issues"} ›</a>` : "") + `</div></div>`;
}
function ckRow(c) {
  const st = ckStats(allItems(c)), pic = allItems(c).map((i) => where(i.key || "")[0]).find(Boolean);
  const tag = c.kind ? `<span class="kind ${c.kind}">${c.kind === "run" ? "Run" : "Event"}</span>` : "";
  const hl = (c.arcs || []).length ? `<p class="hl">Includes ${c.arcs.map((a) => esc(a.name)).join(" · ")}</p>` : "";
  return `<a class="ck" href="#/checklist/${c.id}">${pic ? thumb(pic.b, pic.b.chapters[pic.ci].page) : catThumb("checklists", c.id)}<div class="tx"><em>${tag}${esc(c.years)}</em><b>${esc(c.name)}</b><p>${esc(c.description)}</p>${hl}${st.own ? bar(Math.round(100 * st.done / st.own)) : ""}<small>${st.own ? `${st.done} of ${st.own} read` : "Not on this device yet"} · ${c.paths.length > 1 ? c.paths.length + " reading paths" : st.total + " issues"}</small></div><span class="chev">›</span></a>`;
}
const charName = (c) => c.name.replace(/ \(team\)$/, "").replace(/ and other anthology casts$/, "");
function charSegs(i) {
  const c = CAT("characters")[+i]; if (!c) return null;
  const bs = c.books.map((x) => byTitle(x.book)).filter(Boolean);
  return bs.length ? { segs: bs.flatMap(bookSegs), si: 0, name: `${charName(c)} reading path`, src: { kind: "char", ref: String(i), key: `char:${i}` } } : null;
}
function storyPct(s) { let n = 0, r = 0; for (const x of s.books) { const b = byTitle(x.book); if (!b) continue; const u = units(b); n += u.length; r += u.filter((ci) => isRead(b, ci)).length; } return n ? Math.round(100 * r / n) : 0; }
function ckStats(items) { const own = items.filter((i) => i.key && where(i.key).length); return { own: own.length, done: own.filter((i) => read[i.key]).length, total: items.length }; }

// ---------- views ----------
const V = {
  setup() { return setupView(); },
  home() {
    if (!books.length) return empty();
    const recent = [
      ...books.filter((b) => prog[b.id] && !prog[b.id].hide && !(prog[b.id].via && ctxs[prog[b.id].via])).map((b) => ({ t: prog[b.id].t, b })),
      ...Object.entries(ctxs).filter(([, x]) => byId(x.id)).map(([k, x]) => ({ t: x.t, k, x, b: byId(x.id) })),
    ].sort((a, z) => z.t - a.t).slice(0, 12);
    const cont = recent.map((r) => {
      const b = r.b, pg = r.x ? r.x.page : prog[b.id].page, ci = chapterAt(b, pg);
      if (r.x) return `<a class="card ctx" href="javascript:void 0" data-rctx="${esc(r.k)}"><span class="cx" data-hide="ctx:${esc(r.k)}" role="button" aria-label="Remove from Continue reading">✕</span>${thumb(b, b.chapters[ci].page)}<span class="ctag">${r.x.kind === "ck" ? "Checklist" : "Reading path"}</span>${bar(ctxPct(r.x))}<b>${esc(r.x.name.replace(/ (checklist|reading path)/, ""))}</b><small>${esc(b.chapters[ci].label)}</small></a>`;
      return `<a class="card ctx" href="javascript:void 0" data-resume="${b.id}"><span class="cx" data-hide="book:${b.id}" role="button" aria-label="Remove from Continue reading">✕</span>${thumb(b, b.chapters[ci].page)}${bar(bookPct(b))}<b>${esc(b.title)}</b><small>${esc(b.chapters[ci].label)}</small></a>`;
    });
    const CH = CAT("characters"), SC = CAT("screen");
    const tile = (href, title, sub, titles, key) => `<a class="tile${TILES[key] ? " pic" : ""}" href="${href}">${tileArt(titles, key)}<i class="shade"></i><span class="lbl"><b>${title}</b><small>${sub}</small></span></a>`;
    const favs = books.filter((b) => fav[b.title]).sort((a, b) => fav[b.title] - fav[a.title]).map((b) => card(b));
    return `<header class="top"><h1>${esc((catalog && catalog.title) || "Comic Shelf")}</h1><p class="sub">${books.length} collections on this device</p></header>
      <a class="search" href="#/search">⌕ Search titles, characters or issues</a>` +
      setupBanner() + row("Continue reading", cont) +
      `<h2 class="h2">Browse</h2><div class="tiles">` +
      tile("#/release", "By Release", `All ${Object.keys((catalog && catalog.collections) || {}).filter((t) => t !== "All Covers").length || books.length} collections, oldest first`, timelineOrder().map((b) => b.title), "release") +
      tile("#/stories", "By Stories", `${CAT("checklists").filter((c) => c.canon !== false).length} events &amp; runs · ${CAT("checklists").filter((c) => c.canon === false).length} multiverse`, CAT("checklists").map((c) => (allItems(c).map((i) => where(i.key || "")[0]).find(Boolean) || {}).b).filter(Boolean).map((b) => b.title).reverse(), "stories") +
      tile("#/characters", "By Character", `${CH.length} heroes, villains and teams`, CH.flatMap((c) => c.books.map((x) => x.book)).reverse(), "characters") +
      tile("#/screen", "By MCU", `${SC.length} movies and shows`, SC.flatMap((s) => s.books.map((x) => x.book)).filter((t, i, a) => a.indexOf(t) === i), "mcu") +
      `</div>` + row("Favorites", favs);
  },
  release(f) {
    const all = catalog && catalog.collections ? Object.keys(catalog.collections).filter((t) => t !== "All Covers") : books.map((b) => b.title);
    const list = all.sort((a, z) => startYear(a) - startYear(z) || a.localeCompare(z)).filter((t) => f !== "device" || byTitle(t));
    return head("By Release", ["Home", "#/home"], `Every collection by the year it came out, oldest first. Each one keeps its own issues together.`) +
      (byTitle("All Covers") ? `<div class="acts"><button class="btn" data-play="${byTitle("All Covers").id}" data-page="0">▦ See every cover</button></div>` : "") +
      segs([[`Everything (${all.length})`, "#/release"], [`On this iPad (${all.filter((t) => byTitle(t)).length})`, "#/release/device"]], f === "device" ? 1 : 0) +
      list.map((t) => pdfEntry(t)).join("");
  },
  checklist(id, p) {
    const c = CAT("checklists").find((x) => x.id === id); if (!c) return empty();
    const pi = Math.min(+p || 0, c.paths.length - 1), P = c.paths[pi], items = checklistItems(c, pi), st = ckStats(items);
    const W = ckWhere(items), next = items.findIndex((i) => i.key && where(i.key).length && !read[i.key]);
    let h = head(c.name, ["By Stories", c.canon === false ? "#/stories/multiverse" : "#/stories"], `${esc(c.years)} · ${esc(c.description)}`);
    if (c.paths.length > 1) h += segs(c.paths.map((x, k) => [x.name, `#/checklist/${id}/${k}`]), pi);
    h += `<div class="ckhead"><p>${esc(P.description || "")}</p>${bar(st.own ? Math.round(100 * st.done / st.own) : 0)}<small>${st.done} of ${st.own} owned issues read${st.total > st.own ? ` · ${st.total - st.own} not on this device` : ""}</small>` +
      (next >= 0 ? `<button class="btn primary" data-ck="${id}|${pi}|${next}">${st.done ? "Continue" : "Start"}: ${esc(items[next].label)}</button>` : "") + `</div>`;
    const line = (it, k) => {
      const w = it.key ? W(it.key) : null, done = it.key && read[it.key];
      const badge = it.essential ? `<span class="badge">Essential</span>` : it.optional ? `<span class="badge o">Optional</span>` : "";
      if (!w) {
        const home = it.key && keyHome.get(it.key);
        return `<div class="iss off"><span class="ck0"></span>${home ? catThumb("collections", home[0], "mini") : `<span class="mini ph"></span>`}<div class="tx">${esc(it.label)}${badge}<small>${home ? `In ${esc(home[0])} · not on this device` : "Not in this library"}</small></div></div>`;
      }
      const other = where(it.key).find((x) => x.b !== w.b), also = other ? ` · also in ${esc(other.b.title)}` : "";
      return `<div class="iss ${done ? "read" : ""}"><button class="ck0 ${done ? "on" : ""}" data-tog="${esc(it.key)}" aria-label="Mark read">${done ? "✓" : ""}</button><a class="row1" href="javascript:void 0" data-ck="${id}|${pi}|${k}">${thumb(w.b, w.b.chapters[w.ci].page, "mini")}<div class="tx">${esc(it.label)}${badge}<small>${esc(w.b.title)}${also}</small></div></a></div>`;
    };
    if (P.groups) {
      let k = 0;
      h += P.groups.map((g) => { const s = ckStats(g.items), start = k; const body = g.items.map((it) => line(it, k++)).join("");
        return `<details class="sec${s.own ? "" : " off"}"${s.done && s.done < s.own ? " open" : ""}><summary>${esc(g.name)}<span>${s.own ? `${s.own} issues${s.done ? ` · ${s.done} read` : ""}` : `${s.total} issues · not on this device`}</span></summary>${body}${s.own ? `<button class="btn sm" data-ck="${id}|${pi}|${start}|group">Read ${esc(g.name)}</button>` : ""}</details>`; }).join("");
    } else if (c.kind === "run") {
      const arcAt = new Map((c.arcs || []).map((a, n) => [a.at, n])), ckById = (x) => CAT("checklists").find((y) => y.id === x);
      if (c.arcs && c.arcs.length) h += `<nav class="arcs">${c.arcs.map((a, n) => `<a href="javascript:void 0" data-arc="${n}">${esc(a.name)}</a>`).join("")}</nav>`;
      let body = "", k = 0;
      while (k < items.length) {
        if (arcAt.has(k)) body += `<h3 class="arc" id="arc-${arcAt.get(k)}">${esc(c.arcs[arcAt.get(k)].name)}</h3>`;
        const ev = items[k].event;
        if (ev && ckById(ev)) {                       // a run of tie-in issues: one line that points at the event
          const start = k; while (k + 1 < items.length && items[k + 1].event === ev && !arcAt.has(k + 1)) k++;
          const part = items.slice(start, k + 1), e = ckById(ev), st2 = ckStats(part);
          body += `<details class="tie"><summary><span class="kind event">Event</span><b>Part of ${esc(e.name)}</b><small>${part.length} ${part.length === 1 ? "issue" : "issues"}${st2.done ? ` · ${st2.done} read` : ""} · tap to show</small></summary>` +
            part.map((it, n) => line(it, start + n)).join("") + `<a class="btn sm" href="#/checklist/${e.id}">Open ${esc(e.name)} in its full reading order ›</a></details>`;
        } else body += line(items[k], k);
        k++;
      }
      h += `<div class="list">${body}</div>`;
    } else h += `<div class="list">${items.map(line).join("")}</div>`;
    return h;
  },
  stories(tab) {
    const multi = tab === "multiverse", all = CAT("checklists"), CL = all.filter((c) => (c.canon === false) === multi);
    const yr = (c) => parseInt(c.years, 10) || 0;
    let h = head("By Stories", ["Home", "#/home"]) + segs([[`Canon events & crossovers (${all.filter((c) => c.canon !== false).length})`, "#/stories"], [`Multiverse & non-canon (${all.filter((c) => c.canon === false).length})`, "#/stories/multiverse"]], multi ? 1 : 0);
    if (!CL.length) return h + `<div class="empty"><p>${multi ? "Multiverse stories" : "Event checklists"} come from the catalog file.</p></div>`;
    h += `<p class="route">${multi ? "Alternate universes, possible futures and parodies. They sit outside the main Marvel timeline, so each can be read on its own." : "Every story once, oldest first. <b>Events</b> are crossovers that play straight through across collections. <b>Runs</b> are a series from start to finish, with its famous arcs inside; where a run crosses into an event, it links there instead of repeating it."}</p>`;
    let era = null;
    for (const c of [...CL].sort((a, z) => yr(a) - yr(z) || a.name.localeCompare(z.name))) {
      if (!multi && c.era !== era) { era = c.era; h += `<div class="year">${esc(era)}</div>`; }
      h += ckRow(c);
    }
    return h;
  },
  characters() {
    const CH = CAT("characters");
    let h = head("By Character", ["Home", "#/home"]);
    if (!CH.length) {
      const g = {}; for (const b of books) for (const c of (meta(b.title).characters || ["Other"])) (g[c] = g[c] || []).push(b.title);
      return h + Object.keys(g).sort().map((n) => `<h2 class="h2">${esc(n)}</h2><div class="list">${g[n].map((t) => bookRow(t)).join("")}</div>`).join("");
    }
    return h + `<div class="az">` + CH.map((c, i) => {
      const sub = c.subtitle || (/team/.test(c.name) ? "Team & ensemble" : "");
      const pick = [...c.books].reverse().map((x) => byTitle(x.book)).find(Boolean);
      return `<a class="ch" href="#/character/${i}">${pick ? thumb(pick, 0, "av") : catThumb("collections", c.books[c.books.length - 1].book, "av")}<div class="tx"><b>${esc(charName(c))}</b><small>${esc(sub.charAt(0).toUpperCase() + sub.slice(1))}</small></div><span class="n">${c.books.length}</span></a>`;
    }).join("") + `</div>`;
  },
  character(i) {
    const c = CAT("characters")[+i]; if (!c) return empty();
    const nm = charName(c), own = c.books.filter((x) => byTitle(x.book)), pct = storyPct(c);
    const words = nm.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3);
    const also = CAT("character_shortcuts").filter((s) => words.some((w) => s.name.toLowerCase().includes(w)));
    return head(nm + (c.subtitle ? " — " + c.subtitle : ""), ["By Character", "#/characters"], `${c.books.length} collections in reading order${pct ? ` · ${pct}% read` : ""}`) +
      (own.length ? `<div class="acts"><button class="btn primary" data-char="${i}">Read in order</button></div>` : "") +
      c.books.map((x) => pdfEntry(x.book, x.dates, x.note)).join("") +
      (also.length ? `<h2 class="h2">Also appears in</h2><div class="list">${also.map((s) => `<div class="evt"><b>${esc(s.name)}</b><small>${esc(s.where)}</small></div>`).join("")}</div>` : "");
  },
  screen(tab) {
    const L = tab === "beyond" ? CAT("screen_beyond") : CAT("screen");
    let h = head("By MCU", ["Home", "#/home"]) + segs([[`MCU in release order (${CAT("screen").length})`, "#/screen"], [`Beyond the MCU (${CAT("screen_beyond").length})`, "#/screen/beyond"]], tab === "beyond" ? 1 : 0);
    if (!L.length) return h + `<div class="empty"><p>No film and TV links yet. They come from the catalog file.</p></div>`;
    return h + L.map((s) => `<section class="mcu"><div class="mh"><em>${esc(s.year)}</em><b>${esc(s.title)}</b></div>${s.books.map((x) => {
      const b = byTitle(x.book);
      return b ? `<a class="mb" href="#/book/${b.id}">${thumb(b, 0, "mini")}<div class="tx">${esc(x.book)}<small>${esc(x.note || x.dates)}</small></div></a>`
        : `<div class="mb off">${catThumb("collections", x.book, "mini")}<div class="tx">${esc(x.book)}<small>${esc(x.note || x.dates)} · not on this device</small></div></div>`;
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
    let h = head("Saved", null, "Your favorite collections and bookmarked pages.") + `<h2 class="h2">Favorites</h2>`;
    h += favs.length ? `<div class="grid">${favs.map((b) => card(b)).join("")}</div>` : `<div class="empty small"><p>Tap ♡ on a collection to keep it here.</p></div>`;
    h += `<h2 class="h2">Bookmarks</h2>`;
    const ms = marks.filter((m) => byId(m.id)).sort((a, b) => b.t - a.t);
    h += ms.length ? `<div class="list">${ms.map((m, i) => { const b = byId(m.id);
      return `<div class="iss"><a class="row1" href="javascript:void 0" data-play="${b.id}" data-page="${m.page}">${thumb(b, b.chapters[chapterAt(b, m.page)].page, "mini")}<div class="tx">${esc(m.label)}<small>${esc(b.title)} · page ${m.page + 1}</small></div></a><button class="x" data-unmark="${m.id}|${m.page}" aria-label="Remove">✕</button></div>`; }).join("")}</div>`
      : `<div class="empty small"><p>While reading, tap the bookmark button to save a page here.</p></div>`;
    return h + `<h2 class="h2">Library</h2><div class="list"><a class="evt" href="#/library"><b>Manage library</b><small>${books.length} collections on this device · import new files</small><span class="chev">›</span></a>${byTitle("All Covers") ? `<a class="evt" href="javascript:void 0" data-play="${byTitle("All Covers").id}" data-page="0"><b>All covers: every issue we have</b><small>The full cover collection in one book, ${byTitle("All Covers").pages} pages · pinch to zoom</small><span class="chev">›</span></a>` : ""}<a class="evt" href="#/covers"><b>Covers by collection</b><small>Each issue's cover, for the collections on this device</small><span class="chev">›</span></a></div>`;
  },
  library() {
    const list = [...books].sort((a, b) => a.title.localeCompare(b.title));
    const gb = (n) => n >= 1e9 ? (n / 1e9).toFixed(2) + " GB" : Math.max(1, Math.round(n / 1e6)) + " MB";
    const v = catalog ? (catalog.version === 2 ? `Catalog loaded: ${Object.keys(catalog.collections).length} collections, ${CAT("checklists").length} checklists.` : "An older catalog is loaded: import the new catalog file for eras, checklists and film & TV.") : "No catalog loaded yet.";
    return head("Library", ["Saved", "#/favorites"], `${books.length} collections · ${gb(books.reduce((n, b) => n + b.size, 0))}`) +
      `<section class="panel"><label class="btn primary">Import files<input id="picker" type="file" multiple hidden></label>
      <a class="btn" href="#/setup">Setup</a>
      <p class="hint">Pick collection files (.epub), the catalog file (.json) and the home tile pictures (tile-….jpg). They're copied into this app, so they stay on this device and work offline. Collections that are already here are skipped; to replace one, import it on its own.</p>
      <p class="hint">${esc(v)}</p><div id="importStatus"></div><p class="hint" id="storeInfo"></p>
      <button class="btn" data-clearhist>Clear reading history</button><p class="hint">Empties Continue reading and marks every issue unread. Saved collections and bookmarks stay.</p></section>
      <h2 class="h2">All collections (A–Z)</h2><div class="list">${list.map((b) => `<div class="line"><a href="#/book/${b.id}">${esc(b.title)}</a><span class="yr">${gb(b.size)}</span><button class="x" data-remove="${b.id}" aria-label="Remove">✕</button></div>`).join("")}</div>`;
  },
  covers() {
    return head("Covers by collection", ["Saved", "#/favorites"]) + timelineOrder().filter((b) => b.title !== "All Covers").map((b) =>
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
  const tab = { home: "home", setup: "home", release: "home", checklist: "home", stories: "home", characters: "home", character: "home", screen: "home", book: "home", covers: "favorites", library: "favorites" }[name] || name;
  document.querySelectorAll("#tabs a").forEach((a) => a.classList.toggle("on", a.dataset.tab === tab));
  const y = name === lastView.name && a1 === lastView.a1 ? window.scrollY : 0;
  view.innerHTML = V[name](a1, a2);
  window.scrollTo(0, y); lastView = { name, a1 };
  hydrateThumbs();
  wirePicker($("#picker"));
  wirePicker($("#picker2")); showDiag();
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
  if (e.target.closest("[data-clearhist]")) {
    if (confirm("Clear all reading history? Continue reading empties and every issue goes back to unread.")) { prog = {}; read = {}; ctxs = {}; saveProg(); saveRead(); save("ctxs", ctxs); render(); }
    return;
  }
  if (e.target.closest("[data-setupdone]")) save("setupDone", true);
  const h = e.target.closest("[data-hide]");
  if (h) {                       // remove from Continue reading; progress is kept, and reading it again brings it back
    e.preventDefault(); e.stopPropagation();
    const [kind, k] = h.dataset.hide.split(/:(.*)/);
    if (kind === "ctx") { const id = ctxs[k] && ctxs[k].id; delete ctxs[k]; save("ctxs", ctxs); if (id && prog[id] && prog[id].via === k) prog[id].hide = true; }
    else if (prog[k]) prog[k].hide = true;
    saveProg(); render(); return;
  }
  const t = e.target.closest("[data-play],[data-resume],[data-rctx],[data-story],[data-char],[data-arc],[data-remove],[data-ck],[data-tog],[data-fav],[data-unmark],[data-qt]"); if (!t) return;
  e.preventDefault();
  const d = t.dataset;
  if (d.remove) return removeBook(d.remove);
  if (d.tog) { toggleRead(d.tog); return render(); }
  if (d.fav) { if (fav[d.fav]) delete fav[d.fav]; else fav[d.fav] = Date.now(); save("fav", fav); return render(); }
  if (d.unmark) { const [id, pg] = d.unmark.split("|"); marks = marks.filter((m) => !(m.id === id && m.page === +pg)); save("marks", marks); return render(); }
  if (d.qt) { searchTab = +d.qt; document.querySelectorAll("#qtabs a").forEach((a) => a.classList.toggle("on", a === t)); $("#qres").innerHTML = searchResults($("#q").value); return hydrateThumbs(); }
  if (d.arc != null) { const el = document.getElementById("arc-" + d.arc); if (el) el.scrollIntoView({ behavior: "smooth", block: "start" }); return; }
  if (d.rctx) return resumeCtx(d.rctx);
  if (d.char) { const r = charSegs(d.char); return r && Reader.open(r.segs, 0, null, r.name, r.src); }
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
    if (this.img.dataset.at !== s.id + "/" + this.page) { Zoom.reset(); this.img.dataset.at = s.id + "/" + this.page; }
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
// page gestures: swipe or tap the edges to turn; pinch, double-tap or ctrl+wheel to zoom; drag to look around while zoomed
const Zoom = {
  s: 1, tx: 0, ty: 0,
  apply(anim) {
    const img = $("#page"); img.classList.toggle("anim", !!anim);
    // keep the page from sliding off screen
    const st = $("#stage"), mx = Math.max(0, (img.offsetWidth * this.s - st.clientWidth) / 2), my = Math.max(0, (img.offsetHeight * this.s - st.clientHeight) / 2);
    this.tx = Math.min(mx, Math.max(-mx, this.tx)); this.ty = Math.min(my, Math.max(-my, this.ty));
    img.style.transform = this.s === 1 ? "" : `translate(${this.tx}px, ${this.ty}px) scale(${this.s})`;
    $("#reader").classList.toggle("zoomed", this.s > 1);
  },
  reset() { this.s = 1; this.tx = 0; this.ty = 0; this.apply(); },
  // zoom to scale s2 keeping the page point under screen point (px, py) where it is
  at(px, py, s2, anim) {
    const st = $("#stage").getBoundingClientRect(), cx = st.left + st.width / 2, cy = st.top + st.height / 2;
    s2 = Math.min(5, Math.max(1, s2));
    const qx = (px - cx - this.tx) / this.s, qy = (py - cy - this.ty) / this.s;
    this.s = s2; this.tx = px - cx - s2 * qx; this.ty = py - cy - s2 * qy;
    if (s2 === 1) { this.tx = 0; this.ty = 0; }
    this.apply(anim);
  },
};
(() => {
  const st = $("#stage"), P = new Map();
  let start = null, pinch = null, lastTap = 0, tapTimer = null, moved = false;
  const mid = () => { const [a, b] = [...P.values()]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) }; };
  st.addEventListener("pointerdown", (e) => {
    try { st.setPointerCapture(e.pointerId); } catch {}
    P.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (P.size === 1) { start = { x: e.clientX, y: e.clientY, t: Date.now(), tx: Zoom.tx, ty: Zoom.ty }; moved = false; }
    if (P.size === 2) { const m = mid(); pinch = { ...m, s: Zoom.s, tx: Zoom.tx, ty: Zoom.ty }; moved = true; }
  });
  st.addEventListener("pointermove", (e) => {
    if (!P.has(e.pointerId)) return;
    P.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (P.size === 2 && pinch) {
      const m = mid(); Zoom.s = pinch.s; Zoom.tx = pinch.tx; Zoom.ty = pinch.ty;
      Zoom.at(pinch.x, pinch.y, Math.max(0.6, pinch.s * m.d / pinch.d));      // scale around where the fingers started
      Zoom.tx += m.x - pinch.x; Zoom.ty += m.y - pinch.y; Zoom.apply();          // and follow them as they move
    } else if (P.size === 1 && start) {
      const dx = e.clientX - start.x, dy = e.clientY - start.y;
      if (Math.abs(dx) > 8 || Math.abs(dy) > 8) moved = true;
      if (Zoom.s > 1) { Zoom.tx = start.tx + dx; Zoom.ty = start.ty + dy; Zoom.apply(); }
    }
  });
  const up = (e) => {
    if (!P.has(e.pointerId)) return;
    P.delete(e.pointerId);
    if (pinch) {
      if (P.size === 1) { const [p] = [...P.values()]; start = { x: p.x, y: p.y, t: 0, tx: Zoom.tx, ty: Zoom.ty }; }
      if (P.size === 0) { pinch = null; start = null; if (Zoom.s < 1.05) { Zoom.s = 1; Zoom.tx = 0; Zoom.ty = 0; Zoom.apply(true); } }
      return;
    }
    if (!start || !$("#sheet").hidden) { start = null; return; }
    const dx = e.clientX - start.x, dy = e.clientY - start.y, quick = Date.now() - start.t < 500; start = null;
    if (Zoom.s === 1 && Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) return dx < 0 ? Reader.next() : Reader.prev();
    if (moved || !quick) return;
    const now = Date.now(), x = e.clientX, y = e.clientY;
    if (now - lastTap < 300) {                       // double tap: zoom in on that spot, or back out
      clearTimeout(tapTimer); lastTap = 0;
      return Zoom.s > 1 ? Zoom.at(x, y, 1, true) : Zoom.at(x, y, 2.5, true);
    }
    lastTap = now;
    tapTimer = setTimeout(() => {                    // single tap, once it's clear it wasn't a double tap
      const w = window.innerWidth;
      if (Zoom.s > 1) return $("#chrome").classList.toggle("on");
      if (x < w * 0.3) Reader.prev(); else if (x > w * 0.7) Reader.next(); else $("#chrome").classList.toggle("on");
    }, 260);
  };
  st.addEventListener("pointerup", up); st.addEventListener("pointercancel", up);
  st.addEventListener("wheel", (e) => { if (!e.ctrlKey) return; e.preventDefault(); Zoom.at(e.clientX, e.clientY, Zoom.s * (e.deltaY < 0 ? 1.15 : 1 / 1.15)); }, { passive: false });
  document.addEventListener("gesturestart", (e) => e.preventDefault());   // stop iPad Safari zooming the whole app
  window.addEventListener("resize", () => Zoom.apply());
  document.addEventListener("keydown", (e) => {
    if (Reader.el.hidden) return;
    if (e.key === "ArrowRight" || e.key === " ") Reader.next();
    else if (e.key === "ArrowLeft") Reader.prev();
    else if (e.key === "Escape") Reader.close();
  });
})();

// ---------- start ----------
window.addEventListener("hashchange", () => { if (Safe.started) render(); });
(async () => {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  catalog = await readJSON("catalog.json");
  await loadTiles();
  await Safe.restore();
  await recoverBooks(); Safe.started = true;
  buildIndex();
  render();
})();

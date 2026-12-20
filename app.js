// Comic Shelf: an offline comic library. Collections are EPUB files kept in the app's private
// storage on the device; a catalog file adds years, characters, storylines and descriptions.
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

let books = JSON.parse(localStorage.getItem("books") || "[]");
let prog = JSON.parse(localStorage.getItem("prog") || "{}");
let catalog = null;
const saveBooks = () => localStorage.setItem("books", JSON.stringify(books));
const saveProg = () => localStorage.setItem("prog", JSON.stringify(prog));
const byId = (id) => books.find((b) => b.id === id);
const byTitle = (t) => books.find((b) => b.title === t);
const meta = (b) => (catalog && catalog.collections && catalog.collections[b.title]) || {};
const slug = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "book";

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

// ---------- book structure ----------
const chapterEnd = (b, ci) => (ci + 1 < b.chapters.length ? b.chapters[ci + 1].page - 1 : b.pages - 1);
function chapterAt(b, page) { let c = 0; b.chapters.forEach((ch, i) => { if (ch.page <= page) c = i; }); return c; }
const chapterByLabel = (b, label) => b.chapters.findIndex((c) => c.label === label);
function isRead(b, ci) { const p = prog[b.id]; return !!p && p.max >= chapterEnd(b, ci); }
const startYear = (b) => { const m = meta(b); return m.start ?? (parseInt(m.years, 10) || 9999); };
const timelineOrder = () => [...books].sort((a, b) => startYear(a) - startYear(b) || a.title.localeCompare(b.title));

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
  if (box) box.innerHTML = `<div>${done} file(s) added.</div>` + errors.map((e) => `<div class="err">${esc(e)}</div>`).join("");
  setTimeout(render, errors.length ? 4000 : 800);
}
async function removeBook(id) {
  const b = byId(id); if (!b || !confirm(`Remove "${b.title}" from this device?`)) return;
  for (const p of [`books/${id}.epub`, `idx/${id}.json`, `thumbs/${id}`]) await wcall({ type: "remove", path: p });
  books = books.filter((x) => x.id !== id); delete prog[id]; saveBooks(); saveProg(); render();
}

// ---------- views ----------
function cover(b, page = 0, cls = "cv") { return `<img class="${cls}" data-thumb="${b.id}/${page}" alt="">`; }
function hydrateThumbs() {
  const io = new IntersectionObserver((es) => es.forEach(async (e) => {
    if (!e.isIntersecting) return; io.unobserve(e.target);
    const [id, p] = e.target.dataset.thumb.split("/"); e.target.src = await thumbURL(id, p);
  }), { rootMargin: "400px" });
  view.querySelectorAll("img[data-thumb]").forEach((i) => io.observe(i));
}
const card = (b) => {
  const p = prog[b.id], pct = p ? Math.round(100 * (p.max + 1) / b.pages) : 0;
  return `<a class="card" href="#/book/${b.id}">${cover(b)}${pct ? `<i class="bar" style="width:${pct}%"></i>` : ""}<span>${esc(b.title)}</span></a>`;
};
const row = (title, list) => list.length ? `<section class="row"><h2>${esc(title)}</h2><div class="scroller">${list.map(card).join("")}</div></section>` : "";
function characterGroups() {
  const order = (catalog && catalog.characters) || [], groups = {};
  for (const b of books) for (const c of (meta(b).characters || ["Other"])) (groups[c] = groups[c] || []).push(b);
  const names = [...order.filter((c) => groups[c]), ...Object.keys(groups).filter((c) => !order.includes(c)).sort()];
  return names.map((n) => [n, groups[n].sort((a, b) => startYear(a) - startYear(b) || a.title.localeCompare(b.title))]);
}
function empty() {
  return `<div class="empty"><h1>Your comic shelf is empty</h1><p>Go to Library and tap Import to add your collections (.epub files) and the catalog file.</p><a class="btn primary" href="#/library">Go to Library</a></div>`;
}
const V = {
  home() {
    if (!books.length) return empty();
    const recent = books.filter((b) => prog[b.id]).sort((a, b) => prog[b.id].t - prog[a.id].t).slice(0, 12);
    const cont = recent.length ? `<section class="row"><h2>Continue reading</h2><div class="scroller">${recent.map((b) => {
      const p = prog[b.id], ci = chapterAt(b, p.page);
      return `<a class="card" href="javascript:void 0" data-resume="${b.id}">${cover(b, b.chapters[ci].page)}<i class="bar" style="width:${Math.round(100 * (p.max + 1) / b.pages)}%"></i><span>${esc(b.title)}</span><small>${esc(b.chapters[ci].label)}</small></a>`;
    }).join("")}</div></section>` : "";
    return `<header class="hero"><h1>${esc((catalog && catalog.title) || "Comic Shelf")}</h1><p>${books.length} collections · ${books.reduce((n, b) => n + b.chapters.length, 0)} chapters</p></header>` +
      cont + characterGroups().map(([n, l]) => row(n, l)).join("");
  },
  timeline() {
    if (!books.length) return empty();
    let last = null, h = `<header class="hero"><h1>Timeline</h1></header><div class="tl">`;
    for (const b of timelineOrder()) {
      const m = meta(b), label = m.years || "Undated";
      if (label !== last) { h += `<h3 class="year"><span>${esc(label)}</span></h3>`; last = label; }
      h += `<article class="tle"><a href="#/book/${b.id}">${cover(b)}</a><div><a href="#/book/${b.id}"><h2>${esc(b.title)}</h2></a>${m.description ? `<p>${esc(m.description)}</p>` : ""}<ul>` +
        b.chapters.map((c, i) => `<li class="${isRead(b, i) ? "read" : ""}"><a href="javascript:void 0" data-play="${b.id}" data-page="${c.page}">${esc(c.label)}</a></li>`).join("") + `</ul></div></article>`;
    }
    return h + "</div>";
  },
  characters() {
    if (!books.length) return empty();
    return `<header class="hero"><h1>Characters</h1></header>` + characterGroups().map(([n, l]) =>
      `<section class="grp"><h2>${esc(n)}</h2>${l.map((b) => `<a class="line" href="#/book/${b.id}"><span class="yr">${esc(meta(b).years || "")}</span><span>${esc(b.title)}</span></a>`).join("")}</section>`).join("");
  },
  storylines() {
    const S = (catalog && catalog.storylines) || [];
    if (!S.length) return `<header class="hero"><h1>Storylines</h1></header><div class="empty"><p>No storylines yet. They come from the catalog file.</p></div>`;
    return `<header class="hero"><h1>Storylines</h1></header>` + S.map((s, si) => {
      const items = resolveStory(s);
      return `<section class="story"><div class="sh"><h2>${esc(s.name)}</h2>${items.some((x) => x.b) ? `<button class="btn primary" data-story="${si}" data-from="0">Start reading</button>` : ""}</div>${s.description ? `<p>${esc(s.description)}</p>` : ""}<ol>` +
        items.map((x, k) => x.b ? `<li><a href="javascript:void 0" data-story="${si}" data-from="${k}">${cover(x.b, x.start, "mini")}<span><b>${esc(x.label)}</b><small>${esc(x.b.title)}</small></span></a></li>`
          : `<li class="missing"><span><b>${esc(x.label)}</b><small>Not in this library</small></span></li>`).join("") + `</ol></section>`;
    }).join("");
  },
  library() {
    const list = [...books].sort((a, b) => a.title.localeCompare(b.title));
    const gb = (n) => n >= 1e9 ? (n / 1e9).toFixed(2) + " GB" : Math.max(1, Math.round(n / 1e6)) + " MB";
    return `<header class="hero"><h1>Library</h1><p>${books.length} collections · ${gb(books.reduce((n, b) => n + b.size, 0))}</p></header>
      <section class="panel"><label class="btn primary">Import files<input id="picker" type="file" multiple hidden></label>
      <a class="btn" href="#/covers">All covers</a>
      <p class="hint">Pick collection files (.epub) and the catalog file (.json). They're copied into this app, so they stay on this device and work offline. Importing the same collection again replaces it.</p>
      <div id="importStatus"></div><p class="hint" id="storeInfo"></p></section>
      <section class="grp"><h2>All collections (A–Z)</h2>${list.map((b) => `<div class="line"><a href="#/book/${b.id}">${esc(b.title)}</a><span class="yr">${gb(b.size)}</span><button class="x" data-remove="${b.id}" aria-label="Remove">✕</button></div>`).join("")}</section>`;
  },
  covers() {
    return `<header class="hero"><h1>All covers</h1></header>` + timelineOrder().map((b) =>
      `<section class="cgrid"><h2><a href="#/book/${b.id}">${esc(b.title)}</a></h2><div>${b.chapters.map((c) => `<a href="javascript:void 0" data-play="${b.id}" data-page="${c.page}" title="${esc(c.label)}">${cover(b, c.page, "cc")}</a>`).join("")}</div></section>`).join("");
  },
  book(id) {
    const b = byId(id); if (!b) return empty();
    const m = meta(b), p = prog[b.id];
    return `<div class="bookpage"><a class="back" href="javascript:history.back()">‹ Back</a><div class="bh">${cover(b, 0, "big")}<div><h1>${esc(b.title)}</h1>
      <p class="sub">${esc(m.years || "")}${m.characters ? " · " + m.characters.map(esc).join(", ") : ""}</p>${m.description ? `<p>${esc(m.description)}</p>` : ""}
      <div class="acts"><button class="btn primary" data-play="${b.id}" data-page="0">Start from the beginning</button>${p ? `<button class="btn" data-resume="${b.id}">Continue: ${esc(b.chapters[chapterAt(b, p.page)].label)}</button>` : ""}</div></div></div>
      <h2>Issues</h2><div class="issues">${b.chapters.map((c, i) => `<a href="javascript:void 0" data-play="${b.id}" data-page="${c.page}" class="${isRead(b, i) ? "read" : ""}">${cover(b, c.page, "cc")}<span>${esc(c.label)}</span></a>`).join("")}</div></div>`;
  },
};
function resolveStory(s) {
  return (s.items || []).map((it) => {
    const b = byTitle(it.book);
    if (!b) return { label: it.label || it.from || it.book };
    let start = 0, end = b.pages - 1;
    if (it.from) { const ci = chapterByLabel(b, it.from); if (ci >= 0) start = b.chapters[ci].page; }
    if (it.to) { const ci = chapterByLabel(b, it.to); if (ci >= 0) end = chapterEnd(b, ci); }
    else if (it.from) { const ci = chapterByLabel(b, it.from); if (ci >= 0) end = chapterEnd(b, ci); }
    return { b, start, end, label: it.label || (it.from ? (it.to ? `${it.from} – ${it.to}` : it.from) : b.title) };
  });
}
async function render() {
  const [r, arg] = location.hash.replace(/^#\//, "").split("/");
  const name = V[r] ? r : "home";
  document.querySelectorAll("#tabs a").forEach((a) => a.classList.toggle("on", a.dataset.tab === name || (name === "book" && a.dataset.tab === "home")));
  view.innerHTML = V[name](decodeURIComponent(arg || ""));
  if (name !== "book") window.scrollTo(0, 0);
  hydrateThumbs();
  const pk = $("#picker"); if (pk) pk.onchange = () => importFiles(pk.files);
  const si = $("#storeInfo");
  if (si && navigator.storage && navigator.storage.estimate) {
    const e = await navigator.storage.estimate(), pers = navigator.storage.persisted ? await navigator.storage.persisted() : false;
    si.textContent = `Using ${(e.usage / 1e9).toFixed(1)} GB of about ${(e.quota / 1e9).toFixed(0)} GB available to this app. ${pers ? "Storage is marked as permanent." : ""}`;
  }
}
view.addEventListener("click", (e) => {
  const t = e.target.closest("[data-play],[data-resume],[data-story],[data-remove]"); if (!t) return;
  e.preventDefault();
  if (t.dataset.remove) return removeBook(t.dataset.remove);
  if (t.dataset.story) {
    const s = catalog.storylines[+t.dataset.story], items = resolveStory(s).filter((x) => x.b);
    const from = resolveStory(s).slice(0, +t.dataset.from).filter((x) => x.b).length;
    return Reader.open(items.map((x) => ({ id: x.b.id, start: x.start, end: x.end })), from, null, s.name);
  }
  const b = byId(t.dataset.play || t.dataset.resume);
  const page = t.dataset.resume ? prog[b.id].page : +t.dataset.page;
  Reader.open([{ id: b.id, start: 0, end: b.pages - 1 }], 0, page);
});

// ---------- reader ----------
const Reader = {
  segs: [], si: 0, page: 0, urls: new Map(), ctx: "",
  el: $("#reader"), img: $("#page"),
  async open(segs, si, page, ctx) {
    this.segs = segs; this.si = si; this.ctx = ctx || "";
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
    $("#rBook").textContent = this.ctx ? `${this.ctx} · ${b.title}` : b.title;
    $("#rIssue").textContent = b.chapters[ci].label;
    const sl = $("#rSlider"); sl.min = s.start; sl.max = s.end; sl.value = this.page;
    $("#rCount").textContent = `${this.page - s.start + 1} / ${s.end - s.start + 1}`;
    const p = prog[b.id] || { max: -1 };
    prog[b.id] = { page: this.page, max: Math.max(p.max, this.page), t: Date.now() }; saveProg();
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
  end() {
    const s = this.seg(), b = byId(s.id), order = timelineOrder(), nb = this.segs.length === 1 ? order[order.indexOf(b) + 1] : null;
    const sh = $("#sheet");
    sh.innerHTML = `<div class="endcard"><h2>You've reached the end${this.ctx ? " of " + esc(this.ctx) : " of " + esc(b.title)}</h2>` +
      (nb ? `<p>Next in the timeline:</p><button class="btn primary" data-next="${nb.id}">${esc(nb.title)}</button>` : "") +
      `<button class="btn" data-close>Close</button></div>`;
    sh.hidden = false;
  },
  issues() {
    const b = byId(this.seg().id), cur = chapterAt(b, this.page), sh = $("#sheet");
    sh.innerHTML = `<div class="list"><div class="sh"><h2>${esc(b.title)}</h2><button class="btn" data-close>Done</button></div>` +
      b.chapters.map((c, i) => `<a href="javascript:void 0" data-jump="${c.page}" class="${i === cur ? "cur" : ""} ${isRead(b, i) ? "read" : ""}">${esc(c.label)}</a>`).join("") + `</div>`;
    sh.hidden = false;
    const curEl = sh.querySelector(".cur"); if (curEl) curEl.scrollIntoView({ block: "center" });
  },
};
$("#rClose").onclick = () => Reader.close();
$("#rIssues").onclick = () => Reader.issues();
$("#rSlider").oninput = (e) => { Reader.page = +e.target.value; Reader.show(); };
$("#sheet").addEventListener("click", (e) => {
  const t = e.target.closest("[data-jump],[data-next],[data-close]"); if (!t) return;
  $("#sheet").hidden = true;
  if (t.dataset.jump != null) {
    const b = byId(Reader.seg().id), p = +t.dataset.jump, s = Reader.seg();
    if (p < s.start || p > s.end) { Reader.segs = [{ id: b.id, start: 0, end: b.pages - 1 }]; Reader.si = 0; Reader.ctx = ""; }
    Reader.page = p; Reader.show();
  } else if (t.dataset.next) { const nb = byId(t.dataset.next); Reader.open([{ id: nb.id, start: 0, end: nb.pages - 1 }], 0, 0); }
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
  render();
})();

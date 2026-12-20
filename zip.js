// Reads a zip (EPUB) file without unpacking it: finds each entry's byte range so a single page
// can be sliced straight out of the stored file.
const Zip = {
  async entries(file) {
    const tailLen = Math.min(file.size, 70000);
    const tail = new DataView(await file.slice(file.size - tailLen).arrayBuffer());
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error("Not a valid EPUB/zip file");
    let count = tail.getUint16(eocd + 10, true), cdSize = tail.getUint32(eocd + 12, true), cdOff = tail.getUint32(eocd + 16, true);
    if (cdOff === 0xFFFFFFFF || count === 0xFFFF || cdSize === 0xFFFFFFFF) {
      const loc = eocd - 20;
      if (loc >= 0 && tail.getUint32(loc, true) === 0x07064b50) {
        const off = Number(tail.getBigUint64(loc + 8, true));
        const z = new DataView(await file.slice(off, off + 56).arrayBuffer());
        count = Number(z.getBigUint64(32, true)); cdSize = Number(z.getBigUint64(40, true)); cdOff = Number(z.getBigUint64(48, true));
      }
    }
    const cd = new DataView(await file.slice(cdOff, cdOff + cdSize).arrayBuffer());
    const dec = new TextDecoder(), out = {};
    let p = 0;
    for (let i = 0; i < count && p + 46 <= cd.byteLength; i++) {
      if (cd.getUint32(p, true) !== 0x02014b50) break;
      const method = cd.getUint16(p + 10, true);
      let csize = cd.getUint32(p + 20, true), usize = cd.getUint32(p + 24, true);
      const nlen = cd.getUint16(p + 28, true), xlen = cd.getUint16(p + 30, true), clen = cd.getUint16(p + 32, true);
      let lho = cd.getUint32(p + 42, true);
      const name = dec.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nlen));
      if (csize === 0xFFFFFFFF || usize === 0xFFFFFFFF || lho === 0xFFFFFFFF) {
        let q = p + 46 + nlen; const end = q + xlen;
        while (q + 4 <= end) {
          const id = cd.getUint16(q, true), sz = cd.getUint16(q + 2, true);
          if (id === 1) {
            let r = q + 4;
            if (usize === 0xFFFFFFFF) { usize = Number(cd.getBigUint64(r, true)); r += 8; }
            if (csize === 0xFFFFFFFF) { csize = Number(cd.getBigUint64(r, true)); r += 8; }
            if (lho === 0xFFFFFFFF) { lho = Number(cd.getBigUint64(r, true)); }
          }
          q += 4 + sz;
        }
      }
      out[name] = { method, csize, lho };
      p += 46 + nlen + xlen + clen;
    }
    return out;
  },
  // Byte offset where an entry's data starts (reads its 30-byte local header).
  async dataStart(file, e) {
    const h = new DataView(await file.slice(e.lho, e.lho + 30).arrayBuffer());
    return e.lho + 30 + h.getUint16(26, true) + h.getUint16(28, true);
  },
  async text(file, e) {
    const start = await this.dataStart(file, e);
    const blob = file.slice(start, start + e.csize);
    if (e.method === 0) return await blob.text();
    const ds = blob.stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return await new Response(ds).text();
  }
};

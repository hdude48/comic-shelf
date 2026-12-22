// Writes into the app's private storage on the device (works in Safari through sync access handles).
async function handle(path, create) {
  const parts = path.split("/");
  let d = await navigator.storage.getDirectory();
  for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p, { create });
  return d.getFileHandle(parts[parts.length - 1], { create });
}
async function writeBlob(path, blob, id) {
  const fh = await handle(path, true);
  const h = await fh.createSyncAccessHandle();
  try {
    h.truncate(0);
    const CH = 4 << 20;
    let off = 0, lastSent = 0;
    while (off < blob.size) {
      const buf = new Uint8Array(await blob.slice(off, off + CH).arrayBuffer());
      // a full device can write only part of the data without raising an error
      if (!buf.length) throw new Error("couldn't be read; check the drive is still plugged in.");
      if (h.write(buf, { at: off }) !== buf.length) throw new DOMException("full", "QuotaExceededError");
      off += buf.length;
      if (id && (off - lastSent > (32 << 20) || off === blob.size)) { lastSent = off; self.postMessage({ id, progress: off / blob.size }); }
    }
    h.flush();
  } catch (e) { try { h.truncate(0); } catch {} throw e; }   // don't leave part of a file taking up space
  finally { h.close(); }
}
async function remove(path) {
  const parts = path.split("/");
  let d = await navigator.storage.getDirectory();
  for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p);
  await d.removeEntry(parts[parts.length - 1], { recursive: true });
}
self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === "write") await writeBlob(m.path, m.blob, m.id);
    else if (m.type === "remove") { try { await remove(m.path); } catch (err) { if (err.name !== "NotFoundError") throw err; } }
    self.postMessage({ id: m.id, done: true });
  } catch (err) {
    self.postMessage({ id: m.id, error: (err && err.name === "QuotaExceededError") ? "Not enough storage space on this device." : String(err && err.message || err) });
  }
};

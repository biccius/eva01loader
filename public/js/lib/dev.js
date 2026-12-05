/* ==========================================================================
   dev.js - modalita' sviluppo (?dev=1), solo per provare in locale.

   Senza Node/wrangler non c'e' un Worker locale: in questa modalita' la
   pagina carica il vero src/worker.js nel browser e gli passa un R2 finto
   salvato in IndexedDB. Admin e client sulla stessa origine vedono gli
   stessi dati. I dischi della spada sono cartelle di OPFS.

   Serve che il server statico abbia come radice html/eva01loader/ (non
   public/), cosi' /src/worker.js e' raggiungibile: vedi launch.json.
   In produzione questo file non viene mai usato.
   ========================================================================== */

export const isDev = () => new URLSearchParams(location.search).has('dev');
export const DEV_TOKEN = 'dev';

// --------------------------------------------------------------------------
// R2 finto
// --------------------------------------------------------------------------
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('eva01loader-dev-r2', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('objects');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction('objects', mode);
    const store = t.objectStore('objects');
    let result;
    Promise.resolve(fn(store, r => { result = r; })).catch(reject);
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
  });
}

const req2p = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

function wrap(key, rec, withBody) {
  const o = {
    key, size: rec.blob.size, etag: rec.etag, httpEtag: `"${rec.etag}"`, uploaded: new Date(rec.uploaded),
    httpMetadata: rec.httpMetadata || {},
    writeHttpMetadata(h) { if (this.httpMetadata.contentType) h.set('content-type', this.httpMetadata.contentType); },
  };
  if (withBody) {
    Object.defineProperty(o, 'body', { get: () => rec.blob.stream() });
    o.arrayBuffer = () => rec.blob.arrayBuffer();
    o.text = () => rec.blob.text();
    o.json = async () => JSON.parse(await rec.blob.text());
    o.blob = async () => rec.blob;
  }
  return o;
}

async function toBlob(value) {
  if (value == null) return new Blob([]);
  if (value instanceof Blob) return value;
  if (typeof value === 'string' || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return new Blob([value]);
  if (value instanceof ReadableStream) return new Response(value).blob();
  throw new TypeError('valore non supportato dal finto R2');
}

class R2Mock {
  constructor() { this.db = idb(); }

  async _get(key) { return tx(await this.db, 'readonly', (s, done) => req2p(s.get(key)).then(done)); }

  async get(key) { const r = await this._get(key); return r ? wrap(key, r, true) : null; }
  async head(key) { const r = await this._get(key); return r ? wrap(key, r, false) : null; }

  async put(key, value, opts = {}) {
    const blob = await toBlob(value);
    if (opts.sha256) {
      const got = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())),
                             b => b.toString(16).padStart(2, '0')).join('');
      if (got !== opts.sha256) throw new Error('put: The SHA-256 checksum you specified did not match what we received.');
    }
    const cur = await this._get(key);
    if (opts.onlyIf && opts.onlyIf.etagMatches && (!cur || cur.etag !== opts.onlyIf.etagMatches)) return null;
    const rec = { blob, etag: crypto.randomUUID().replace(/-/g, ''), uploaded: Date.now(), httpMetadata: opts.httpMetadata };
    await tx(await this.db, 'readwrite', s => req2p(s.put(rec, key)));
    return wrap(key, rec, false);
  }

  async delete(keys) {
    const list = Array.isArray(keys) ? keys : [keys];
    await tx(await this.db, 'readwrite', s => Promise.all(list.map(k => req2p(s.delete(k)))));
  }

  async list({ prefix = '', cursor, limit = 1000 } = {}) {
    const all = await tx(await this.db, 'readonly', async (s, done) => {
      const [keys, vals] = await Promise.all([req2p(s.getAllKeys()), req2p(s.getAll())]);
      done(keys.map((k, i) => ({ key: k, rec: vals[i] })));
    });
    const matching = all.filter(o => o.key.startsWith(prefix)).sort((a, b) => (a.key < b.key ? -1 : 1));
    const start = cursor ? parseInt(cursor, 10) : 0;
    const page = matching.slice(start, start + limit);
    const truncated = start + limit < matching.length;
    return { objects: page.map(o => wrap(o.key, o.rec, false)), truncated, cursor: truncated ? String(start + limit) : undefined };
  }
}

// --------------------------------------------------------------------------
// fetch verso il Worker caricato nella pagina
// --------------------------------------------------------------------------
let devWorker = null;
export async function devFetch(path, init = {}) {
  if (!devWorker) {
    const mod = await import(new URL('../../../src/worker.js', import.meta.url).href);
    devWorker = { worker: mod.default, env: { BUCKET: new R2Mock(), ADMIN_TOKEN: DEV_TOKEN } };
  }
  const req = new Request(new URL(path, location.origin), init);
  return devWorker.worker.fetch(req, devWorker.env, { waitUntil() {} });
}

// --------------------------------------------------------------------------
// Dischi finti in OPFS
// --------------------------------------------------------------------------
export async function devDisk(id) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(id === 'eva01-fw' ? 'dev-fw' : 'dev-sd', { create: true });
}

// Riempie i dischi finti come una spada vera (pochi file, piccoli)
export async function devSeed() {
  const root = await navigator.storage.getDirectory();
  for (const name of ['dev-sd', 'dev-fw']) {
    try { await root.removeEntry(name, { recursive: true }); } catch { /* non c'era */ }
  }
  const sd = await root.getDirectoryHandle('dev-sd', { create: true });
  const fw = await root.getDirectoryHandle('dev-fw', { create: true });
  const put = async (dir, path, data) => {
    const parts = path.split('/');
    let d = dir;
    for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p, { create: true });
    const w = await (await d.getFileHandle(parts.at(-1), { create: true })).createWritable();
    await w.write(data);
    await w.close();
  };
  const noise = (n, seed) => { const b = new Uint8Array(n); let x = seed; for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; b[i] = x >>> 24; } return b; };
  await put(sd, 'config.txt', '# Configurazione generale\nactive_profile=2\nble=SpadaDiProva\nble_enabled=1\n' +
    'imu_axis_remap_sign_x=-1\nvolume_percent=40\nwifi_ssid=CasaMia\nwifi_password=segreta\n\n[profile1]\nblade_color=3\n');
  await put(sd, 'calib.cfg', 'VER=2\noffsetGx=1.234\n');
  await put(sd, 'config.txt.bak', 'vecchia\n');
  await put(sd, 'error_log.txt', 'nessun errore\n');
  await put(sd, 'eva01_info.json', JSON.stringify({ format: 1, fw_version: '1.0.7', fw_build: 'Nov 21 2026 10:00:00',
                                                    fw_hash: '0'.repeat(64), device_id: 'a0b1c2d3e4f5' }, null, 1));
  await put(sd, 'sounds/common/USB_22050.wav', noise(30000, 1));
  await put(sd, 'sounds/common/clash.wav', noise(20000, 2));
  await put(sd, 'sounds/profile1/hum.wav', noise(50000, 3));
  await put(sd, 'sounds/profile1/vecchio.wav', noise(10000, 4));
  await put(sd, 'html/index.html', '<!DOCTYPE html><title>spada</title>');
  await put(sd, 'System Volume Information/IndexerVolumeGuid', 'x');
  await put(fw, 'FIRMWARE.BIN', noise(4096, 5));
}

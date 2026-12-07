/* ==========================================================================
   EVA01 Loader - Worker Cloudflare.

   Serve i file statici di public/ (binding ASSETS) e l'API sotto /api/.
   Tutti i dati stanno nel bucket R2 (binding BUCKET):

     blobs/<sha256>          contenuto di un file, chiamato con la sua impronta:
                             file uguali in preset diversi esistono una volta sola
     presets/<id>/<n>.json   manifest della versione n di un preset (immutabile)
     index.json              elenco di preset, versioni e firmware

   Un preset e' un elenco di file { path, size, sha256 }; il firmware e' a
   parte, in una libreria di versioni, e il preset ne indica una (o "latest").

   API pubblica
     GET  /api/presets                elenco dei preset pubblicati, ognuno con la
                                      cronologia delle versioni fino a quella pubblicata
     GET  /api/presets/<id>           manifest della versione pubblicata
     GET  /api/presets/<id>/<n>       manifest della versione n (solo se n <= pubblicata)
     GET  /api/firmware               libreria firmware
     GET  /api/blob/<sha256>          contenuto (cache permanente: non cambia mai)

   API admin (Cloudflare Access oppure "Authorization: Bearer <ADMIN_TOKEN>")
     GET    /api/admin/index
     GET    /api/admin/presets/<id>/<n>
     PUT    /api/admin/presets/<id>            salva una nuova versione
     POST   /api/admin/presets/<id>/publish    { version: n | null }
     DELETE /api/admin/presets/<id>
     POST   /api/admin/blobs/missing           { blobs: [{ sha256, size }] } (max 200)
     PUT    /api/admin/blobs/<sha256>          corpo = contenuto; R2 verifica lo SHA-256
     PUT    /api/admin/firmware/<version>      { sha256, size, notes, ... } (blob gia' caricato)
     DELETE /api/admin/firmware/<version>
     POST   /api/admin/gc                      { dryRun } cancella i blob non usati

   Variabili: ADMIN_TOKEN (secret, facoltativo), ACCESS_TEAM_DOMAIN
   (es. "miosito.cloudflareaccess.com") e ACCESS_AUD (tag AUD
   dell'applicazione Access). Senza nessuna delle due l'admin e' chiuso.
   ========================================================================== */

const FORMAT = 1;
const SHA_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const VERSION_RE = /^\d+\.\d+\.\d+([.+-][0-9A-Za-z.+-]{1,30})?$/;
const MAX_FILES = 20000;
const MAX_BLOB = 95 * 1024 * 1024;   // sotto il limite di 100 MB per richiesta dei Worker
const MAX_FIRMWARE = 8 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
});

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
    }
    try {
      return await route(request, env, ctx, url);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: 'errore interno: ' + (e && e.message) }, 500);
    }
  },
};

async function route(request, env, ctx, url) {
  const parts = url.pathname.split('/').filter(Boolean).slice(1);   // senza "api"
  const m = request.method;

  if (parts[0] !== 'admin') {
    if (m !== 'GET' && m !== 'HEAD') throw new HttpError(405, 'metodo non ammesso');
    if (parts[0] === 'presets' && parts.length === 1) return json(publicList(await readIndex(env)));
    if (parts[0] === 'presets' && parts.length === 2) return publicManifest(env, parts[1]);
    if (parts[0] === 'presets' && parts.length === 3) return publicManifest(env, parts[1], parts[2]);
    if (parts[0] === 'firmware' && parts.length === 1) return json({ firmware: sortedFirmware(await readIndex(env)) });
    if (parts[0] === 'blob' && parts.length === 2) return getBlob(request, env, ctx, parts[1]);
    throw new HttpError(404, 'percorso sconosciuto');
  }

  if (!(await isAdmin(request, env))) throw new HttpError(401, 'accesso admin richiesto');
  const a = parts.slice(1);

  if (a[0] === 'index' && m === 'GET') return json(await readIndex(env));
  if (a[0] === 'presets') {
    const id = a[1];
    if (!id || !ID_RE.test(id)) throw new HttpError(400, 'id del preset non valido');
    if (a.length === 3 && m === 'GET') return getManifest(env, id, a[2]);
    if (a.length === 2 && m === 'PUT') return savePreset(request, env, id);
    if (a.length === 3 && a[2] === 'publish' && m === 'POST') return publishPreset(request, env, id);
    if (a.length === 2 && m === 'DELETE') return deletePreset(env, id);
  }
  if (a[0] === 'blobs') {
    if (a[1] === 'missing' && m === 'POST') return missingBlobs(request, env);
    if (a.length === 2 && m === 'PUT') return putBlob(request, env, a[1]);
  }
  if (a[0] === 'firmware' && a.length === 2) {
    if (m === 'PUT') return putFirmware(request, env, decodeURIComponent(a[1]));
    if (m === 'DELETE') return deleteFirmware(env, decodeURIComponent(a[1]));
  }
  if (a[0] === 'gc' && m === 'POST') return collectGarbage(request, env);
  throw new HttpError(404, 'percorso admin sconosciuto');
}

// --------------------------------------------------------------------------
// Autenticazione
// --------------------------------------------------------------------------
function sameString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function isAdmin(request, env) {
  const auth = request.headers.get('authorization') || '';
  if (env.ADMIN_TOKEN && auth.startsWith('Bearer ') && sameString(auth.slice(7), env.ADMIN_TOKEN)) return true;
  if (env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) {
    const token = request.headers.get('cf-access-jwt-assertion');
    if (token) return verifyAccessJwt(token, env);
  }
  return false;
}

const b64url = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), c => c.charCodeAt(0));
let accessCerts = null;   // { keys, at }

async function verifyAccessJwt(token, env) {
  try {
    const [h, p, s] = token.split('.');
    const header = JSON.parse(new TextDecoder().decode(b64url(h)));
    const payload = JSON.parse(new TextDecoder().decode(b64url(p)));
    if (header.alg !== 'RS256') return false;
    const now = Date.now() / 1000;
    if (!payload.exp || payload.exp < now || (payload.nbf && payload.nbf > now + 60)) return false;
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(env.ACCESS_AUD)) return false;
    if (payload.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) return false;

    if (!accessCerts || Date.now() - accessCerts.at > 3600e3 || !accessCerts.keys.some(k => k.kid === header.kid)) {
      const r = await fetch(`https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`);
      if (!r.ok) return false;
      accessCerts = { keys: (await r.json()).keys || [], at: Date.now() };
    }
    const jwk = accessCerts.keys.find(k => k.kid === header.kid);
    if (!jwk) return false;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(s), new TextEncoder().encode(h + '.' + p));
  } catch (e) {
    console.error('Access JWT', e);
    return false;
  }
}

// --------------------------------------------------------------------------
// Indice
// --------------------------------------------------------------------------
const emptyIndex = () => ({ format: FORMAT, updated: null, presets: {}, firmware: [] });

async function readIndex(env) {
  const obj = await env.BUCKET.get('index.json');
  return obj ? await obj.json() : emptyIndex();
}

// Lettura-modifica-scrittura con controllo dell'etag: due salvataggi
// contemporanei non si cancellano a vicenda, il secondo riprova.
async function updateIndex(env, change) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const obj = await env.BUCKET.get('index.json');
    const index = obj ? await obj.json() : emptyIndex();
    const result = await change(index);
    index.updated = new Date().toISOString();
    const opts = { httpMetadata: { contentType: 'application/json' } };
    if (obj) opts.onlyIf = { etagMatches: obj.etag };
    const written = await env.BUCKET.put('index.json', JSON.stringify(index), opts);
    if (written) return { index, result };
  }
  throw new HttpError(409, 'indice modificato da un\'altra operazione, riprova');
}

function sortedFirmware(index) {
  return [...index.firmware].sort((a, b) => cmpVersion(b.version, a.version));
}

function cmpVersion(a, b) {
  const pa = String(a).split(/[.\-+]/).map(n => parseInt(n, 10) || 0);
  const pb = String(b).split(/[.\-+]/).map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

function resolveFirmware(index, spec) {
  if (!spec) return null;
  const list = sortedFirmware(index);
  return (spec === 'latest' ? list[0] : list.find(f => f.version === spec)) || null;
}

function publicList(index) {
  const presets = [];
  for (const p of Object.values(index.presets)) {
    if (p.published == null) continue;
    const v = p.versions.find(x => x.version === p.published);
    if (!v) continue;
    // Cronologia: le versioni fino a quella pubblicata, dalla piu' recente.
    // Quelle successive sono bozze dell'admin e restano nascoste.
    const history = p.versions.filter(x => x.version <= p.published).sort((a, b) => b.version - a.version)
      .map(x => ({
        id: p.id, version: x.version, name: x.name, description: x.description, created: x.created,
        minFirmware: x.minFirmware, summary: x.summary, fileCount: x.fileCount, size: x.size,
        firmware: resolveFirmware(index, x.firmware),
      }));
    presets.push({
      id: p.id, version: v.version, name: v.name, description: v.description,
      created: v.created, minFirmware: v.minFirmware, summary: v.summary,
      firmware: resolveFirmware(index, v.firmware), history,
    });
  }
  presets.sort((a, b) => a.name.localeCompare(b.name, 'it'));
  return { presets, latestFirmware: sortedFirmware(index)[0] || null };
}

async function readManifest(env, id, version) {
  const obj = await env.BUCKET.get(`presets/${id}/${version}.json`);
  return obj ? await obj.json() : null;
}

async function publicManifest(env, id, v) {
  if (!ID_RE.test(id)) throw new HttpError(400, 'id non valido');
  const index = await readIndex(env);
  const p = index.presets[id];
  if (!p || p.published == null) throw new HttpError(404, 'preset non trovato');
  let version = p.published;
  if (v !== undefined) {
    version = /^\d+$/.test(v) ? parseInt(v, 10) : NaN;
    if (!(version >= 1 && version <= p.published && p.versions.some(x => x.version === version))) throw new HttpError(404, 'versione non trovata');
  }
  const man = await readManifest(env, id, version);
  if (!man) throw new HttpError(404, 'manifest mancante');
  man.firmwareInfo = resolveFirmware(index, man.firmware);
  return json(man);
}

async function getManifest(env, id, v) {
  const man = await readManifest(env, id, parseInt(v, 10));
  if (!man) throw new HttpError(404, 'versione non trovata');
  return json(man);
}

// --------------------------------------------------------------------------
// Blob
// --------------------------------------------------------------------------
async function getBlob(request, env, ctx, sha) {
  if (!SHA_RE.test(sha)) throw new HttpError(400, 'impronta non valida');
  const cache = globalThis.caches && globalThis.caches.default;
  if (cache) {
    const hit = await cache.match(request);
    if (hit) return hit;
  }
  const obj = await env.BUCKET.get('blobs/' + sha);
  if (!obj) throw new HttpError(404, 'file non trovato');
  const resp = new Response(request.method === 'HEAD' ? null : obj.body, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(obj.size),
      'cache-control': 'public, max-age=31536000, immutable',
      etag: obj.httpEtag || `"${sha}"`,
    },
  });
  if (cache && request.method === 'GET' && ctx && ctx.waitUntil) ctx.waitUntil(cache.put(request, resp.clone()));
  return resp;
}

async function missingBlobs(request, env) {
  const body = await request.json();
  const blobs = Array.isArray(body.blobs) ? body.blobs : [];
  if (blobs.length > 200) throw new HttpError(400, 'al massimo 200 impronte per richiesta');
  const missing = [];
  for (const b of blobs) {
    if (!SHA_RE.test(b.sha256)) throw new HttpError(400, 'impronta non valida');
    const head = await env.BUCKET.head('blobs/' + b.sha256);
    if (!head || (b.size != null && head.size !== b.size)) missing.push(b.sha256);
  }
  return json({ missing });
}

async function putBlob(request, env, sha) {
  if (!SHA_RE.test(sha)) throw new HttpError(400, 'impronta non valida');
  const len = parseInt(request.headers.get('content-length') || '-1', 10);
  if (len > MAX_BLOB) throw new HttpError(413, 'file troppo grande (massimo 95 MB)');
  const existing = await env.BUCKET.head('blobs/' + sha);
  if (existing) {
    if (request.body) await request.body.cancel();
    return json({ sha256: sha, size: existing.size, existed: true });
  }
  // R2 ricalcola lo SHA-256 e rifiuta il caricamento se non corrisponde
  let obj;
  try {
    obj = await env.BUCKET.put('blobs/' + sha, request.body, { sha256: sha });
  } catch (e) {
    throw new HttpError(400, 'contenuto non corrispondente all\'impronta o caricamento interrotto');
  }
  return json({ sha256: sha, size: obj.size, existed: false });
}

// Tutti i blob: Map sha -> size (letto a pagine da 1000)
async function listBlobs(env) {
  const out = new Map();
  let cursor;
  do {
    const page = await env.BUCKET.list({ prefix: 'blobs/', cursor, limit: 1000 });
    for (const o of page.objects) out.set(o.key.slice(6), o.size);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out;
}

// --------------------------------------------------------------------------
// Preset
// --------------------------------------------------------------------------
// Stessa regola di public/js/lib/model.js (classifyPath / isIgnored)
const IGNORED_FILES = new Set(['config.txt.bak', 'config.txt.new', 'error_log.txt', 'eva01_preset.json',
                               'eva01_info.json']);
const IGNORED_NAMES = new Set(['desktop.ini', 'thumbs.db', '.ds_store']);
const RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|clock\$)(\.|$)/;
const BLOCKED_RE = /\.(lnk|local|scf|url)$|[. ]$/;
const IGNORED_DIRS = ['system volume information/', '$recycle.bin/', '.trashes/', '.spotlight-v100/',
                      '.fseventsd/', 'eva01_test/'];

function classifyPath(path) {
  const lc = path.toLowerCase();
  const name = lc.slice(lc.lastIndexOf('/') + 1);
  if (IGNORED_FILES.has(lc) || name.startsWith('._') || name.endsWith('.crswap')) return null;
  if (IGNORED_NAMES.has(name) || RESERVED_RE.test(name) || BLOCKED_RE.test(name)) return null;
  if (IGNORED_DIRS.some(d => lc.startsWith(d))) return null;
  if (lc.startsWith('sounds/')) return 'sounds';
  if (lc.startsWith('html/')) return 'html';
  if (lc === 'config.txt') return 'config';
  if (lc === 'calib.txt' || lc === 'calib.cfg') return 'calib';
  return 'root';
}

function validPath(p) {
  if (typeof p !== 'string' || !p || p.length > 1024 || p.startsWith('/') || p.includes('\\')) return false;
  return p.split('/').every(s => s && s !== '.' && s !== '..' && s.length <= 255 && !/[<>:"|?*\x00-\x1f]/.test(s));
}

function summarize(files) {
  const s = {};
  for (const id of ['sounds', 'html', 'config', 'calib', 'root']) s[id] = { count: 0, size: 0 };
  for (const f of files) {
    const c = classifyPath(f.path);
    s[c].count++;
    s[c].size += f.size;
  }
  return s;
}

const cleanText = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

async function savePreset(request, env, id) {
  const body = await request.json();
  const name = cleanText(body.name, 80);
  if (!name) throw new HttpError(400, 'manca il nome');
  const description = cleanText(body.description, 2000);
  const minFirmware = body.minFirmware ? cleanText(body.minFirmware, 40) : null;
  if (minFirmware && !VERSION_RE.test(minFirmware)) throw new HttpError(400, 'firmware minimo non valido (es. 1.0.8)');
  const firmware = body.firmware || null;
  if (firmware && firmware !== 'latest' && !VERSION_RE.test(firmware)) throw new HttpError(400, 'firmware non valido');
  const configKeep = Array.isArray(body.configKeep)
    ? body.configKeep.map(s => cleanText(s, 100)).filter(Boolean).slice(0, 200) : null;

  const files = body.files;
  if (!Array.isArray(files)) throw new HttpError(400, 'manca l\'elenco dei file');
  if (files.length > MAX_FILES) throw new HttpError(400, `troppi file (massimo ${MAX_FILES})`);
  const seen = new Set();
  const clean = [];
  for (const f of files) {
    if (!f || !validPath(f.path)) throw new HttpError(400, `percorso non valido: ${f && f.path}`);
    if (!classifyPath(f.path)) throw new HttpError(400, `file che non puo' stare in un preset: ${f.path}`);
    const lc = f.path.toLowerCase();
    if (seen.has(lc)) throw new HttpError(400, `file ripetuto: ${f.path}`);
    seen.add(lc);
    if (!SHA_RE.test(f.sha256) || !Number.isInteger(f.size) || f.size < 0) throw new HttpError(400, `dati non validi per ${f.path}`);
    clean.push({ path: f.path, size: f.size, sha256: f.sha256 });
  }
  clean.sort((a, b) => a.path.localeCompare(b.path));

  // Ogni file deve essere gia' su R2, con la dimensione dichiarata
  const blobs = await listBlobs(env);
  const absent = clean.filter(f => blobs.get(f.sha256) !== f.size);
  if (absent.length) throw new HttpError(409, `${absent.length} file non ancora caricati (es. ${absent[0].path})`);

  const index0 = await readIndex(env);
  // "latest" segue la libreria e vale anche se ora e' vuota
  if (firmware && firmware !== 'latest' && !resolveFirmware(index0, firmware)) throw new HttpError(400, `firmware ${firmware} non presente nella libreria`);

  const created = new Date().toISOString();
  const summary = summarize(clean);
  // Il numero di versione lo assegna l'aggiornamento dell'indice (protetto
  // dall'etag), quindi due salvataggi contemporanei non prendono lo stesso
  // numero. Il manifest si scrive subito dopo; e' pubblico solo se la
  // versione e' pubblicata, e una lettura nei pochi ms in mezzo riceve 404.
  const { result } = await updateIndex(env, async index => {
    const p = index.presets[id] || { id, latest: 0, published: null, versions: [] };
    const version = p.latest + 1;
    p.latest = version;
    p.name = name;
    p.description = description;
    p.updated = created;
    p.versions.push({ version, created, name, description, minFirmware, firmware, summary,
                      fileCount: clean.length, size: clean.reduce((s, f) => s + f.size, 0) });
    if (body.publish) p.published = version;
    index.presets[id] = p;
    return { version };
  });
  const manifest = { format: FORMAT, id, version: result.version, name, description, created,
                     minFirmware, firmware, configKeep, files: clean };
  await env.BUCKET.put(`presets/${id}/${result.version}.json`, JSON.stringify(manifest), {
    httpMetadata: { contentType: 'application/json' },
  });
  return json({ id, version: result.version, published: !!body.publish });
}

async function publishPreset(request, env, id) {
  const body = await request.json();
  const v = body.version == null ? null : parseInt(body.version, 10);
  await updateIndex(env, async index => {
    const p = index.presets[id];
    if (!p) throw new HttpError(404, 'preset non trovato');
    if (v != null && !p.versions.some(x => x.version === v)) throw new HttpError(404, 'versione non trovata');
    p.published = v;
  });
  return json({ id, published: v });
}

async function deletePreset(env, id) {
  await updateIndex(env, async index => {
    if (!index.presets[id]) throw new HttpError(404, 'preset non trovato');
    delete index.presets[id];
  });
  const keys = [];
  let cursor;
  do {
    const page = await env.BUCKET.list({ prefix: `presets/${id}/`, cursor });
    keys.push(...page.objects.map(o => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  for (let i = 0; i < keys.length; i += 1000) await env.BUCKET.delete(keys.slice(i, i + 1000));
  return json({ id, deleted: true, manifests: keys.length });
}

// --------------------------------------------------------------------------
// Firmware
// --------------------------------------------------------------------------
async function putFirmware(request, env, version) {
  if (!VERSION_RE.test(version)) throw new HttpError(400, 'versione non valida (es. 1.0.8)');
  const body = await request.json();
  if (!SHA_RE.test(body.sha256)) throw new HttpError(400, 'impronta non valida');
  const head = await env.BUCKET.head('blobs/' + body.sha256);
  if (!head) throw new HttpError(409, 'il file del firmware non e\' stato caricato');
  if (head.size > MAX_FIRMWARE) throw new HttpError(400, 'firmware troppo grande');
  const entry = {
    version, sha256: body.sha256, size: head.size,
    file: cleanText(body.file, 120), notes: cleanText(body.notes, 2000),
    buildDate: cleanText(body.buildDate, 60), uploaded: new Date().toISOString(),
    // impronta della build (app_elf_sha256), confrontata con eva01_info.json della spada
    fwHash: SHA_RE.test(body.fwHash || '') ? body.fwHash : '',
  };
  await updateIndex(env, async index => {
    index.firmware = index.firmware.filter(f => f.version !== version);
    index.firmware.push(entry);
  });
  return json(entry);
}

async function deleteFirmware(env, version) {
  await updateIndex(env, async index => {
    if (!index.firmware.some(f => f.version === version)) throw new HttpError(404, 'firmware non trovato');
    const users = Object.values(index.presets).filter(p => p.versions.some(v =>
      (v.version === p.published || v.version === p.latest) && v.firmware === version));
    if (users.length) throw new HttpError(409, `usato dai preset: ${users.map(p => p.name).join(', ')}`);
    index.firmware = index.firmware.filter(f => f.version !== version);
  });
  return json({ version, deleted: true });
}

// --------------------------------------------------------------------------
// Pulizia dei blob non usati da nessuna versione di nessun preset
// --------------------------------------------------------------------------
async function collectGarbage(request, env) {
  const body = await request.json().catch(() => ({}));
  const index = await readIndex(env);
  const used = new Set(index.firmware.map(f => f.sha256));
  for (const p of Object.values(index.presets)) {
    for (const v of p.versions) {
      const man = await readManifest(env, p.id, v.version);
      if (!man) continue;
      for (const f of man.files) used.add(f.sha256);
    }
  }
  const blobs = await listBlobs(env);
  const unused = [...blobs.keys()].filter(sha => !used.has(sha));
  const unusedSize = unused.reduce((s, sha) => s + blobs.get(sha), 0);
  const totalSize = [...blobs.values()].reduce((s, n) => s + n, 0);
  if (!body.dryRun) {
    const keys = unused.map(sha => 'blobs/' + sha);
    for (let i = 0; i < keys.length; i += 1000) await env.BUCKET.delete(keys.slice(i, i + 1000));
  }
  return json({ blobs: blobs.size, totalSize, unused: unused.length, unusedSize, deleted: body.dryRun ? 0 : unused.length });
}

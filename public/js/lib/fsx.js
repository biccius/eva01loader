/* ==========================================================================
   fsx.js - operazioni sui dischi della spada con la File System Access API.

   Tutti i percorsi sono relativi alla radice del disco scelto e usano "/".
   FAT non distingue maiuscole e minuscole: le mappe usano chiavi minuscole.
   ========================================================================== */

import { isIgnored } from './model.js';
import { isDev, devDisk } from './dev.js';

// Finestra di scelta del disco. In modalita' sviluppo (?dev=1) restituisce
// una cartella di OPFS che fa da disco finto.
export async function pickDisk(id, mode = 'readwrite') {
  if (isDev()) return devDisk(id);
  return window.showDirectoryPicker({ id, mode });
}

// Tutti i file sotto dir (escluse le voci ignorate): [{ path, file }]
export async function collectFiles(dir, onProgress) {
  const out = [];
  const walk = async (d, base) => {
    for await (const [name, handle] of d.entries()) {
      const path = base + name;
      if (handle.kind === 'directory') {
        if (!isIgnored(path + '/')) await walk(handle, path + '/');
      } else if (!isIgnored(path)) {
        out.push({ path, file: await handle.getFile() });
        if (onProgress && out.length % 25 === 0) onProgress(out.length);
      }
    }
  };
  await walk(dir, '');
  return out;
}

export async function ensurePermission(dir) {
  if (!dir.queryPermission) return true;
  if ((await dir.queryPermission({ mode: 'readwrite' })) === 'granted') return true;
  return (await dir.requestPermission({ mode: 'readwrite' })) === 'granted';
}

export async function getDir(root, dirPath, create = false) {
  let d = root;
  for (const part of dirPath.split('/').filter(Boolean)) d = await d.getDirectoryHandle(part, { create });
  return d;
}

function split(path) {
  const i = path.lastIndexOf('/');
  return i < 0 ? ['', path] : [path.slice(0, i), path.slice(i + 1)];
}

// Chrome rifiuta alcuni nomi sui dischi veri ("Name is not allowed"): nomi
// riservati di Windows, alcune estensioni, e nelle versioni recenti anche in
// base al tipo di file. Il controllo e' sul nome, prima di cercare il file.
export const isBlockedName = e => e && e.name === 'TypeError' && /not allowed/i.test(e.message);

// Aggiunge il percorso al messaggio: senza, "Name is not allowed" non dice quale file
function withPath(e, path) {
  if (e && e.message && !e.message.includes(path)) {
    try { e.message = `${path}: ${e.message}`; } catch { /* messaggio di sola lettura */ }
  }
  return e;
}

// Quali di questi nomi (senza cartella) Chrome non lascia aprire su questo
// disco. Si prova getFileHandle senza crearlo: un nome rifiutato da' TypeError,
// un nome accettato NotFoundError o il file. Restituisce i nomi in minuscolo.
export async function probeBlockedNames(root, names) {
  const blocked = new Set();
  const unique = [...new Set(names.map(n => n.toLowerCase()))];
  for (let i = 0; i < unique.length; i += 32) {
    await Promise.all(unique.slice(i, i + 32).map(async n => {
      try { await root.getFileHandle(n); } catch (e) { if (isBlockedName(e)) blocked.add(n); }
    }));
  }
  return blocked;
}

export async function readFile(root, path) {
  const [dir, name] = split(path);
  try {
    return await (await (await getDir(root, dir)).getFileHandle(name)).getFile();
  } catch (e) {
    if (e.name === 'NotFoundError' || e.name === 'TypeMismatchError') return null;
    throw withPath(e, path);
  }
}

export async function readJson(root, path) {
  const f = await readFile(root, path);
  if (!f) return null;
  try { return JSON.parse(await f.text()); } catch { return null; }
}

// Scrive un file intero (crea le cartelle). Chrome scrive su un file
// temporaneo .crswap e lo rinomina alla chiusura: se qualcosa va storto prima
// di close() il file originale resta intatto.
export async function writeFile(root, path, data) {
  const [dir, name] = split(path);
  let fh;
  try { fh = await (await getDir(root, dir, true)).getFileHandle(name, { create: true }); } catch (e) { throw withPath(e, path); }
  const ws = await fh.createWritable({ keepExistingData: false });
  try {
    await ws.write(data);
    await ws.close();
  } catch (e) {
    try { await ws.abort(); } catch { /* gia' chiuso */ }
    throw e;
  }
}

export async function removeFile(root, path) {
  const [dir, name] = split(path);
  try {
    await (await getDir(root, dir)).removeEntry(name);
    return true;
  } catch (e) {
    if (e.name === 'NotFoundError') return false;
    throw e;
  }
}

// Mappa minuscolo -> { path, size } di tutti i file sotto "prefix" ('' = tutto
// il disco). Le cartelle ignorate (System Volume Information, ...) non si
// aprono nemmeno: Windows a volte ne nega la lettura.
export async function scanTree(root, prefix = '', onProgress, onSkip) {
  const out = new Map();
  let start;
  try { start = await getDir(root, prefix); } catch (e) { if (e.name === 'NotFoundError') return out; throw e; }
  const walk = async (dir, base) => {
    for await (const [name, handle] of dir.entries()) {
      const path = base + name;
      if (handle.kind === 'directory') {
        if (isIgnored(path + '/')) { if (onSkip) onSkip(path + '/', 'cartella ignorata'); continue; }
        await walk(handle, path + '/');
      } else {
        if (isIgnored(path)) { if (onSkip) onSkip(path, 'file ignorato'); continue; }
        let f;
        try { f = await handle.getFile(); } catch (e) {
          // Un file che Chrome non apre (nome riservato, ecc.) non e' nostro: si salta
          if (e.name === 'TypeError' || e.name === 'NotAllowedError' || e.name === 'SecurityError') {
            if (onSkip) onSkip(path, `Chrome non lo apre (${e.name}: ${e.message})`);
            continue;
          }
          throw e;
        }
        out.set(path.toLowerCase(), { path, size: f.size });
        if (onProgress && out.size % 25 === 0) onProgress(out.size);
      }
    }
  };
  await walk(start, prefix ? prefix.replace(/\/?$/, '/') : '');
  return out;
}

// Toglie le cartelle rimaste vuote sotto prefix (prefix compreso no)
export async function removeEmptyDirs(root, prefix) {
  let top;
  try { top = await getDir(root, prefix); } catch { return 0; }
  let removed = 0;
  const walk = async dir => {
    let empty = true;
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === 'directory' && await walk(handle)) {
        await dir.removeEntry(name);
        removed++;
      } else {
        empty = false;
      }
    }
    return empty;
  };
  await walk(top);
  return removed;
}

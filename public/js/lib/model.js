/* ==========================================================================
   model.js - cosa c'e' in un preset e come si divide in componenti.

   Un preset e' un elenco di file (percorso relativo alla radice della SD,
   dimensione, SHA-256). Il componente di ogni file si ricava dal percorso,
   cosi' manifest, client e Worker non possono andare fuori sincrono.
   La stessa regola e' ripetuta in src/worker.js (classifyPath): se cambi
   qui, cambia anche li'.
   ========================================================================== */

export const MANIFEST_FORMAT = 1;

// Ordine = ordine di visualizzazione. "kind" decide quali modalita' offre
// il client: le cartelle possono essere sostituite per intero (cancellando i
// file in piu'), i file singoli no.
export const COMPONENTS = [
  { id: 'sounds', label: 'Suoni', detail: 'cartella sounds/', kind: 'folder', prefix: 'sounds/' },
  { id: 'html',   label: 'Pagine web', detail: 'cartella html/', kind: 'folder', prefix: 'html/' },
  { id: 'config', label: 'Configurazione', detail: 'config.txt', kind: 'config', path: 'config.txt' },
  { id: 'calib',  label: 'Calibrazione', detail: 'calib.txt', kind: 'file', path: 'calib.txt' },
  { id: 'root',   label: 'Altri file', detail: 'file fuori da sounds/ e html/', kind: 'other' },
];
// Nome della calibrazione fino al firmware 1.0.11. Chrome rifiuta di scriverlo
// sui dischi USB: dal 1.0.12 il firmware usa calib.txt e al boot rinomina il
// vecchio file. Qui si legge ancora (spade non aggiornate, preset vecchi) ma
// si scrive sempre calib.txt.
export const LEGACY_CALIB = 'calib.cfg';
export const COMPONENT = Object.fromEntries(COMPONENTS.map(c => [c.id, c]));

// Mai in un preset e mai toccati sulla SD, nemmeno da "Sostituisci tutto".
// Confronto in minuscolo: FAT non distingue maiuscole e minuscole.
// Solo nella radice della scheda
const IGNORED_FILES = new Set([
  'config.txt.bak', 'config.txt.new', 'error_log.txt',
  'eva01_preset.json', 'eva01_info.json',
]);
// In qualsiasi cartella: file di sistema, e nomi che Chrome rifiuta di aprire
// ("Name is not allowed"): desktop.ini/thumbs.db, nomi di dispositivo di
// Windows (con, nul, com1...), estensioni .lnk/.local, nomi che finiscono
// con punto o spazio.
const IGNORED_NAMES = new Set(['desktop.ini', 'thumbs.db', '.ds_store']);
const RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|clock\$)(\.|$)/;
const BLOCKED_RE = /\.(lnk|local|scf|url)$|[. ]$/;
const IGNORED_DIRS = ['system volume information/', '$recycle.bin/', '.trashes/',
                      '.spotlight-v100/', '.fseventsd/', 'eva01_test/'];

export const MARKER_FILE = 'eva01_preset.json';   // cosa e' stato installato, con le impronte
export const INFO_FILE = 'eva01_info.json';       // scritto dal firmware (versione, id): facoltativo

export function isIgnored(path) {
  const lc = path.toLowerCase();
  const name = lc.slice(lc.lastIndexOf('/') + 1);
  if (IGNORED_FILES.has(lc) || name.startsWith('._') || name.endsWith('.crswap')) return true;
  if (IGNORED_NAMES.has(name) || RESERVED_RE.test(name) || BLOCKED_RE.test(name)) return true;
  return IGNORED_DIRS.some(d => lc.startsWith(d));
}

export function classifyPath(path) {
  if (isIgnored(path)) return null;
  const lc = path.toLowerCase();
  if (lc.startsWith('sounds/')) return 'sounds';
  if (lc.startsWith('html/')) return 'html';
  if (lc === 'config.txt') return 'config';
  if (lc === 'calib.txt' || lc === 'calib.cfg') return 'calib';
  return 'root';
}

// Percorso relativo pulito ("sounds/x.wav"), oppure null se non accettabile.
export function normPath(p) {
  const parts = String(p).replace(/\\/g, '/').split('/').filter(s => s !== '' && s !== '.');
  if (!parts.length || parts.some(s => s === '..' || /[<>:"|?*\x00-\x1f]/.test(s) || s.length > 255)) return null;
  const out = parts.join('/');
  return out.length <= 1024 ? out : null;
}

// Raggruppa i file del manifest per componente
export function groupFiles(files) {
  const groups = Object.fromEntries(COMPONENTS.map(c => [c.id, []]));
  for (const f of files) {
    const c = classifyPath(f.path);
    if (c) groups[c].push(f);
  }
  return groups;
}

export function summarize(files) {
  const groups = groupFiles(files);
  return Object.fromEntries(COMPONENTS.map(c => [c.id, {
    count: groups[c.id].length,
    size: groups[c.id].reduce((s, f) => s + f.size, 0),
  }]));
}

// --------------------------------------------------------------------------
// config.txt: unione
// --------------------------------------------------------------------------
// Chiavi che "Unisci" prende dalla spada invece che dal preset. Una riga per
// voce: "chiave" vale per la parte globale, "sezione/chiave" per una sezione;
// "*" e' un jolly. Il preset puo' sostituire questa lista.
export const DEFAULT_CONFIG_KEEP = [
  'ble', 'ble_enabled',
  'wifi_*',
  'imu_axis_remap_*', 'clash_blade_axis_sign',
];

function globToRegex(g) {
  return new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');
}

function parseIni(text) {
  // [{ section, key, value, line }] e l'elenco delle righe originali
  const lines = text.split(/\r?\n/);
  const entries = [];
  let section = '';
  lines.forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith(';')) return;
    const sec = /^\[([^\]]+)\]$/.exec(t);
    if (sec) { section = sec[1].trim(); return; }
    const eq = t.indexOf('=');
    if (eq > 0) entries.push({ section, key: t.slice(0, eq).trim(), value: t.slice(eq + 1).trim(), line: i });
  });
  return { lines, entries };
}

// Testo del preset con i valori della spada per le chiavi da conservare.
// Le chiavi da conservare che il preset non ha vengono aggiunte in fondo
// alla loro sezione. Restituisce anche l'elenco di cosa e' stato preso.
export function mergeConfig(presetText, deviceText, keepPatterns = DEFAULT_CONFIG_KEEP) {
  const rules = keepPatterns.map(p => p.trim()).filter(Boolean).map(p => {
    const slash = p.indexOf('/');
    return slash >= 0
      ? { sec: globToRegex(p.slice(0, slash)), key: globToRegex(p.slice(slash + 1)) }
      : { sec: /^$/, key: globToRegex(p) };
  });
  const keep = e => rules.some(r => r.sec.test(e.section) && r.key.test(e.key));
  const id = e => e.section.toLowerCase() + '\u0000' + e.key.toLowerCase();

  const dev = parseIni(deviceText);
  const devKept = new Map(dev.entries.filter(keep).map(e => [id(e), e]));
  const pre = parseIni(presetText);
  const eol = presetText.includes('\r\n') ? '\r\n' : '\n';
  const out = pre.lines.slice();
  const kept = [];

  for (const e of pre.entries) {
    const d = devKept.get(id(e));
    if (!d) continue;
    devKept.delete(id(e));
    if (d.value !== e.value) {
      out[e.line] = out[e.line].replace(/=.*$/, '=' + d.value);
      kept.push(`${e.section ? e.section + '/' : ''}${e.key}=${d.value}`);
    }
  }

  // Chiavi della spada che il preset non ha: in fondo alla loro sezione
  // (o alla parte globale, prima della prima sezione), in ordine.
  if (devKept.size) {
    const sectionEnd = new Map();   // sezione -> indice di riga dopo cui inserire
    let cur = '', lastContent = -1;
    pre.lines.forEach((line, i) => {
      const t = line.trim();
      const sec = /^\[([^\]]+)\]$/.exec(t);
      if (sec) { sectionEnd.set(cur.toLowerCase(), lastContent); cur = sec[1].trim(); lastContent = i; return; }
      if (t && !t.startsWith('#') && !t.startsWith(';')) lastContent = i;
    });
    sectionEnd.set(cur.toLowerCase(), lastContent);
    const inserts = new Map();
    for (const d of devKept.values()) {
      const sec = d.section.toLowerCase();
      let at = sectionEnd.get(sec);
      let text = `${d.key}=${d.value}`;
      if (at === undefined) { at = out.length - 1; text = `[${d.section}]${eol}` + text; sectionEnd.set(sec, at); }
      if (!inserts.has(at)) inserts.set(at, []);
      inserts.get(at).push(text);
      kept.push(`${d.section ? d.section + '/' : ''}${d.key}=${d.value} (aggiunta)`);
    }
    [...inserts.keys()].sort((a, b) => b - a).forEach(at => out.splice(at + 1, 0, ...inserts.get(at)));
  }
  return { text: out.join(eol), kept };
}

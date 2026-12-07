/* ==========================================================================
   spike.js - Fase 0 di EVA01 Loader.

   Pagina di prova, non il prodotto finale. Serve a rispondere a tre domande
   prima di scrivere il loader vero:
     1. Chrome lascia scegliere la RADICE del disco della spada (E:\) con
        showDirectoryPicker, oppure la blocca come "cartella di sistema"?
        Se la blocca, funziona il trascinamento del disco nella pagina?
     2. Quanto e' veloce la scrittura sulla SD attraverso l'USB MSC della
        spada (usbmscsdmmc.cpp scrive un settore alla volta)?
     3. Il firmware scritto dal browser fa partire FirmwareMSC? Chrome non
        scrive sul file: scrive FIRMWARE.BIN.crswap e lo rinomina alla
        chiusura, e non e' detto che FirmwareMSC riconosca la sequenza.

   Tutto quello che succede finisce nel log, da copiare e incollare in chat.
   ========================================================================== */
'use strict';

const $ = id => document.getElementById(id);

// --------------------------------------------------------------------------
// Log
// --------------------------------------------------------------------------
const logEl = $('log');
function log(msg, cls) {
  const line = `[${new Date().toISOString().slice(11, 23)}] ${msg}`;
  console.log(line);
  const div = document.createElement('div');
  div.textContent = line;
  if (cls) div.className = cls;
  logEl.appendChild(div);
  logEl.scrollTop = logEl.scrollHeight;
}
const logOk = m => log('OK   ' + m, 'ok');
const logErr = m => log('ERR  ' + m, 'err');
const logWarn = m => log('WARN ' + m, 'warn');
const errText = e => `${e && e.name ? e.name : 'Error'}: ${e && e.message ? e.message : e}`;

function setStatus(el, text, cls) {
  el.textContent = text;
  el.className = 'status' + (cls ? ' ' + cls : '');
}

const fmtBytes = n => n >= 1048576 ? (n / 1048576).toFixed(2) + ' MB'
                    : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B';
const fmtSpeed = (bytes, ms) => ms > 0 ? (bytes / 1048576 / (ms / 1000)).toFixed(2) + ' MB/s' : '-';
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const hex4 = n => '0x' + n.toString(16).padStart(4, '0').toUpperCase();

$('btnCopy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(logEl.innerText);
    logOk('Log copiato negli appunti');
  } catch (e) { logErr('Copia non riuscita: ' + errText(e)); }
};
$('btnClear').onclick = () => { logEl.textContent = ''; };

// --------------------------------------------------------------------------
// 0. Browser
// --------------------------------------------------------------------------
const hasPicker = 'showDirectoryPicker' in window;
const hasSerial = 'serial' in navigator;
const hasDropHandle = typeof DataTransferItem !== 'undefined' &&
                      'getAsFileSystemHandle' in DataTransferItem.prototype;

(function checkEnv() {
  log('User agent: ' + navigator.userAgent);
  log(`Pagina: ${location.href}  secureContext=${window.isSecureContext}`);
  log(`showDirectoryPicker=${hasPicker}  Web Serial=${hasSerial}  drop handle=${hasDropHandle}`);
  const missing = [];
  if (!window.isSecureContext) missing.push('pagina non sicura (serve https o localhost)');
  if (!hasPicker) missing.push('File System Access');
  if (!hasSerial) missing.push('Web Serial');
  if (missing.length) {
    setStatus($('envStatus'), 'Manca: ' + missing.join(', ') + ' - usa Chrome o Edge su PC', 'err');
    logErr('Browser incompleto: ' + missing.join(', '));
  } else {
    setStatus($('envStatus'), 'Browser compatibile', 'ok');
  }
})();

// --------------------------------------------------------------------------
// 1. Web Serial: la porta CDC che compare in modalita' USB
// --------------------------------------------------------------------------
const ESPRESSIF_VID = 0x303A;

function portText(port) {
  const i = port.getInfo();
  return `VID ${i.usbVendorId != null ? hex4(i.usbVendorId) : '?'} PID ${i.usbProductId != null ? hex4(i.usbProductId) : '?'}`;
}

let serialDisconnectAt = 0;   // usato dal test firmware: la spada si riavvia a fine scrittura

if (hasSerial) {
  navigator.serial.addEventListener('connect', e => {
    logOk('Porta seriale collegata: ' + portText(e.target));
    setStatus($('serialStatus'), 'Spada collegata (' + portText(e.target) + ')', 'ok');
  });
  navigator.serial.addEventListener('disconnect', e => {
    serialDisconnectAt = performance.now();
    logWarn('Porta seriale scollegata: ' + portText(e.target));
    setStatus($('serialStatus'), 'Spada scollegata', 'warn');
  });
  navigator.serial.getPorts().then(ports => {
    log(`Porte gia' autorizzate: ${ports.length}` + (ports.length ? ' -> ' + ports.map(portText).join(', ') : ''));
    if (ports.length) setStatus($('serialStatus'), 'Spada collegata (' + portText(ports[0]) + ')', 'ok');
  });
} else {
  $('btnSerial').disabled = true;
}

$('btnSerial').onclick = async () => {
  try {
    const port = await navigator.serial.requestPort({ filters: [{ usbVendorId: ESPRESSIF_VID }] });
    logOk('Porta scelta: ' + portText(port));
    setStatus($('serialStatus'), 'Spada collegata (' + portText(port) + ')', 'ok');
  } catch (e) {
    logErr('requestPort: ' + errText(e));
    setStatus($('serialStatus'), 'Nessuna porta Espressif scelta', 'err');
  }
};

// --------------------------------------------------------------------------
// Scelta di un disco: picker oppure trascinamento
// --------------------------------------------------------------------------
async function pickDirectory(id) {
  const t0 = performance.now();
  try {
    const dir = await window.showDirectoryPicker({ id, mode: 'readwrite' });
    logOk(`showDirectoryPicker -> "${dir.name}" (${(performance.now() - t0).toFixed(0)} ms)`);
    return dir;
  } catch (e) {
    // Se Chrome blocca la cartella mostra il suo avviso e poi rifiuta con
    // AbortError, come quando l'utente annulla: lo si distingue dal log.
    logErr('showDirectoryPicker: ' + errText(e) +
           ' (AbortError = annullato oppure cartella rifiutata da Chrome)');
    return null;
  }
}

function setupDrop(zone, onDir) {
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', e => {
    e.preventDefault();
    zone.classList.remove('over');
    if (!hasDropHandle) { logErr('getAsFileSystemHandle non disponibile'); return; }
    const item = [...e.dataTransfer.items].find(i => i.kind === 'file');
    if (!item) { logErr('Nel trascinamento non c\'e\' nessun file o disco'); return; }
    // getAsFileSystemHandle va chiamata subito, dentro l'evento: dopo il
    // primo await il dataTransfer non e' piu' leggibile.
    const pending = item.getAsFileSystemHandle();
    (async () => {
      try {
        const h = await pending;
        if (!h) { logErr('Trascinamento: nessun handle'); return; }
        if (h.kind !== 'directory') { logErr(`Trascinato un file ("${h.name}"), serve il disco`); return; }
        logOk(`Trascinamento -> "${h.name}"`);
        const perm = await h.requestPermission({ mode: 'readwrite' });
        log('Permesso di scrittura: ' + perm);
        if (perm !== 'granted') { logErr('Permesso di scrittura negato'); return; }
        onDir(h);
      } catch (e) { logErr('Trascinamento: ' + errText(e)); }
    })();
  });
}

async function listRoot(dir, max = 40) {
  const entries = [];
  for await (const [name, h] of dir.entries()) {
    let size = '';
    if (h.kind === 'file') {
      try { size = fmtBytes((await h.getFile()).size); } catch (e) { size = '(' + errText(e) + ')'; }
    }
    entries.push({ name, kind: h.kind, size });
    if (entries.length >= max) break;
  }
  log(`Contenuto di "${dir.name}" (${entries.length}${entries.length >= max ? '+' : ''} voci):`);
  for (const en of entries) log(`   ${en.kind === 'directory' ? '[DIR] ' : '      '}${en.name} ${en.size}`);
  return entries;
}

async function exists(dir, path) {
  const parts = path.split('/').filter(Boolean);
  try {
    let d = dir;
    for (let i = 0; i < parts.length - 1; i++) d = await d.getDirectoryHandle(parts[i]);
    const last = parts[parts.length - 1];
    try { await d.getFileHandle(last); return 'file'; }
    catch { await d.getDirectoryHandle(last); return 'directory'; }
  } catch { return null; }
}

// --------------------------------------------------------------------------
// 2. Disco SD
// --------------------------------------------------------------------------
let sdDir = null;
const sdButtons = ['btnSdWrite', 'btnSdOverwrite', 'btnSdSwap', 'btnSdClean'];
const TEST_DIR = 'eva01_test';

async function useSd(dir) {
  sdDir = null;
  sdButtons.forEach(id => { $(id).disabled = true; });
  try {
    await listRoot(dir);
    // Riconoscimento: i file che il firmware si aspetta sempre sulla SD
    const checks = ['config.txt', 'calib.txt', 'calib.cfg', 'sounds/common', 'sounds/common/USB_22050.wav'];
    const found = {};
    for (const p of checks) {
      found[p] = await exists(dir, p);
      log(`   controllo ${p}: ${found[p] || 'assente'}`);
    }
    if (await exists(dir, 'FIRMWARE.BIN')) {
      logWarn('Questo sembra il disco FIRMWARE, non la SD');
    }
    const isSaber = found['config.txt'] === 'file' && found['sounds/common'] === 'directory';
    if (isSaber) {
      setStatus($('sdStatus'), `SD della spada riconosciuta ("${dir.name}")`, 'ok');
      logOk('SD della spada riconosciuta');
    } else {
      setStatus($('sdStatus'), `"${dir.name}" non sembra la SD della spada (test abilitati comunque)`, 'warn');
      logWarn('config.txt o sounds/common mancanti: probabilmente non e\' la SD della spada');
    }
    if (found['config.txt'] === 'file') {
      const txt = await (await dir.getFileHandle('config.txt')).getFile();
      log(`config.txt: ${fmtBytes(txt.size)}, modificato ${new Date(txt.lastModified).toLocaleString()}`);
    }
    sdDir = dir;
    sdButtons.forEach(id => { $(id).disabled = false; });
  } catch (e) {
    logErr('Lettura del disco SD: ' + errText(e));
    setStatus($('sdStatus'), 'Disco non leggibile', 'err');
  }
}

$('btnSdPick').onclick = async () => {
  if (!hasPicker) return logErr('showDirectoryPicker non disponibile');
  const d = await pickDirectory('eva01-sd');
  if (d) await useSd(d); else setStatus($('sdStatus'), 'Nessun disco scelto (vedi log)', 'err');
};
setupDrop($('sdDrop'), useSd);

// Contenuto pseudo-casuale ripetibile (xorshift32): serve a verificare la
// rilettura senza tenere in memoria una copia del file.
function fillChunk(buf, seed) {
  const u32 = new Uint32Array(buf.buffer, buf.byteOffset, buf.byteLength >> 2);
  let x = seed >>> 0 || 0x9E3779B9;
  for (let i = 0; i < u32.length; i++) {
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    u32[i] = x;
  }
}

function progress(prefix, done, total, t0) {
  $(prefix + 'Prog').max = total;
  $(prefix + 'Prog').value = done;
  $(prefix + 'ProgTxt').textContent =
    `${fmtBytes(done)} / ${fmtBytes(total)}  ${fmtSpeed(done, performance.now() - t0)}`;
}

$('btnSdWrite').onclick = async () => {
  if (!sdDir) return;
  const sizeMb = Number($('sdSize').value);
  const CHUNK = 1 << 20;
  const total = sizeMb * CHUNK;
  const name = `data_${sizeMb}MB.bin`;
  sdButtons.forEach(id => { $(id).disabled = true; });
  try {
    log(`--- Test scrittura ${sizeMb} MB in ${TEST_DIR}/sub/${name} ---`);
    let t = performance.now();
    const sub = await (await sdDir.getDirectoryHandle(TEST_DIR, { create: true }))
                  .getDirectoryHandle('sub', { create: true });
    log(`Creazione cartelle: ${(performance.now() - t).toFixed(0)} ms`);

    const fh = await sub.getFileHandle(name, { create: true });
    const ws = await fh.createWritable({ keepExistingData: false });
    const buf = new Uint8Array(CHUNK);
    const t0 = performance.now();
    for (let i = 0; i < sizeMb; i++) {
      fillChunk(buf, i + 1);
      await ws.write(buf);
      progress('sd', (i + 1) * CHUNK, total, t0);
    }
    const tWrite = performance.now() - t0;
    // close() sposta il .crswap sul nome finale: su un disco lento e' qui
    // che si paga la scrittura vera, quindi si misura a parte.
    t = performance.now();
    await ws.close();
    const tClose = performance.now() - t;
    logOk(`Scrittura: write ${tWrite.toFixed(0)} ms + close ${tClose.toFixed(0)} ms = ` +
          `${fmtSpeed(total, tWrite + tClose)}`);

    // Rilettura e verifica. Attenzione: Windows puo' rispondere dalla sua
    // cache invece che dalla SD, quindi e' una verifica parziale.
    t = performance.now();
    const file = await fh.getFile();
    if (file.size !== total) throw new Error(`dimensione riletta ${file.size}, attesa ${total}`);
    let bad = -1;
    for (let i = 0; i < sizeMb && bad < 0; i++) {
      const got = new Uint8Array(await file.slice(i * CHUNK, (i + 1) * CHUNK).arrayBuffer());
      fillChunk(buf, i + 1);
      for (let j = 0; j < CHUNK; j++) if (got[j] !== buf[j]) { bad = i * CHUNK + j; break; }
    }
    const tRead = performance.now() - t;
    if (bad >= 0) logErr(`Verifica FALLITA al byte ${bad}`);
    else logOk(`Verifica rilettura OK (${tRead.toFixed(0)} ms, ${fmtSpeed(total, tRead)}; puo' venire dalla cache di Windows)`);
  } catch (e) {
    logErr('Test scrittura: ' + errText(e));
  } finally {
    sdButtons.forEach(id => { $(id).disabled = false; });
  }
};

$('btnSdOverwrite').onclick = async () => {
  if (!sdDir) return;
  try {
    log('--- Test sovrascrittura ---');
    const dir = await sdDir.getDirectoryHandle(TEST_DIR, { create: true });
    const fh = await dir.getFileHandle('hello.txt', { create: true });
    for (const text of ['prima versione, testo piu\' lungo della seconda\n', 'seconda\n']) {
      const ws = await fh.createWritable({ keepExistingData: false });
      await ws.write(text);
      await ws.close();
      const back = await (await fh.getFile()).text();
      if (back === text) logOk(`Scritto e riletto ${JSON.stringify(text)}`);
      else logErr(`Riletto ${JSON.stringify(back)} invece di ${JSON.stringify(text)}`);
    }
  } catch (e) { logErr('Test sovrascrittura: ' + errText(e)); }
};

async function findSwap(dir, path, depth) {
  let n = 0;
  for await (const [name, h] of dir.entries()) {
    if (h.kind === 'file' && /\.crswap$/i.test(name)) { logWarn('Residuo: ' + path + name); n++; }
    else if (h.kind === 'directory' && depth > 0) n += await findSwap(h, path + name + '/', depth - 1);
  }
  return n;
}

$('btnSdSwap').onclick = async () => {
  if (!sdDir) return;
  try {
    const n = await findSwap(sdDir, '/', 2);
    if (n) logWarn(`${n} file .crswap rimasti`); else logOk('Nessun file .crswap rimasto');
  } catch (e) { logErr('Ricerca .crswap: ' + errText(e)); }
};

$('btnSdClean').onclick = async () => {
  if (!sdDir) return;
  try {
    await sdDir.removeEntry(TEST_DIR, { recursive: true });
    logOk(`Cartella ${TEST_DIR} rimossa`);
  } catch (e) {
    if (e.name === 'NotFoundError') log(`${TEST_DIR} non c'era`);
    else logErr('Rimozione: ' + errText(e));
  }
};

// --------------------------------------------------------------------------
// 3. Disco FIRMWARE
// --------------------------------------------------------------------------
let fwDir = null;
let fwBin = null;   // { name, bytes }

function updateFwButton() { $('btnFwWrite').disabled = !(fwDir && fwBin); }

async function useFw(dir) {
  fwDir = null;
  try {
    await listRoot(dir);
    const kind = await exists(dir, 'FIRMWARE.BIN');
    if (kind === 'file') {
      const f = await (await dir.getFileHandle('FIRMWARE.BIN')).getFile();
      log(`FIRMWARE.BIN presente: ${fmtBytes(f.size)}`);
      setStatus($('fwStatus'), `Disco FIRMWARE riconosciuto ("${dir.name}")`, 'ok');
      logOk('Disco FIRMWARE riconosciuto');
    } else {
      setStatus($('fwStatus'), `"${dir.name}" non contiene FIRMWARE.BIN`, 'warn');
      logWarn('FIRMWARE.BIN non trovato: probabilmente non e\' il disco giusto');
    }
    if (await exists(dir, 'config.txt')) logWarn('Questo sembra il disco SD, non FIRMWARE');
    fwDir = dir;
  } catch (e) {
    logErr('Lettura del disco FIRMWARE: ' + errText(e));
    setStatus($('fwStatus'), 'Disco non leggibile', 'err');
  }
  updateFwButton();
}

$('btnFwPick').onclick = async () => {
  if (!hasPicker) return logErr('showDirectoryPicker non disponibile');
  const d = await pickDirectory('eva01-fw');
  if (d) await useFw(d); else setStatus($('fwStatus'), 'Nessun disco scelto (vedi log)', 'err');
};
setupDrop($('fwDrop'), useFw);

// Intestazione dell'immagine ESP (esp_image_header_t) e descrittore
// dell'app (esp_app_desc_t, subito dopo il primo segmento: offset 32).
const CHIP_IDS = { 0: 'ESP32', 2: 'ESP32-S2', 5: 'ESP32-C3', 9: 'ESP32-S3', 12: 'ESP32-C2', 13: 'ESP32-C6', 16: 'ESP32-H2' };
const ESP32S3_CHIP_ID = 9;

function cstr(bytes, off, len) {
  const s = bytes.subarray(off, off + len);
  const end = s.indexOf(0);
  return new TextDecoder().decode(end >= 0 ? s.subarray(0, end) : s);
}

function parseImage(bytes) {
  const problems = [];
  if (bytes.length < 256) return { problems: ['file troppo corto'] };
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[0] !== 0xE9) problems.push(`magic 0x${bytes[0].toString(16)} invece di 0xE9: non e' un firmware ESP`);
  const chipId = dv.getUint16(12, true);
  if (chipId !== ESP32S3_CHIP_ID) problems.push(`chip ${CHIP_IDS[chipId] || chipId}, non ESP32-S3`);
  const descMagic = dv.getUint32(32, true);
  const info = {
    segments: bytes[1],
    chip: CHIP_IDS[chipId] || String(chipId),
    descOk: descMagic === 0xABCD5432,
    version: cstr(bytes, 48, 32),
    project: cstr(bytes, 80, 32),
    time: cstr(bytes, 112, 16),
    date: cstr(bytes, 128, 16),
    idf: cstr(bytes, 144, 32)
  };
  if (!info.descOk) problems.push('descrittore dell\'app assente');
  return { info, problems };
}

$('fwFile').onchange = async () => {
  fwBin = null;
  const f = $('fwFile').files[0];
  if (!f) { updateFwButton(); return; }
  try {
    const bytes = new Uint8Array(await f.arrayBuffer());
    const sha = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    const { info, problems } = parseImage(bytes);
    log(`--- Firmware "${f.name}" ${fmtBytes(bytes.length)} ---`);
    log(`   sha256 ${sha}`);
    if (info) log(`   chip ${info.chip}, segmenti ${info.segments}, app "${info.project}" ver "${info.version}", ` +
                  `build ${info.date} ${info.time}, IDF ${info.idf}`);
    if (problems.length) {
      problems.forEach(p => logErr('   ' + p));
      setStatus($('binStatus'), 'File non valido: ' + problems[0], 'err');
    } else {
      fwBin = { name: f.name, bytes };
      setStatus($('binStatus'), `OK: ${fmtBytes(bytes.length)}, ${info.chip}`, 'ok');
      logOk('Firmware valido per ESP32-S3');
    }
  } catch (e) {
    logErr('Lettura firmware: ' + errText(e));
    setStatus($('binStatus'), 'File non leggibile', 'err');
  }
  updateFwButton();
};

$('btnFwWrite').onclick = async () => {
  if (!fwDir || !fwBin) return;
  const target = $('fwTarget').value;
  if (!confirm(`Scrivere "${fwBin.name}" (${fmtBytes(fwBin.bytes.length)}) come ${target} sul disco "${fwDir.name}"?\n` +
               'Se l\'aggiornamento parte, la spada si riavvia da sola alla fine.')) return;
  $('btnFwWrite').disabled = true;
  const total = fwBin.bytes.length;
  const CHUNK = 64 * 1024;
  serialDisconnectAt = 0;
  try {
    log(`--- Scrittura firmware come ${target} ---`);
    const fh = await fwDir.getFileHandle(target, { create: true });
    const ws = await fh.createWritable({ keepExistingData: false });
    const t0 = performance.now();
    for (let off = 0; off < total; off += CHUNK) {
      await ws.write(fwBin.bytes.subarray(off, Math.min(off + CHUNK, total)));
      progress('fw', Math.min(off + CHUNK, total), total, t0);
    }
    const tWrite = performance.now() - t0;
    const tc = performance.now();
    await ws.close();
    const tClose = performance.now() - tc;
    logOk(`Firmware scritto: write ${tWrite.toFixed(0)} ms + close ${tClose.toFixed(0)} ms`);
    if (serialDisconnectAt) logOk('La porta seriale si e\' gia\' scollegata: la spada si sta riavviando');
    else log('Attendo 20 s il riavvio della spada (scollegamento della porta seriale, se autorizzata al punto 1)…');
    const start = performance.now();
    while (!serialDisconnectAt && performance.now() - start < 20000) {
      await new Promise(r => setTimeout(r, 250));
    }
    if (serialDisconnectAt) logOk(`Riavvio rilevato ${((serialDisconnectAt - t0) / 1000).toFixed(1)} s dopo l'inizio della scrittura`);
    else logWarn('Nessun riavvio rilevato in 20 s: controlla la lama e il log seriale della spada');
  } catch (e) {
    // Se FirmwareMSC parte durante la scrittura la spada puo' sparire prima
    // del close(): l'errore qui non significa per forza aggiornamento fallito.
    logErr('Scrittura firmware: ' + errText(e) +
           (serialDisconnectAt ? ' (la spada si e\' scollegata: forse si sta gia\' riavviando)' : ''));
  } finally {
    updateFwButton();
  }
};

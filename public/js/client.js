/* ==========================================================================
   client.js - procedura guidata per aggiornare la spada.

   Passi: browser -> preset -> spada in modalita' USB -> disco SD ->
   opzioni -> installazione -> firmware (facoltativo) -> fine.
   Con "Solo firmware" si salta dalla modalita' USB direttamente al firmware;
   con un preset si puo' aggiungere il firmware, installato dopo i file.

   Sulla SD resta eva01_preset.json con l'impronta di ogni file installato:
   la volta successiva si scrivono solo i file cambiati, e un'installazione
   interrotta riprende da dove si era fermata. La scrittura via USB MSC e'
   lenta (circa 0.25 MB/s), quindi evitare scritture inutili conta.
   ========================================================================== */

import { $, h, fmtBytes, fmtDuration, fmtDate, sha256Hex, cmpVersion, errText, saveBlob, sleep } from './lib/util.js';
import { COMPONENTS, COMPONENT, classifyPath, groupFiles, mergeConfig, DEFAULT_CONFIG_KEEP, MARKER_FILE, INFO_FILE, MANIFEST_FORMAT, LEGACY_CALIB } from './lib/model.js';
import { listPresets, getPreset, listFirmware, downloadBlob } from './lib/api.js';
import { pickDisk, ensurePermission, readFile, readJson, writeFile, removeFile, scanTree, removeEmptyDirs, probeBlockedNames } from './lib/fsx.js';
import { makeZipBlob, ZipWriter } from './lib/zip.js';
import { checkFirmware } from './lib/esp.js';
import { isDev, devSeed } from './lib/dev.js';
import { artFrame, icon, LOGO } from './lib/art.js';
import { log as reg, fileLines, startLog } from './lib/logbox.js';

const view = $('#view');
const ESPRESSIF_VID = 0x303A;
const SPEED_KEY = 'eva01loader.writeSpeed';
const DEFAULT_SPEED = 0.25 * 1048576;   // byte/s misurati con la pagina di prova (fase 0)

const STEPS = [
  { id: 'browser', label: 'Browser' },
  { id: 'preset', label: 'Preset' },
  { id: 'usb', label: 'Collega la spada' },
  { id: 'sd', label: 'Disco dei file' },
  { id: 'options', label: 'Cosa aggiornare' },
  { id: 'install', label: 'Installazione' },
  { id: 'firmware', label: 'Disco del firmware' },
  { id: 'done', label: 'Fine' },
];

const S = {
  step: 'browser',
  presets: null,
  latestFirmware: null,
  firmwareList: null,
  choice: null,          // { kind: 'preset', preset } | { kind: 'firmware' }
  manifest: null,
  sd: null,              // handle del disco SD
  sdState: null,         // { marker, info, configText, calibSha, scan }
  presetConfigText: null,
  options: null,
  plan: null,
  firmwareWanted: false,
  firmwareVersion: null,
  report: [],            // righe del riepilogo finale
  serial: { supported: 'serial' in navigator, connected: false, lastDisconnect: 0 },
};

if (isDev()) $('#devBadge').classList.remove('hidden');
$('.brand').insertAdjacentHTML('afterbegin', LOGO);
startLog('EVA01 Loader - pagina utente' + (isDev() ? ' (sviluppo)' : ''));

// --------------------------------------------------------------------------
// Navigazione
// --------------------------------------------------------------------------
function visibleSteps() {
  if (S.choice && S.choice.kind === 'firmware') return STEPS.filter(s => !['sd', 'options', 'install'].includes(s.id));
  if (S.choice && !S.firmwareWanted) return STEPS.filter(s => s.id !== 'firmware');
  return STEPS;
}

// Firmware proposto con un preset: quello indicato dal preset, altrimenti
// l'ultimo della libreria (l'utente puo' sempre aggiungerlo)
function presetFirmware(p) {
  return (p && p.firmware) || S.latestFirmware || null;
}

function renderSteps() {
  const steps = visibleSteps();
  const cur = steps.findIndex(s => s.id === S.step);
  $('#steps').replaceChildren(...steps.map((s, i) =>
    h('li', { class: i < cur ? 'done' : i === cur ? 'current' : '', 'data-n': String(i + 1) }, s.label)));
}

function go(step) {
  S.step = step;
  renderSteps();
  view.replaceChildren();
  window.scrollTo(0, 0);
  ({ browser: stepBrowser, preset: stepPreset, usb: stepUsb, sd: stepSd, options: stepOptions,
     install: stepInstall, firmware: stepFirmware, done: stepDone })[step]();
}

const panel = (...children) => h('div.panel.stack', null, ...children);
const msg = (kind, ...children) => h(`div.msg.${kind}`, null, ...children);
const nav = (...buttons) => h('div.row.between', { style: 'margin-top:16px' }, ...buttons);
const back = to => h('button.secondary', { onclick: () => go(to) }, icon('back'), 'Indietro');
const fwd = (label, onclick, attrs = {}) => h('button.big', { onclick, ...attrs }, label, icon('arrow'));

// --------------------------------------------------------------------------
// Porta seriale: conferma che la spada e' collegata in modalita' USB
// --------------------------------------------------------------------------
function setSerial(connected) {
  S.serial.connected = connected;
  const badge = $('#serialBadge');
  badge.classList.remove('hidden');
  badge.classList.toggle('on', connected);
  badge.firstElementChild.className = 'status-dot' + (connected ? ' ok' : '');
  badge.lastElementChild.textContent = connected ? 'spada collegata' : 'spada non rilevata';
  document.dispatchEvent(new CustomEvent('serialchange'));
}

if (S.serial.supported && !isDev()) {
  navigator.serial.addEventListener('connect', e => { if (e.target.getInfo().usbVendorId === ESPRESSIF_VID) setSerial(true); });
  navigator.serial.addEventListener('disconnect', e => {
    if (e.target.getInfo().usbVendorId === ESPRESSIF_VID) { S.serial.lastDisconnect = Date.now(); setSerial(false); }
  });
  navigator.serial.getPorts().then(ports => {
    if (ports.some(p => p.getInfo().usbVendorId === ESPRESSIF_VID)) setSerial(true);
  });
}

// --------------------------------------------------------------------------
// 1. Browser
// --------------------------------------------------------------------------
function stepBrowser() {
  const okFs = 'showDirectoryPicker' in window || isDev();
  if (okFs && window.isSecureContext) return go('preset');
  view.append(panel(
    h('h2', null, 'Serve un altro browser'),
    msg('err', 'Questa pagina scrive i file direttamente sulla scheda della spada, e solo ',
      h('b', null, 'Google Chrome'), ' o ', h('b', null, 'Microsoft Edge'), ' su computer (Windows, Mac o Linux) lo permettono.'),
    h('p.muted', null, 'Firefox, Safari, i telefoni e i tablet non hanno questa funzione. Apri questo stesso indirizzo con Chrome o Edge.')));
  stepPreset(true);
}

// --------------------------------------------------------------------------
// 2. Pacchetti: tabella dei preset con la cronologia delle versioni e
//    tabella dei firmware. Ogni riga si puo' installare o scaricare.
//    Con downloadOnly (browser senza accesso ai dischi) si puo' solo scaricare.
// --------------------------------------------------------------------------
const OLD_VISIBLE = 3;   // versioni precedenti mostrate prima di "Mostra tutte"

async function stepPreset(downloadOnly = false) {
  const body = h('div.stack', null, h('p.muted', null, 'Caricamento dei pacchetti…'));
  const fwChoice = h('div');
  const next = fwd('Avanti', () => go('usb'), { disabled: !S.choice });
  view.append(panel(
    h('h2', null, downloadOnly ? 'Pacchetti scaricabili' : 'Cosa vuoi installare?'),
    h('p.lead', null, downloadOnly
      ? 'Puoi scaricare ogni versione come archivio .zip o .bin da copiare a mano sulla spada.'
      : 'Scegli una riga da installare, oppure scarica il pacchetto sul computer. Dopo potrai decidere parte per parte cosa installare: suoni, pagine web, configurazione e calibrazione.'),
    body,
    downloadOnly ? null : fwChoice,
    downloadOnly ? null : h('div.row.end', { style: 'margin-top:22px' }, next)));

  // Con un preset scelto: firmware si' o no (si installa dopo i file)
  const renderFwChoice = () => {
    const fw = S.choice && S.choice.kind === 'preset' ? presetFirmware(S.choice.preset) : null;
    if (!fw) { fwChoice.replaceChildren(); return; }
    const row = h('label.fwopt');
    const box = h('input', { type: 'checkbox', checked: S.firmwareWanted, onchange: e => {
      S.firmwareWanted = e.target.checked; S.fwUserSet = true; row.classList.toggle('on', S.firmwareWanted); renderSteps();
    } });
    row.classList.toggle('on', S.firmwareWanted);
    row.append(icon('firmware', 'big'),
      h('div.txt', null, h('b', null, `Installa anche il firmware ${fw.version}`),
        h('div.flowline', null, h('span.pill', null, '1 · file sul disco grande'), icon('arrow'), h('span.pill', null, '2 · firmware sul disco piccolo'), icon('arrow'), h('span.pill', null, 'la spada si riavvia'))),
      h('span.switch', null, box, h('span')));
    fwChoice.replaceChildren(row);
  };

  try {
    if (!S.presets) {
      const [r, f] = await Promise.all([listPresets(), listFirmware()]);
      S.presets = r.presets;
      S.latestFirmware = r.latestFirmware;
      S.firmwareList = f.firmware;
      reg.info(`Preset pubblicati: ${S.presets.length}; firmware in libreria: ${S.firmwareList.length}`,
        S.presets.map(p => `${p.id} v${p.version} "${p.name}", versioni: ${(p.history || []).map(x => x.version).join(', ')}`));
    }
  } catch (e) {
    body.replaceChildren(msg('err', 'Il server non risponde: ' + errText(e) + '. Controlla la connessione e ricarica la pagina.'));
    reg.error('Elenco dei pacchetti', e);
    return;
  }

  const rows = [];   // { tr, match(choice) }
  const markSelected = () => { for (const r of rows) r.tr.classList.toggle('selected', !!S.choice && r.match(S.choice)); };
  const select = choice => {
    const same = S.choice && S.choice.kind === choice.kind && (choice.kind === 'preset'
      ? S.choice.preset.id === choice.preset.id && S.choice.preset.version === choice.preset.version
      : S.choice.firmware.version === choice.firmware.version);
    S.choice = choice;
    S.manifest = null;
    if (!same) {
      const fw = choice.kind === 'preset' ? presetFirmware(choice.preset) : choice.firmware;
      S.firmwareWanted = choice.kind === 'firmware' || !!(choice.preset && choice.preset.firmware);
      S.firmwareVersion = fw ? fw.version : null;
      S.fwUserSet = false;
      reg.info(choice.kind === 'firmware' ? `Scelto: solo firmware ${choice.firmware.version}`
        : `Scelto il preset "${choice.preset.name}" (${choice.preset.id}) v${choice.preset.version}` +
          (presetFirmware(choice.preset) ? `, firmware proposto ${presetFirmware(choice.preset).version}` : ', nessun firmware'));
    }
    markSelected();
    next.disabled = false;
    renderFwChoice();
    renderSteps();
  };

  const radio = () => downloadOnly ? null : h('td.pick', null, h('span.tick', null, icon('check')));
  const dlButton = (label, run) => {
    const btn = h('button.secondary.dl', { type: 'button', title: label, onclick: async e => {
      e.stopPropagation();
      if (btn.disabled) return;
      btn.disabled = true;
      const text = btn.lastChild;
      try { await run(p => { text.textContent = p; }); text.textContent = 'Scaricato'; }
      catch (err) { text.textContent = 'Riprova'; reg.error(label, err); alert(`${label}: ${errText(err)}`); }
      finally { btn.disabled = false; }
    } }, icon('download'), h('span', null, label.startsWith('Scarica .bin') ? '.bin' : '.zip'));
    return btn;
  };
  const contentChips = summary => h('div.chips.tight', null,
    COMPONENTS.filter(c => summary[c.id] && summary[c.id].count).map(c =>
      h('span.chip', { title: `${c.label}: ${summary[c.id].count} file, ${fmtBytes(summary[c.id].size)}` }, icon(c.id),
        c.kind === 'folder' ? `${c.label} · ${summary[c.id].count}` : c.label)));

  // --- tabella dei preset ---------------------------------------------------
  const presetHead = h('tr', null, downloadOnly ? null : h('th'), h('th', null, 'Versione'),
    h('th', null, 'Data'), h('th', null, 'Contenuto'), h('th', null, 'Firmware'), h('th.num', null, 'Dimensione'), h('th', null, 'Scarica'));
  const presetBody = h('tbody');
  for (const p of S.presets) {
    const history = p.history && p.history.length ? p.history : [{ ...p }];
    const cols = downloadOnly ? 6 : 7;
    presetBody.append(h('tr.group', null, h('td', { colspan: String(cols) },
      h('b', null, p.name), p.description ? h('span.small.muted', null, ' · ' + p.description) : null)));
    const older = [];
    history.forEach((v, i) => {
      const total = v.size != null ? v.size : Object.values(v.summary).reduce((s, x) => s + x.size, 0);
      const tr = h('tr.pkg' + (i === 0 ? '.current' : '.old'), { onclick: downloadOnly ? null : () => select({ kind: 'preset', preset: v }) },
        radio(),
        // Nome e descrizione sono nell'intestazione del gruppo: qui solo se la versione ne aveva altri
        h('td', null, h('span.what.nowrap', null, `v${v.version}`, i === 0 ? h('span.badge', null, 'attuale') : null),
          v.name !== p.name ? h('div.small.muted', null, v.name) : null,
          v.description && v.description !== p.description ? h('div.small.muted', null, v.description) : null),
        h('td.nowrap', null, fmtDate(v.created)),
        h('td', null, contentChips(v.summary)),
        h('td.nowrap', null, v.firmware ? v.firmware.version : h('span.muted', null, '-')),
        h('td.num.nowrap', null, fmtBytes(total)),
        h('td', null, dlButton(`Scarica .zip di ${v.name} v${v.version}`, progress => downloadPresetZip(v, progress))));
      rows.push({ tr, match: c => c.kind === 'preset' && c.preset.id === v.id && c.preset.version === v.version });
      if (i > OLD_VISIBLE) { tr.classList.add('hidden'); older.push(tr); }
      presetBody.append(tr);
    });
    // Una sola riga nascosta non vale un pulsante: si mostra e basta
    if (older.length === 1) older.pop().classList.remove('hidden');
    if (older.length) {
      const more = h('tr.more', null, h('td', { colspan: String(cols) },
        h('button.link', { type: 'button', onclick: () => { older.forEach(tr => tr.classList.remove('hidden')); more.remove(); } },
          `Mostra altre ${older.length} versioni precedenti`)));
      presetBody.append(more);
    }
  }

  // --- tabella dei firmware -------------------------------------------------
  const fwHead = h('tr', null, downloadOnly ? null : h('th'), h('th', null, 'Versione'), h('th', null, 'Data'),
    h('th', null, 'Note'), h('th.num', null, 'Dimensione'), h('th', null, 'Scarica'));
  const fwBody = h('tbody');
  S.firmwareList.forEach((f, i) => {
    const tr = h('tr.pkg' + (i === 0 ? '.current' : '.old'), { onclick: downloadOnly ? null : () => select({ kind: 'firmware', firmware: f }) },
      radio(),
      h('td.nowrap', null, h('span.what', null, f.version), i === 0 ? h('span.badge', null, 'ultima') : null),
      h('td.nowrap', null, fmtDate(f.uploaded)),
      h('td', null, f.notes ? h('span.small', null, f.notes) : h('span.muted', null, '-')),
      h('td.num.nowrap', null, fmtBytes(f.size)),
      h('td', null, dlButton(`Scarica .bin del firmware ${f.version}`, async progress => {
        progress('…');
        const data = await downloadBlob(f.sha256, f.size);
        saveBlob(new Blob([data], { type: 'application/octet-stream' }), `EVA01_${f.version}.bin`);
      })));
    rows.push({ tr, match: c => c.kind === 'firmware' && c.firmware.version === f.version });
    fwBody.append(tr);
  });

  body.replaceChildren(
    h('h3.tabtitle', null, icon('sounds'), 'Preset'),
    S.presets.length ? h('div.tablewrap', null, h('table.pkgs', null, h('thead', null, presetHead), presetBody))
      : h('p.muted', null, 'Al momento non ci sono preset disponibili.'),
    h('h3.tabtitle', null, icon('firmware'), downloadOnly ? 'Firmware' : 'Solo firmware'),
    downloadOnly ? null : h('p.small.muted', null, 'Aggiorna solo il programma della spada: suoni, pagine web e impostazioni restano come sono.'),
    S.firmwareList.length ? h('div.tablewrap', null, h('table.pkgs', null, h('thead', null, fwHead), fwBody))
      : h('p.muted', null, 'Nessun firmware disponibile.'));
  markSelected();
  renderFwChoice();
}

// Scarica tutti i file di una versione di preset e li mette in uno zip, con
// la stessa struttura di cartelle della scheda della spada
async function downloadPresetZip(v, progress) {
  progress('0%');
  const man = await getPreset(v.id, v.version);
  const files = man.files;
  const total = files.reduce((s, f) => s + f.size, 0) || 1;
  const date = new Date(man.created);
  const parts = [];
  const zw = new ZipWriter(async c => { parts.push(c); });
  // Fino a 4 download in parallelo, aggiunti allo zip nell'ordine del manifest
  const pending = [];
  const start = i => { if (i < files.length) pending[i] = downloadBlob(files[i].sha256, files[i].size); };
  for (let i = 0; i < 4; i++) start(i);
  let done = 0;
  for (let i = 0; i < files.length; i++) {
    const data = await pending[i];
    pending[i] = null;
    start(i + 4);
    await zw.add(files[i].path, data, date);
    done += files[i].size;
    progress(Math.floor(done * 100 / total) + '%');
  }
  await zw.close();
  saveBlob(new Blob(parts, { type: 'application/zip' }), `${man.id}-v${man.version}.zip`);
  reg.ok(`Scaricato ${man.id}-v${man.version}.zip: ${files.length} file, ${fmtBytes(total)}`);
}

// --------------------------------------------------------------------------
// 3. Modalita' USB: guida in quattro sotto-passi illustrati
// --------------------------------------------------------------------------
const USB_GUIDE = [
  { art: 'power', short: 'Accendi',
    title: 'Accendi la spada',
    text: ['Accendi la spada come fai di solito e ', h('b', null, 'lascia la lama spenta'), '.'],
    tip: 'Se la lama è accesa, spegnila prima di andare avanti.' },
  { art: 'hold', short: 'Tieni premuto',
    title: 'Tieni premuto il pulsante per 3 secondi',
    text: ['Il pulsante è sul ', h('b', null, 'fondo dell’impugnatura'), '. Tienilo premuto finché senti il ', h('b', null, 'suono della modalità USB'),
      '. Poi lascia: la lama si accende ', h('b', null, 'piano, di blu, e pulsa'), '.'],
    tip: 'Due clic veloci attivano invece il WiFi: in quel caso spegni la spada e riprova.' },
  { art: 'cable', short: 'Collega',
    title: 'Collega la spada al computer',
    text: ['Usa un ', h('b', null, 'cavo USB-C adatto ai dati'), ' e collegalo direttamente al computer.'],
    tip: 'Alcuni cavi servono solo per la ricarica: se non succede niente, prova un altro cavo.' },
  { art: 'drives', short: 'Due dischi',
    title: 'Aspetta i due dischi della spada',
    text: ['Dopo qualche secondo Windows mostra ', h('b', null, 'due nuovi dischi'), ': uno grande con i file della spada ',
      '(sounds, config.txt) e uno piccolo con FIRMWARE.BIN. Le lettere (E:, F:…) possono essere diverse.'],
    tip: 'Se Windows propone di analizzare e correggere il disco, scegli «Continua senza analizzare».' },
];

function stepUsb() {
  if (S.usbSub == null) S.usbSub = 0;
  if (S.serial.connected) S.usbSub = USB_GUIDE.length - 1;
  const seen = new Set([S.usbSub]);
  const host = h('div');
  const detected = h('div');
  const dots = h('div.dots');

  const refreshDetect = () => {
    if (S.usbSub !== USB_GUIDE.length - 1) { detected.replaceChildren(); return; }
    if (isDev()) {
      detected.replaceChildren(msg('info', icon('info'), 'Modalità sviluppo: la spada è simulata.'));
    } else if (!S.serial.supported) {
      detected.replaceChildren(msg('info', icon('info'), 'Questo browser non può rilevare la spada da solo: quando vedi i dischi in Esplora risorse, vai avanti.'));
    } else if (S.serial.connected) {
      detected.replaceChildren(msg('ok', h('span.status-dot.ok'), h('b', null, 'Spada rilevata in modalità USB.'), ' Puoi andare avanti.'));
    } else {
      detected.replaceChildren(msg('info', h('span.status-dot.wait'), h('span', null, 'In attesa della spada… '),
        h('button.secondary', { onclick: requestSerial }, icon('usb'), 'Rileva la spada'),
        h('div.small.muted', { style: 'flex-basis:100%' }, 'Il browser chiede il permesso di vedere la spada: scegli la voce "USB JTAG/serial" o "Lightsaber" (Espressif) e premi Connetti. Serve solo la prima volta.')));
    }
  };

  const show = i => {
    S.usbSub = i;
    seen.add(i);
    const g = USB_GUIDE[i];
    const last = i === USB_GUIDE.length - 1;
    dots.replaceChildren(...USB_GUIDE.map((s, k) =>
      h('button', { class: (k === i ? 'on' : '') + (seen.has(k) ? ' seen' : ''), onclick: () => show(k) }, `${k + 1} · ${s.short}`)));
    host.replaceChildren(h('div.guide', null,
      artFrame(g.art),
      h('div.text', null,
        h('div.num', null, `Passo ${i + 1} di ${USB_GUIDE.length}`),
        h('h3', null, g.title),
        h('p', null, ...g.text),
        g.tip ? h('div.tip', null, icon('warn'), h('span', null, g.tip)) : null)));
    refreshDetect();
    navBox.replaceChildren(...nav(
      h('button.secondary', { onclick: () => (i ? show(i - 1) : go('preset')) }, icon('back'), 'Indietro'),
      last ? fwd('Avanti', leave) : fwd('Fatto', () => show(i + 1))).childNodes);
  };
  const leave = () => {
    document.removeEventListener('serialchange', onChange);
    go(S.choice.kind === 'firmware' ? 'firmware' : 'sd');
  };
  const onChange = () => {
    if (S.step !== 'usb') return;
    if (S.serial.connected && S.usbSub !== USB_GUIDE.length - 1) show(USB_GUIDE.length - 1);
    else refreshDetect();
  };
  document.addEventListener('serialchange', onChange);

  const navBox = h('div.row.between', { style: 'margin-top:20px' });
  view.append(panel(
    h('h2', null, 'Metti la spada in modalità USB'),
    h('p.lead', null, 'Quattro gesti, poi il computer vede la spada come due dischi.'),
    host, detected, dots, navBox));
  show(S.usbSub);
}

async function requestSerial() {
  try {
    await navigator.serial.requestPort({ filters: [{ usbVendorId: ESPRESSIF_VID }] });
    setSerial(true);
  } catch (e) {
    if (e.name !== 'NotFoundError') alert('Rilevamento non riuscito: ' + errText(e));
  }
}

// --------------------------------------------------------------------------
// 4. Disco SD
// --------------------------------------------------------------------------
function stepSd() {
  const out = h('div');
  const next = fwd('Avanti', () => go('options'), { disabled: !S.sd });

  const choose = async () => {
    let dir;
    try {
      dir = await pickDisk('eva01-sd');
      if (!(await ensurePermission(dir))) throw new Error('permesso di scrittura negato');
    } catch (e) {
      if (e.name === 'AbortError') {
        out.replaceChildren(msg('warn', 'Nessun disco scelto. Se Chrome ha detto che la cartella "contiene file di sistema", hai scelto il disco sbagliato (per esempio C:).'));
      } else {
        out.replaceChildren(msg('err', 'Disco non accessibile: ' + errText(e)));
      }
      return;
    }
    out.replaceChildren(h('p.muted', null, 'Controllo del disco…'));
    next.disabled = true;
    S.sd = null;
    S.sdState = null;
    try {
      const [cfg, sounds, fwbin] = await Promise.all([readFile(dir, 'config.txt'), hasDir(dir, 'sounds'), readFile(dir, 'FIRMWARE.BIN')]);
      reg.info(`Disco scelto: "${dir.name}" - config.txt ${cfg ? cfg.size + ' B' : 'assente'}, cartella sounds ${sounds ? 'presente' : 'assente'}${fwbin ? ', contiene FIRMWARE.BIN' : ''}`);
      if (fwbin && !cfg) {
        out.replaceChildren(msg('err', 'Questo è il disco piccolo del firmware (contiene FIRMWARE.BIN). Scegli l\'altro disco, quello con la cartella sounds e config.txt.'));
        return;
      }
      const marker = await readJson(dir, MARKER_FILE);
      const info = await readJson(dir, INFO_FILE);
      const looksRight = !!cfg && sounds;
      const show = [];
      if (!looksRight) {
        const ok = h('input', { type: 'checkbox', onchange: e => { next.disabled = !e.target.checked; } });
        show.push(msg('warn', h('b', null, `Il disco "${dir.name}" non sembra la scheda della spada`), ' (mancano ',
          !cfg ? 'config.txt' : '', !cfg && !sounds ? ' e ' : '', !sounds ? 'la cartella sounds' : '', ').',
          h('div', { style: 'margin-top:8px' }, h('label.check', null, ok, h('span', null, 'È la scheda della spada (per esempio una scheda nuova e vuota): continua lo stesso')))));
      } else {
        show.push(msg('ok', icon('check'), h('b', null, `Scheda della spada riconosciuta: ${dir.name}`)));
        next.disabled = false;
      }
      show.push(h('p.small.muted', null,
        marker && marker.preset ? `Installato con EVA01 Loader: ${marker.preset.name} v${marker.preset.version} (${fmtDate(marker.updated)})${marker.status === 'complete' ? '' : ' - installazione non terminata'}`
          : 'Nessuna installazione precedente fatta con EVA01 Loader: la prima volta può richiedere più tempo.'));
      if (info && info.fw_version) show.push(h('p.small.muted', null, `Firmware della spada: ${info.fw_version}`));
      S.sd = dir;
      S.sdState = { marker, info };
      reg.info('Stato della scheda', [
        marker ? `eva01_preset.json: ${marker.preset ? marker.preset.id + ' v' + marker.preset.version : '?'}, ${marker.status}, ${Object.keys(marker.files || {}).length} file registrati` : 'eva01_preset.json: assente',
        info ? `eva01_info.json: firmware ${info.fw_version}, build ${info.fw_build}, hash ${String(info.fw_hash).slice(0, 12)}` : 'eva01_info.json: assente (firmware precedente alla 1.0.8?)']);
      out.replaceChildren(...show);
    } catch (e) {
      out.replaceChildren(msg('err', 'Lettura del disco non riuscita: ' + errText(e)));
      reg.error('Lettura del disco', e);
    }
  };

  view.append(panel(
    h('h2', null, 'Scegli il disco grande della spada'),
    h('p.lead', null, 'Premi il pulsante qui sotto: si apre la finestra di Chrome per scegliere una cartella.'),
    h('div.guide', null,
      artFrame('picker', 'sd'),
      h('div.text', null,
        h('ol.instr', null,
          h('li', null, 'A sinistra clicca il ', h('b', null, 'disco grande'), ' della spada, quello con la cartella ', h('code', null, 'sounds'), ' e il file ', h('code', null, 'config.txt'), '.'),
          h('li', null, 'Premi ', h('b', null, 'Seleziona cartella'), '.'),
          h('li', null, 'Chrome chiede il permesso di modificare i file: conferma con il ', h('b', null, 'pulsante blu'), '.')),
        S.firmwareWanted ? h('div.tip', null, icon('info'), h('span', null, 'Il disco piccolo del firmware lo sceglierai dopo, quando i file saranno installati.')) : null)),
    h('div.row', { style: 'margin-top:18px' },
      h('button.big', { onclick: choose }, icon('disk'), 'Scegli il disco…'),
      isDev() ? h('button.secondary', { onclick: async () => { await devSeed(); alert('Disco finto ricreato.'); } }, 'Ricrea disco finto') : null),
    out,
    nav(back('usb'), next)));
}

// La build sulla spada e' esattamente questa? (fw_hash di eva01_info.json,
// scritto dalla spada entrando in modalita' USB, contro l'impronta del .bin)
function sameFirmware(fw) {
  const info = S.sdState && S.sdState.info;
  return !!(fw && fw.fwHash && info && info.fw_hash && info.fw_hash === fw.fwHash);
}

async function hasDir(dir, name) {
  try { await dir.getDirectoryHandle(name); return true; } catch { return false; }
}

// --------------------------------------------------------------------------
// 5. Opzioni
// --------------------------------------------------------------------------
const MODES = {
  folder: [['skip', 'Non toccare'], ['update', 'Aggiorna'], ['replace', 'Sostituisci tutto']],
  config: [['skip', 'Non toccare'], ['merge', 'Unisci'], ['replace', 'Sostituisci']],
  file:   [['skip', 'Non toccare'], ['replace', 'Sostituisci']],
  other:  [['skip', 'Non toccare'], ['update', 'Aggiorna']],
};
// Spiegazione breve della modalita' scelta
const MODE_HINT = {
  update: 'Aggiunge i file nuovi e sostituisce quelli cambiati, senza cancellare nulla.',
  replace_folder: 'Rende la cartella identica a quella del preset: i file in più vengono cancellati.',
  merge: 'Prende la configurazione del preset ma tiene le impostazioni proprie di questa spada.',
  replace_config: 'Usa la configurazione del preset così com\'è.',
};

async function stepOptions() {
  const status = h('p.muted', null, 'Lettura del preset…');
  view.append(panel(h('h2', null, 'Cosa aggiornare'), status));
  try {
    if (!S.manifest || S.manifest.id !== S.choice.preset.id || S.manifest.version !== S.choice.preset.version) {
      S.manifest = await getPreset(S.choice.preset.id, S.choice.preset.version);
      if (S.manifest.format > MANIFEST_FORMAT) throw new Error('preset creato con una versione più nuova del loader: ricarica la pagina');
      reg.info(`Manifest del preset "${S.manifest.name}" v${S.manifest.version}: ${S.manifest.files.length} file (percorso, byte, impronta)`, fileLines(S.manifest.files));
      const notUsed = S.manifest.files.filter(f => !classifyPath(f.path));
      if (notUsed.length) reg.warn(`Nel preset ci sono ${notUsed.length} file che la pagina non installa (nomi di sistema o riservati): il preset andrebbe rifatto dall'admin`, notUsed.map(f => f.path));
    }
    status.textContent = 'Analisi della scheda della spada…';
    // File del preset che Chrome non lascia scrivere su questo disco: restano
    // fuori dal piano e vengono elencati
    const base = p => p.slice(p.lastIndexOf('/') + 1).toLowerCase();
    const blocked = await probeBlockedNames(S.sd, [...S.manifest.files.map(f => base(f.path)), 'config.txt', 'calib.txt', LEGACY_CALIB]);
    S.blockedFiles = S.manifest.files.filter(f => blocked.has(base(f.path))).map(f => f.path);
    reg[blocked.size ? 'warn' : 'ok'](blocked.size ? `Chrome rifiuta ${blocked.size} nomi su questo disco` : 'Chrome accetta tutti i nomi del preset su questo disco', [...blocked]);
    const groups = groupFiles(S.manifest.files.filter(f => !blocked.has(base(f.path))));
    const skippedOnSd = [];
    const scan = await scanTree(S.sd, '', n => { status.textContent = `Analisi della scheda della spada… ${n} file`; },
      (path, why) => skippedOnSd.push(`${path}  (${why})`));
    reg.info(`Scheda analizzata: ${scan.size} file (percorso, byte)`, [...scan.values()].map(f => `${f.path}  ${f.size}`));
    if (skippedOnSd.length) reg.info(`Sulla scheda ${skippedOnSd.length} voci non considerate`, skippedOnSd);
    const cfgFile = blocked.has('config.txt') ? null : await readFile(S.sd, 'config.txt');
    // calib.txt dal firmware 1.0.12; prima calib.cfg (il nuovo firmware lo rinomina al boot)
    let calibName = 'calib.txt';
    let calibFile = blocked.has(calibName) ? null : await readFile(S.sd, calibName);
    if (!calibFile && !blocked.has(LEGACY_CALIB)) {
      calibFile = await readFile(S.sd, LEGACY_CALIB);
      if (calibFile) calibName = LEGACY_CALIB;
    }
    S.sdState.scan = scan;
    S.sdState.blocked = blocked;
    S.sdState.configText = cfgFile ? await cfgFile.text() : null;
    S.sdState.calibSha = calibFile ? await sha256Hex(calibFile) : null;
    S.sdState.configSha = cfgFile ? await sha256Hex(cfgFile) : null;
    reg.info(`Sulla scheda: config.txt ${cfgFile ? cfgFile.size + ' B' : blocked.has('config.txt') ? 'non leggibile (nome rifiutato da Chrome)' : 'assente'}, ` +
      `${calibName} ${calibFile ? calibFile.size + ' B' : blocked.has(calibName) ? 'non leggibile (nome rifiutato da Chrome)' : 'assente'}`);
    const presetCfg = groups.config[0];
    S.presetConfigText = presetCfg ? new TextDecoder().decode(await downloadBlob(presetCfg.sha256, presetCfg.size)) : null;

    if (!S.options || S.options.presetId !== `${S.manifest.id}@${S.manifest.version}`) {
      S.options = {
        presetId: `${S.manifest.id}@${S.manifest.version}`,
        sounds: 'update', html: 'update', root: 'update',
        config: S.sdState.configText ? 'merge' : 'replace',
        calib: 'skip',
        backup: true,
      };
      for (const c of COMPONENTS) if (!groups[c.id].length) S.options[c.id] = 'skip';
      // La scelta del passo "preset" resta; se l'utente non l'ha toccata la
      // si corregge con quello che dice la spada (gia' aggiornata / piu' vecchia)
      const fw = S.manifest.firmwareInfo || S.latestFirmware;
      const devFw = S.sdState.info && S.sdState.info.fw_version;
      if (!S.fwUserSet && fw) {
        if (sameFirmware(fw)) S.firmwareWanted = false;
        else if (devFw && cmpVersion(devFw, fw.version) < 0) S.firmwareWanted = true;
      }
      S.firmwareVersion = fw ? fw.version : null;
    }
    renderSteps();
    renderOptions(groups);
  } catch (e) {
    reg.error('Preparazione del piano', e);
    status.replaceWith(msg('err', 'Preparazione non riuscita: ' + errText(e)), nav(back('sd'), h('button', { onclick: () => go('options') }, 'Riprova')));
  }
}

function renderOptions(groups) {
  const o = S.options;
  const man = S.manifest;
  const summaryBox = h('div');
  const rows = [];

  const stat = (value, label) => h('div.stat', null, h('b', null, value), h('span', null, label));
  const update = () => {
    S.plan = computePlan(man, groups, o);
    for (const r of rows) r.refresh();
    const p = S.plan;
    const speed = Number(localStorage.getItem(SPEED_KEY)) || DEFAULT_SPEED;
    const seconds = p.totals.writeBytes / speed + p.totals.checkBytes / (speed * 4) + p.totals.del * 0.3;
    summaryBox.replaceChildren(
      p.totals.write + p.totals.check + p.totals.del === 0
        ? msg('ok', icon('check'), 'La scheda è già aggiornata per le parti scelte: non c\'è niente da scrivere.')
        : h('div', null,
          h('div.summary', null,
            stat(`${p.totals.write}`, `file da scrivere · ${fmtBytes(p.totals.writeBytes)}`),
            p.totals.check ? stat(`${p.totals.check}`, 'file da controllare') : null,
            p.totals.del ? stat(`${p.totals.del}`, 'file da cancellare') : null,
            stat(`≈ ${fmtDuration(seconds)}`, 'tempo stimato')),
          h('p.small.muted', null, 'La scrittura sulla spada è lenta: lasciala collegata fino alla fine.')));
  };

  for (const c of COMPONENTS) {
    const files = groups[c.id];
    const seg = h('div.seg');
    const detail = h('div.detail');
    const row = h('div.comp', null,
      icon(c.id),
      h('div', null, h('span.what', null, c.label), ' ', h('span.small.muted', null, c.detail)),
      seg, detail);
    const drawSeg = () => seg.replaceChildren(...MODES[c.kind].map(([v, label]) => h('button', {
      type: 'button', disabled: !files.length,
      class: (o[c.id] === v ? 'on' : '') + (o[c.id] === v && v === 'replace' && (c.kind === 'folder' || c.id === 'calib') ? ' danger' : ''),
      onclick: () => { o[c.id] = v; update(); },
    }, label)));
    row.refresh = () => {
      drawSeg();
      row.classList.toggle('off', !files.length);
      row.classList.toggle('active', !!files.length && o[c.id] !== 'skip');
      if (!files.length) { detail.textContent = 'Non incluso in questo preset.'; return; }
      const s = S.plan.perComp[c.id];
      const parts = [];
      const mode = o[c.id];
      if (mode === 'skip') parts.push('Resta com\'è sulla spada.');
      else {
        const hint = MODE_HINT[mode] || MODE_HINT[`${mode}_${c.kind}`];
        if (hint) parts.push(hint);
        const n = [];
        if (s.write) n.push(`${s.write} da scrivere (${fmtBytes(s.writeBytes)})`);
        if (s.check) n.push(`${s.check} da controllare`);
        if (s.same) n.push(`${s.same} già uguali`);
        if (s.del) n.push(`${s.del} da cancellare`);
        parts.push(n.length ? n.join(', ') + '.' : 'Già aggiornato.');
      }
      if (c.id === 'config' && mode === 'merge') {
        parts.push(S.plan.configKept.length
          ? `Dalla spada si tengono: ${S.plan.configKept.map(k => k.replace(/=.*$/, '')).slice(0, 8).join(', ')}${S.plan.configKept.length > 8 ? '…' : ''}.`
          : 'Nessuna impostazione della spada diversa da quelle del preset.');
      }
      if (c.id === 'calib' && mode === 'replace') parts.push('Attenzione: la calibrazione è propria di ogni spada; sostituiscila solo se sai che serve.');
      if (c.kind === 'folder' && mode === 'replace' && s.del) parts.push(`Esempio di file cancellato: ${s.delExample}`);
      detail.textContent = parts.join(' ');
    };
    rows.push(row);
  }

  // Firmware
  const fw = man.firmwareInfo || S.latestFirmware;
  const devFw = S.sdState.info && S.sdState.info.fw_version;
  let fwBlock = null;
  if (fw) {
    const row = h('label.fwopt', { class: 'fwopt' + (S.firmwareWanted ? ' on' : '') });
    const box = h('input', { type: 'checkbox', checked: S.firmwareWanted, onchange: e => {
      S.firmwareWanted = e.target.checked; S.fwUserSet = true; row.classList.toggle('on', S.firmwareWanted); renderSteps();
    } });
    const needed = man.minFirmware && devFw && cmpVersion(devFw, man.minFirmware) < 0;
    row.append(icon('firmware', 'big'),
      h('div.txt', null, h('b', null, `Aggiorna anche il firmware alla versione ${fw.version}`),
        h('div.small.muted', null,
          sameFirmware(fw) ? 'Questa versione è già installata sulla spada.'
            : devFw ? `Ora sulla spada: ${devFw}.` : 'Non è possibile sapere che versione c\'è ora sulla spada (firmware precedente alla 1.0.8).',
          ' Si installa per ultimo, sul disco piccolo: alla fine la spada si riavvia da sola.')),
      h('span.switch', null, box, h('span')));
    fwBlock = h('div', null, row,
      needed ? msg('warn', icon('warn'), `Questo preset richiede almeno il firmware ${man.minFirmware}: aggiorna anche il firmware.`) : null);
  } else if (man.minFirmware) {
    fwBlock = h('p.small.muted', null, `Questo preset richiede almeno il firmware ${man.minFirmware}.`);
  }

  const backupRow = h('label.fwopt', { class: 'fwopt' + (o.backup ? ' on' : '') });
  const backupBox = h('input', { type: 'checkbox', checked: o.backup, onchange: e => { o.backup = e.target.checked; backupRow.classList.toggle('on', o.backup); } });
  backupRow.append(icon('shield', 'big'),
    h('div.txt', null, h('b', null, 'Copia di sicurezza'),
      h('div.small.muted', null, 'Prima di iniziare scarica sul computer config.txt e calib.txt di questa spada (consigliato).')),
    h('span.switch', null, backupBox, h('span')));

  update();
  view.replaceChildren(panel(
    h('h2', null, 'Cosa aggiornare'),
    h('p.lead', null, `Preset «${man.name}», versione ${man.version}. Per ogni parte scegli cosa fare: le modifiche si vedono subito nel riepilogo in fondo.`),
    S.blockedFiles && S.blockedFiles.length ? msg('warn', icon('warn'), h('span', null,
      h('b', null, `Chrome non permette di scrivere ${S.blockedFiles.length === 1 ? 'questo file' : `questi ${S.blockedFiles.length} file`} sulla scheda: `),
      S.blockedFiles.slice(0, 6).join(', '), S.blockedFiles.length > 6 ? '…' : '', '. ',
      'Restano come sono; se servono, copiali a mano con Esplora risorse.')) : null,
    h('div.comps', null, rows),
    fwBlock,
    backupRow,
    h('div', { style: 'margin-top:18px' }, summaryBox),
    nav(back('sd'), fwd('Avvia', () => {
      const by = a => S.plan.items.filter(i => i.action === a).map(i => `${i.path}  ${i.size}`);
      reg.info(`Avvio: ${Object.entries(o).filter(([k]) => COMPONENT[k]).map(([k, v]) => `${k}=${v}`).join(', ')}, firmware ${S.firmwareWanted ? 'sì' : 'no'}, copia di sicurezza ${o.backup ? 'sì' : 'no'}`);
      reg.info(`Piano: da scrivere ${S.plan.totals.write}`, by('write'));
      if (S.plan.totals.check) reg.info(`Piano: da controllare ${S.plan.totals.check}`, by('check'));
      if (S.plan.totals.del) reg.info(`Piano: da cancellare ${S.plan.totals.del}`, by('delete'));
      if (S.plan.totals.write + S.plan.totals.check + S.plan.totals.del === 0) go(S.firmwareWanted ? 'firmware' : 'done');
      else go('install');
    }))));
}

// Cosa fare per ogni file, date le opzioni.
//   write: scrivere; same: gia' uguale; check: stessa dimensione ma impronta
//   sconosciuta (si legge e si confronta durante l'installazione); delete.
function computePlan(man, groups, o) {
  const scan = S.sdState.scan;
  const marker = (S.sdState.marker && S.sdState.marker.files) || {};
  const items = [];
  const perComp = {};
  let configKept = [];

  for (const c of COMPONENTS) {
    const s = perComp[c.id] = { write: 0, writeBytes: 0, same: 0, check: 0, checkBytes: 0, del: 0, delExample: '' };
    const mode = o[c.id];
    const files = groups[c.id];
    if (mode === 'skip' || !files.length) continue;

    if (c.id === 'config') {
      const f = files[0];
      if (mode === 'merge' && S.sdState.configText != null) {
        const merged = mergeConfig(S.presetConfigText, S.sdState.configText, man.configKeep || DEFAULT_CONFIG_KEEP);
        configKept = merged.kept;
        if (merged.text === S.sdState.configText) { s.same++; continue; }
        const data = new TextEncoder().encode(merged.text);
        items.push({ action: 'write', comp: c.id, path: c.path, size: data.length, data });
        s.write++; s.writeBytes += data.length;
      } else {
        if (S.sdState.configSha === f.sha256) { s.same++; continue; }
        items.push({ action: 'write', comp: c.id, ...f });
        s.write++; s.writeBytes += f.size;
      }
      continue;
    }
    if (c.id === 'calib') {
      const f = files[0];
      if (S.sdState.calibSha === f.sha256) { s.same++; continue; }
      // Anche da un preset con il vecchio calib.cfg si scrive calib.txt
      items.push({ action: 'write', comp: c.id, ...f, path: c.path });
      s.write++; s.writeBytes += f.size;
      continue;
    }

    const wanted = new Set();
    for (const f of files) {
      const lc = f.path.toLowerCase();
      wanted.add(lc);
      const sd = scan.get(lc);
      const known = marker[lc];
      if (!sd || sd.size !== f.size || (known && known.size === sd.size && known.sha256 !== f.sha256)) {
        items.push({ action: 'write', comp: c.id, ...f });
        s.write++; s.writeBytes += f.size;
      } else if (known && known.sha256 === f.sha256 && known.size === sd.size) {
        s.same++;
      } else {
        items.push({ action: 'check', comp: c.id, ...f });
        s.check++; s.checkBytes += f.size;
      }
    }
    if (c.kind === 'folder' && mode === 'replace') {
      for (const [lc, sd] of scan) {
        if (lc.startsWith(c.prefix) && !wanted.has(lc)) {
          items.push({ action: 'delete', comp: c.id, path: sd.path, size: sd.size });
          s.del++;
          if (!s.delExample) s.delExample = sd.path;
        }
      }
    }
  }
  const totals = { write: 0, writeBytes: 0, check: 0, checkBytes: 0, del: 0 };
  for (const s of Object.values(perComp)) {
    totals.write += s.write; totals.writeBytes += s.writeBytes;
    totals.check += s.check; totals.checkBytes += s.checkBytes; totals.del += s.del;
  }
  return { items, perComp, totals, configKept };
}

// --------------------------------------------------------------------------
// 6. Installazione
// --------------------------------------------------------------------------
function stepInstall() {
  const title = h('h2', null, 'Installazione in corso');
  const line = h('div', null, 'Preparazione…');
  const barEl = h('div');
  const pct = h('div.bigpct', null, '0%');
  // runInstall scrive bar.style.width: la stessa percentuale va nel numero grande
  const bar = { style: { set width(v) { barEl.style.width = v; pct.textContent = v; } } };
  const art = artFrame('install', null, 'slim');
  const current = h('div.small.muted');
  const logBox = h('div.log.hidden');
  const stopBtn = h('button.secondary', { onclick: () => { stop = true; stopBtn.disabled = true; stopBtn.textContent = 'Interruzione dopo il file in corso…'; } }, 'Interrompi');
  const footer = h('div');
  let stop = false;

  const log = (text, kind) => {
    reg[kind === 'err' ? 'err' : kind === 'warn' ? 'warn' : kind === 'ok' ? 'ok' : 'info']('Installazione: ' + text);
    const d = h('div', { class: kind || '' }, text);
    logBox.append(d);
    logBox.scrollTop = logBox.scrollHeight;
  };

  const warning = msg('warn', icon('warn'), h('span', null, h('b', null, 'Non scollegare la spada e non chiudere questa pagina'), ' finché l\'installazione non è terminata.'));
  view.append(panel(
    title,
    art,
    warning,
    h('div.row.between', { style: 'align-items:flex-end' }, h('div', null, line, current), pct),
    h('div.bar', null, barEl),
    h('div.row.between', null,
      h('button.ghost', { onclick: () => logBox.classList.toggle('hidden') }, 'Dettagli'), stopBtn),
    logBox, footer));

  const beforeUnload = e => { e.preventDefault(); e.returnValue = ''; };
  window.addEventListener('beforeunload', beforeUnload);

  runInstall({ line, bar, current, log, shouldStop: () => stop })
    .then(result => {
      window.removeEventListener('beforeunload', beforeUnload);
      stopBtn.remove();
      warning.remove();
      art.classList.add('paused');
      barEl.parentElement.classList.add('still');
      if (result.stopped) {
        title.textContent = 'Installazione interrotta';
        footer.replaceChildren(msg('warn', 'Quello che è già stato scritto è salvato. Riprendendo, la pagina continua da dove si era fermata.'),
          nav(h('button.secondary', { onclick: () => go('done') }, 'Chiudi'), h('button', { onclick: () => go('options') }, 'Riprendi')));
      } else {
        title.textContent = 'Installazione completata';
        art.replaceWith(h('div.donehead', null, artFrame('done'), h('p.lead', { style: 'margin:0' }, S.firmwareWanted
          ? 'I file sono sulla spada. Manca l\'ultimo passo: il firmware.' : 'I file sono sulla spada.')));
        footer.replaceChildren(msg('ok', `Scritti ${result.written} file (${fmtBytes(result.writtenBytes)})` +
          (result.deleted ? `, cancellati ${result.deleted}` : '') + (result.verifiedSame ? `, ${result.verifiedSame} erano già uguali` : '') + '.'),
          nav(h('span'), fwd(S.firmwareWanted ? 'Avanti: firmware' : 'Avanti', () => go(S.firmwareWanted ? 'firmware' : 'done'))));
      }
    })
    .catch(e => {
      window.removeEventListener('beforeunload', beforeUnload);
      stopBtn.remove();
      warning.remove();
      art.classList.add('paused');
      barEl.parentElement.classList.add('still');
      title.textContent = 'Installazione non riuscita';
      log('ERRORE: ' + errText(e), 'err');
      logBox.classList.remove('hidden');
      footer.replaceChildren(msg('err', h('b', null, errText(e)),
        h('div', null, 'Controlla che la spada sia ancora collegata e in modalità USB. Riprovando, la pagina riparte da dove si era fermata.')),
        nav(h('button.secondary', { onclick: () => go('sd') }, 'Scegli di nuovo il disco'), h('button', { onclick: () => go('options') }, 'Riprova')));
    });
}

async function runInstall(ui) {
  const sd = S.sd;
  const man = S.manifest;
  const plan = S.plan;
  const res = { written: 0, writtenBytes: 0, deleted: 0, verifiedSame: 0, stopped: false };
  S.report = [];

  // Backup
  if (S.options.backup) {
    ui.line.textContent = 'Copia di sicurezza della configurazione…';
    const files = [];
    for (const name of ['config.txt', 'calib.txt', LEGACY_CALIB, MARKER_FILE, INFO_FILE]) {
      if (S.sdState.blocked && S.sdState.blocked.has(name)) continue;
      let f = null;
      try { f = await readFile(sd, name); } catch (e) { ui.log(`copia di sicurezza: ${errText(e)}`, 'warn'); }
      if (f) files.push({ name, data: f, date: new Date(f.lastModified) });
    }
    if (files.length) {
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
      saveBlob(await makeZipBlob(files), `eva01-backup-${stamp}.zip`);
      ui.log(`Copia di sicurezza scaricata: ${files.map(f => f.name).join(', ')}`, 'ok');
    }
  }

  // Marker: si scrive subito "in corso", poi a intervalli e alla fine
  const marker = S.sdState.marker && S.sdState.marker.format === 1 ? S.sdState.marker : { format: 1, files: {} };
  marker.preset = { id: man.id, version: man.version, name: man.name };
  marker.status = 'in-progress';
  marker.updated = new Date().toISOString();
  let lastSave = Date.now();
  const saveMarker = async (force) => {
    if (!force && Date.now() - lastSave < 10000) return;
    marker.updated = new Date().toISOString();
    await writeFile(sd, MARKER_FILE, JSON.stringify(marker, null, 1));
    lastSave = Date.now();
  };
  await saveMarker(true);
  const remember = it => { marker.files[it.path.toLowerCase()] = { size: it.size, sha256: it.sha256 }; };

  // 1. cancellazioni (prima, cosi' si libera spazio)
  const dels = plan.items.filter(i => i.action === 'delete');
  for (const [n, it] of dels.entries()) {
    if (ui.shouldStop()) { res.stopped = true; break; }
    ui.line.textContent = `Cancellazione ${n + 1} di ${dels.length}`;
    ui.current.textContent = it.path;
    ui.bar.style.width = Math.round((n / dels.length) * 100) + '%';
    await removeFile(sd, it.path);
    delete marker.files[it.path.toLowerCase()];
    res.deleted++;
    ui.log('cancellato ' + it.path);
  }
  for (const c of COMPONENTS) {
    if (c.kind === 'folder' && S.options[c.id] === 'replace') await removeEmptyDirs(sd, c.prefix.slice(0, -1));
  }
  if (res.stopped) { await saveMarker(true); return res; }

  // 2. controllo dei file con la stessa dimensione ma impronta sconosciuta
  const checks = plan.items.filter(i => i.action === 'check');
  const toWrite = plan.items.filter(i => i.action === 'write');
  for (const [n, it] of checks.entries()) {
    if (ui.shouldStop()) { res.stopped = true; break; }
    ui.line.textContent = `Controllo dei file già presenti: ${n + 1} di ${checks.length}`;
    ui.current.textContent = it.path;
    ui.bar.style.width = Math.round((n / checks.length) * 100) + '%';
    const f = await readFile(sd, it.path);
    if (f && f.size === it.size && (await sha256Hex(f)) === it.sha256) {
      remember(it);
      res.verifiedSame++;
    } else {
      toWrite.push({ ...it, action: 'write' });
    }
    await saveMarker(false);
  }
  if (res.stopped) { await saveMarker(true); return res; }

  // 3. scrittura, con i download dei file successivi gia' avviati
  const total = toWrite.reduce((s, i) => s + i.size, 0);
  const t0 = performance.now();
  let done = 0;
  const prefetch = new Map();
  const PREFETCH_COUNT = 4, PREFETCH_BYTES = 32 * 1048576;
  const startPrefetch = from => {
    let bytes = 0;
    for (const p of prefetch.keys()) bytes += toWrite[p].size;
    for (let k = from; k < toWrite.length && k < from + PREFETCH_COUNT; k++) {
      const it = toWrite[k];
      if (it.data || prefetch.has(k)) continue;
      if (bytes + it.size > PREFETCH_BYTES && prefetch.size) break;
      const p = downloadBlob(it.sha256, it.size);
      p.catch(() => {});   // l'errore si raccoglie quando serve
      prefetch.set(k, p);
      bytes += it.size;
    }
  };

  for (let k = 0; k < toWrite.length; k++) {
    if (ui.shouldStop()) { res.stopped = true; break; }
    const it = toWrite[k];
    startPrefetch(k);
    ui.current.textContent = it.path;
    const data = it.data || await prefetch.get(k);
    prefetch.delete(k);
    startPrefetch(k + 1);

    try {
      await writeFile(sd, it.path, data);
    } catch (e) {
      ui.log(`nuovo tentativo per ${it.path}: ${errText(e)}`, 'warn');
      await sleep(1500);
      await writeFile(sd, it.path, data);
    }
    if (it.sha256) remember(it);
    else delete marker.files[it.path.toLowerCase()];   // config unita: contenuto proprio della spada
    res.written++;
    res.writtenBytes += it.size;
    done += it.size;
    ui.log('scritto ' + it.path);

    const elapsed = (performance.now() - t0) / 1000;
    const speed = done / Math.max(elapsed, 0.001);
    ui.bar.style.width = (total ? Math.round((done / total) * 100) : 100) + '%';
    ui.line.textContent = `Scrittura ${k + 1} di ${toWrite.length} · ${fmtBytes(done)} di ${fmtBytes(total)}` +
      (elapsed > 5 ? ` · circa ${fmtDuration((total - done) / speed)} rimanenti` : '');
    await saveMarker(false);
  }

  // Velocita' misurata, per le stime delle prossime volte
  const elapsed = (performance.now() - t0) / 1000;
  if (done > 2 * 1048576 && elapsed > 5) localStorage.setItem(SPEED_KEY, String(Math.round(done / elapsed)));

  if (!res.stopped) marker.status = 'complete';
  await saveMarker(true);
  S.report.push(`Preset "${man.name}" v${man.version}: file scritti ${res.written}, cancellati ${res.deleted}` +
                (res.stopped ? ' (interrotto)' : '') + '.');
  return res;
}

// --------------------------------------------------------------------------
// 7. Firmware
// --------------------------------------------------------------------------
async function stepFirmware() {
  const body = h('div.stack', null, h('p.muted', null, 'Caricamento della libreria firmware…'));
  view.append(panel(h('h2', null, 'Aggiorna il firmware'),
    h('p.lead', null, S.choice.kind === 'preset' ? 'Ultimo passo: ora si usa il disco piccolo della spada.' : 'Si usa solo il disco piccolo della spada.'),
    body));

  let list;
  try { list = (await listFirmware()).firmware; } catch (e) {
    body.replaceChildren(msg('err', 'Il server non risponde: ' + errText(e)), nav(h('span'), h('button', { onclick: () => go('firmware') }, 'Riprova')));
    return;
  }
  if (!list.length) { body.replaceChildren(msg('warn', 'Nessun firmware disponibile.'), nav(h('span'), h('button', { onclick: () => go('done') }, 'Avanti'))); return; }

  const preferred = S.firmwareVersion && list.some(f => f.version === S.firmwareVersion) ? S.firmwareVersion : list[0].version;
  const select = h('select', null, list.map((f, i) => h('option', { value: f.version },
    `${f.version}${i === 0 ? ' (ultima)' : ''}${sameFirmware(f) ? ' - già sulla spada' : ''}${f.notes ? ' - ' + f.notes.slice(0, 60) : ''}`)));
  select.value = preferred;
  const out = h('div');
  let fwDir = null;
  const writeBtn = h('button.big', { disabled: true, onclick: () => flash() }, icon('firmware'), 'Installa il firmware');
  const bottomNav = nav(h('button.secondary', { onclick: () => go('done') }, 'Salta'), writeBtn);

  const choose = async () => {
    try {
      const dir = await pickDisk('eva01-fw');
      if (!(await ensurePermission(dir))) throw new Error('permesso di scrittura negato');
      const [bin, cfg] = await Promise.all([readFile(dir, 'FIRMWARE.BIN'), readFile(dir, 'config.txt')]);
      if (cfg) { out.replaceChildren(msg('err', 'Questo è il disco con i file della spada. Scegli l\'altro, quello piccolo con FIRMWARE.BIN.')); return; }
      if (!bin) { out.replaceChildren(msg('err', `Il disco "${dir.name}" non contiene FIRMWARE.BIN. Scegli il disco piccolo della spada.`)); return; }
      reg.info(`Disco del firmware: "${dir.name}", FIRMWARE.BIN ${bin.size} B`);
      fwDir = dir;
      out.replaceChildren(msg('ok', icon('check'), h('b', null, `Disco del firmware riconosciuto: ${dir.name}`)));
      writeBtn.disabled = false;
    } catch (e) {
      if (e.name !== 'AbortError') out.replaceChildren(msg('err', 'Disco non accessibile: ' + errText(e)));
    }
  };

  const flash = async () => {
    const fw = list.find(f => f.version === select.value);
    writeBtn.disabled = true;
    select.disabled = true;
    try {
      out.replaceChildren(h('p', null, `Scaricamento del firmware ${fw.version}…`));
      const bytes = await downloadBlob(fw.sha256, fw.size);
      const chk = checkFirmware(bytes);
      if (!chk.ok) throw new Error('il firmware scaricato non è valido: ' + chk.problems.join('; '));
      reg.info(`Firmware ${fw.version} scaricato: ${bytes.length} B, chip ${chk.info.chip}, versione nel file ${chk.info.version || '?'}`);
      out.replaceChildren(h('p', null, 'Scrittura sulla spada… (circa ' + fmtDuration(bytes.length / (130 * 1024)) + ')'));
      const startedAt = Date.now();
      let writeError = null;
      try { await writeFile(fwDir, 'FIRMWARE.BIN', bytes); } catch (e) { writeError = e; }

      // A scrittura finita la spada installa e si riavvia: la porta seriale
      // sparisce. Se la spada si scollega durante close() la scrittura puo'
      // dare errore anche se l'aggiornamento e' riuscito.
      out.replaceChildren(h('p', null, 'Attesa del riavvio della spada…'));
      const rebooted = await waitForReboot(startedAt, 20000);
      if (writeError) reg.warn(`Scrittura di FIRMWARE.BIN: ${errText(writeError)}${rebooted ? ' (la spada si è riavviata: normale)' : ''}`);
      if (writeError && !rebooted) throw writeError;
      reg.ok(`Firmware ${fw.version} scritto${rebooted ? ', spada riavviata' : ''}`);
      S.report.push(`Firmware ${fw.version} installato.`);
      S.fwRebooted = rebooted;
      bottomNav.remove();
      fwArt.replaceWith(h('div.donehead', null, artFrame('done'), h('p.lead', { style: 'margin:0' }, `Firmware ${fw.version} installato.`)));
      out.replaceChildren(rebooted
        ? msg('ok', h('b', null, 'Firmware installato.'), ' La spada si è riavviata con la nuova versione.')
        : msg('info', h('b', null, 'Firmware scritto.'), isDev() ? ' (modalità sviluppo: nessun riavvio da attendere)'
          : ' Se la lama ha smesso di pulsare e la spada si è riavviata, l\'aggiornamento è riuscito. Se la spada è ancora in modalità USB, scollegala, riavviala e riprova.'),
        nav(h('span'), fwd('Avanti', () => go('done'))));
    } catch (e) {
      reg.error('Aggiornamento del firmware', e);
      out.replaceChildren(msg('err', 'Aggiornamento non riuscito: ' + errText(e)),
        h('p.small.muted', null, 'Il firmware precedente resta installato: la spada continua a funzionare. Scollegala, rimettila in modalità USB e riprova.'));
      writeBtn.disabled = false;
      select.disabled = false;
    }
  };

  const fwArt = h('div.guide', null,
    artFrame('picker', 'fw'),
    h('div.text', null,
      h('ol.instr', null,
        h('li', null, 'Premi ', h('b', null, 'Scegli il disco del firmware'), '.'),
        h('li', null, 'A sinistra clicca il ', h('b', null, 'disco piccolo'), ', quello che contiene solo ', h('code', null, 'FIRMWARE.BIN'), '.'),
        h('li', null, 'Premi ', h('b', null, 'Seleziona cartella'), ' e conferma il permesso con il ', h('b', null, 'pulsante blu'), '.')),
      h('div.tip', null, icon('info'), h('span', null, 'La pagina sostituisce FIRMWARE.BIN: la spada si aggiorna e si riavvia da sola, uscendo dalla modalità USB.'))));
  body.replaceChildren(
    fwArt,
    h('label.field', null, h('span', null, 'Versione da installare'), select),
    h('div.row', null, h('button.big', { onclick: choose }, icon('disk'), 'Scegli il disco del firmware…')),
    out,
    bottomNav);
}

async function waitForReboot(since, timeout) {
  if (isDev() || !S.serial.supported) return false;
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (S.serial.lastDisconnect >= since) return true;
    await sleep(250);
  }
  return false;
}

// --------------------------------------------------------------------------
// 8. Fine
// --------------------------------------------------------------------------
function stepDone() {
  const fwDone = S.report.some(r => r.startsWith('Firmware'));
  view.append(panel(
    h('div.donehead', null, artFrame('done'), h('div', null,
      h('h2', null, S.report.length ? 'Fatto!' : 'Nessuna modifica'),
      S.report.length ? h('ul', { style: 'margin:0;padding-left:18px' }, S.report.map(r => h('li', null, r))) : h('p.muted', null, 'Nessuna modifica fatta alla spada.'))),
    h('h3', { style: 'margin-top:24px' }, 'Per finire'),
    h('ol.instr', null,
      fwDone && S.fwRebooted ? h('li', null, 'La spada si è già riavviata con il nuovo firmware: puoi scollegare il cavo.')
        : h('li', null, 'In Windows, usa ', h('b', null, 'Rimozione sicura dell\'hardware'), ' (icona della chiavetta vicino all\'orologio) ed espelli il disco della spada.'),
      fwDone && S.fwRebooted ? null : h('li', null, fwDone
        ? 'Scollega il cavo. Se la spada non si è riavviata da sola, spegnila e riaccendila.'
        : 'Scollega il cavo e riavvia la spada: si esce dalla modalità USB solo riavviando.')),
    nav(h('span'), h('button.secondary', { onclick: () => { S.choice = null; S.manifest = null; S.options = null; S.sd = null; S.report = []; S.fwRebooted = false; S.firmwareWanted = false; S.fwUserSet = false; S.usbSub = 0; go('preset'); } }, 'Ricomincia'))));
}

go('browser');

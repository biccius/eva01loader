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
import { COMPONENTS, COMPONENT, classifyPath, groupFiles, mergeConfig, DEFAULT_CONFIG_KEEP, MARKER_FILE, INFO_FILE, MANIFEST_FORMAT } from './lib/model.js';
import { listPresets, getPreset, listFirmware, downloadBlob } from './lib/api.js';
import { pickDisk, ensurePermission, readFile, readJson, writeFile, removeFile, scanTree, removeEmptyDirs } from './lib/fsx.js';
import { makeZipBlob } from './lib/zip.js';
import { checkFirmware } from './lib/esp.js';
import { isDev, devSeed } from './lib/dev.js';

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
    h('li', { class: i < cur ? 'done' : i === cur ? 'current' : '' }, s.label)));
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
const back = to => h('button.secondary', { onclick: () => go(to) }, 'Indietro');

// --------------------------------------------------------------------------
// Porta seriale: conferma che la spada e' collegata in modalita' USB
// --------------------------------------------------------------------------
function setSerial(connected) {
  S.serial.connected = connected;
  const badge = $('#serialBadge');
  badge.classList.remove('hidden');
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
}

// --------------------------------------------------------------------------
// 2. Preset
// --------------------------------------------------------------------------
async function stepPreset() {
  const list = h('div.cards', null, h('p.muted', null, 'Caricamento dei preset…'));
  const fwChoice = h('div');
  const next = h('button.big', { disabled: !S.choice, onclick: () => go('usb') }, 'Avanti');
  view.append(panel(
    h('h2', null, 'Cosa vuoi installare?'),
    h('p.muted', null, 'Scegli un preset: più avanti potrai decidere quali parti installare (suoni, pagine web, configurazione, calibrazione).'),
    list,
    fwChoice,
    h('div.row.end', null, next)));

  // Con un preset scelto: firmware si' o no (si installa dopo i file)
  const renderFwChoice = () => {
    const fw = S.choice && S.choice.kind === 'preset' ? presetFirmware(S.choice.preset) : null;
    if (!fw) { fwChoice.replaceChildren(); return; }
    const box = h('input', { type: 'checkbox', checked: S.firmwareWanted, onchange: e => { S.firmwareWanted = e.target.checked; S.fwUserSet = true; renderSteps(); } });
    fwChoice.replaceChildren(h('div.panel.sub', null, h('label.check', null, box, h('span', null,
      h('b', null, `Installa anche il firmware ${fw.version}`),
      h('div.small.muted', null, 'Prima si installano i file del preset sul disco grande, poi il firmware sul disco piccolo: ',
        'la pagina ti chiederà di scegliere un disco alla volta. Alla fine la spada si riavvia da sola.')))));
  };

  try {
    if (!S.presets) {
      const r = await listPresets();
      S.presets = r.presets;
      S.latestFirmware = r.latestFirmware;
    }
  } catch (e) {
    list.replaceChildren(msg('err', 'Il server non risponde: ' + errText(e) + '. Controlla la connessione e ricarica la pagina.'));
    return;
  }

  const select = (choice, card) => {
    const changed = !S.choice || S.choice.kind !== choice.kind || (choice.preset && S.choice.preset.id !== choice.preset.id);
    S.choice = choice;
    S.manifest = null;
    if (changed) {
      const fw = choice.kind === 'preset' ? presetFirmware(choice.preset) : null;
      S.firmwareWanted = choice.kind === 'firmware' || !!(choice.preset && choice.preset.firmware);
      S.firmwareVersion = fw ? fw.version : null;
      S.fwUserSet = false;
    }
    for (const c of list.children) c.classList.toggle('selected', c === card);
    next.disabled = false;
    renderFwChoice();
    renderSteps();
  };
  const cards = S.presets.map(p => {
    const sizes = COMPONENTS.filter(c => p.summary[c.id] && p.summary[c.id].count).map(c => c.label.toLowerCase()).join(', ');
    const total = Object.values(p.summary).reduce((s, x) => s + x.size, 0);
    const card = h('button.card', { onclick: () => select({ kind: 'preset', preset: p }, card) },
      h('h3', null, p.name),
      p.description ? h('p.small', null, p.description) : null,
      h('p.small.muted', null, `${fmtBytes(total)} · ${sizes}`),
      p.firmware ? h('p.small.muted', null, `Firmware ${p.firmware.version}`) : null,
      h('p.small.muted', null, `Versione ${p.version} del ${fmtDate(p.created)}`));
    if (S.choice && S.choice.kind === 'preset' && S.choice.preset.id === p.id) card.classList.add('selected');
    return card;
  });
  if (S.latestFirmware) {
    const card = h('button.card', { onclick: () => select({ kind: 'firmware' }, card) },
      h('h3', null, 'Solo firmware'),
      h('p.small', null, 'Aggiorna il programma della spada senza toccare suoni e impostazioni.'),
      h('p.small.muted', null, `Ultima versione: ${S.latestFirmware.version}`));
    if (S.choice && S.choice.kind === 'firmware') card.classList.add('selected');
    cards.push(card);
  }
  list.replaceChildren(...(cards.length ? cards : [h('p.muted', null, 'Al momento non ci sono preset disponibili.')]));
  renderFwChoice();
}

// --------------------------------------------------------------------------
// 3. Modalita' USB
// --------------------------------------------------------------------------
function stepUsb() {
  const detected = h('div');
  const refresh = () => {
    if (isDev()) {
      detected.replaceChildren(msg('info', 'Modalità sviluppo: la spada è simulata.'));
    } else if (!S.serial.supported) {
      detected.replaceChildren(msg('info', 'Questo browser non può rilevare la spada da solo: quando vedi i dischi in Esplora risorse, vai avanti.'));
    } else if (S.serial.connected) {
      detected.replaceChildren(msg('ok', h('span.status-dot.ok'), h('b', null, 'Spada rilevata in modalità USB.'), ' Puoi andare avanti.'));
    } else {
      detected.replaceChildren(msg('info', h('span.status-dot.wait'), 'In attesa della spada… ',
        h('button.secondary', { onclick: requestSerial, style: 'margin-left:8px' }, 'Rileva la spada'),
        h('div.small.muted', { style: 'margin-top:6px' }, 'Il browser chiede il permesso di vedere la spada: scegli la voce "USB JTAG/serial" o "Lightsaber" (Espressif) e premi Connetti. Serve solo la prima volta.')));
    }
  };
  const onChange = () => { if (S.step === 'usb') refresh(); };
  document.addEventListener('serialchange', onChange);
  refresh();

  view.append(panel(
    h('h2', null, 'Metti la spada in modalità USB'),
    h('ol.instr', null,
      h('li', null, h('b', null, 'Accendi la spada'), ' e lascia la lama spenta.'),
      h('li', null, h('b', null, 'Tieni premuto il pulsante'), ' finché senti il suono della modalità USB e la lama inizia a pulsare di blu.'),
      h('li', null, h('b', null, 'Collega la spada al computer'), ' con un cavo USB-C adatto ai dati (alcuni cavi servono solo per la ricarica e non funzionano).'),
      h('li', null, 'Dopo qualche secondo Windows mostra ', h('b', null, 'due nuovi dischi'),
        ': uno grande con i file della spada (sounds, config.txt) e uno piccolo con FIRMWARE.BIN. Se Windows propone di analizzarli o ripararli, rispondi di no.')),
    detected,
    nav(back('preset'), h('button.big', { onclick: () => {
      document.removeEventListener('serialchange', onChange);
      go(S.choice.kind === 'firmware' ? 'firmware' : 'sd');
    } }, 'Avanti'))));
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
  const next = h('button.big', { disabled: !S.sd, onclick: () => go('options') }, 'Avanti');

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
        show.push(msg('ok', h('b', null, 'Scheda della spada riconosciuta.')));
        next.disabled = false;
      }
      show.push(h('p.small.muted', null,
        marker && marker.preset ? `Installato con EVA01 Loader: ${marker.preset.name} v${marker.preset.version} (${fmtDate(marker.updated)})${marker.status === 'complete' ? '' : ' - installazione non terminata'}`
          : 'Nessuna installazione precedente fatta con EVA01 Loader: la prima volta può richiedere più tempo.'));
      if (info && info.fw_version) show.push(h('p.small.muted', null, `Firmware della spada: ${info.fw_version}`));
      S.sd = dir;
      S.sdState = { marker, info };
      out.replaceChildren(...show);
    } catch (e) {
      out.replaceChildren(msg('err', 'Lettura del disco non riuscita: ' + errText(e)));
    }
  };

  view.append(panel(
    h('h2', null, 'Scegli il disco della spada'),
    h('p', null, 'Premi il pulsante e, nella finestra che si apre, seleziona il disco grande della spada (quello con la cartella ', h('code', null, 'sounds'),
      ' e il file ', h('code', null, 'config.txt'), '), poi premi ', h('b', null, 'Seleziona cartella'), '. Chrome chiederà il permesso di modificare i file: rispondi ', h('b', null, 'Consenti'), '.'),
    S.firmwareWanted ? h('p.small.muted', null, 'Il disco piccolo del firmware lo sceglierai dopo, quando i file saranno installati.') : null,
    h('div.row', null,
      h('button', { onclick: choose }, 'Scegli il disco…'),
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
  folder: [['skip', 'Non toccare'], ['update', 'Aggiorna (aggiunge e sostituisce)'], ['replace', 'Sostituisci tutto (cancella i file in più)']],
  config: [['skip', 'Non toccare'], ['merge', 'Unisci (tieni le impostazioni di questa spada)'], ['replace', 'Sostituisci']],
  file:   [['skip', 'Non toccare'], ['replace', 'Sostituisci']],
  other:  [['skip', 'Non toccare'], ['update', 'Aggiorna']],
};

async function stepOptions() {
  const status = h('p.muted', null, 'Lettura del preset…');
  view.append(panel(h('h2', null, 'Cosa aggiornare'), status));
  try {
    if (!S.manifest || S.manifest.id !== S.choice.preset.id) {
      S.manifest = await getPreset(S.choice.preset.id);
      if (S.manifest.format > MANIFEST_FORMAT) throw new Error('preset creato con una versione più nuova del loader: ricarica la pagina');
    }
    const groups = groupFiles(S.manifest.files);
    status.textContent = 'Analisi della scheda della spada…';
    const scan = await scanTree(S.sd, '', n => { status.textContent = `Analisi della scheda della spada… ${n} file`; });
    const cfgFile = await readFile(S.sd, 'config.txt');
    const calibFile = await readFile(S.sd, 'calib.cfg');
    S.sdState.scan = scan;
    S.sdState.configText = cfgFile ? await cfgFile.text() : null;
    S.sdState.calibSha = calibFile ? await sha256Hex(calibFile) : null;
    S.sdState.configSha = cfgFile ? await sha256Hex(cfgFile) : null;
    const presetCfg = groups.config[0];
    S.presetConfigText = presetCfg ? new TextDecoder().decode(await downloadBlob(presetCfg.sha256, presetCfg.size)) : null;

    if (!S.options || S.options.presetId !== S.manifest.id) {
      S.options = {
        presetId: S.manifest.id,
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
    status.replaceWith(msg('err', 'Preparazione non riuscita: ' + errText(e)), nav(back('sd'), h('button', { onclick: () => go('options') }, 'Riprova')));
  }
}

function renderOptions(groups) {
  const o = S.options;
  const man = S.manifest;
  const summaryBox = h('div');
  const rows = [];

  const update = () => {
    S.plan = computePlan(man, groups, o);
    for (const r of rows) r.refresh();
    const p = S.plan;
    const speed = Number(localStorage.getItem(SPEED_KEY)) || DEFAULT_SPEED;
    const seconds = p.totals.writeBytes / speed + p.totals.checkBytes / (speed * 4) + p.totals.del * 0.3;
    summaryBox.replaceChildren(
      p.totals.write + p.totals.check + p.totals.del === 0
        ? msg('ok', 'La scheda è già aggiornata per le parti scelte: non c\'è niente da scrivere.')
        : msg('info', h('b', null, `Da scrivere: ${p.totals.write} file, ${fmtBytes(p.totals.writeBytes)}`),
          p.totals.check ? ` · da controllare: ${p.totals.check} file` : '',
          p.totals.del ? ` · da cancellare: ${p.totals.del} file` : '',
          h('div', null, `Tempo stimato: circa ${fmtDuration(seconds)}. La scrittura sulla spada è lenta: lascia la spada collegata fino alla fine.`)));
  };

  for (const c of COMPONENTS) {
    const files = groups[c.id];
    const select = h('select', { disabled: !files.length, onchange: e => { o[c.id] = e.target.value; update(); } },
      MODES[c.kind].map(([v, label]) => h('option', { value: v }, label)));
    select.value = o[c.id];
    const detail = h('div.detail');
    const row = h('div.comp', null,
      h('div', null, h('span.what', null, c.label), ' ', h('span.small.muted', null, c.detail)),
      select, detail);
    row.refresh = () => {
      if (!files.length) { detail.textContent = 'Non incluso in questo preset.'; return; }
      const s = S.plan.perComp[c.id];
      const parts = [];
      if (o[c.id] === 'skip') parts.push('Resta com\'è sulla spada.');
      else {
        if (s.write) parts.push(`${s.write} da scrivere (${fmtBytes(s.writeBytes)})`);
        if (s.check) parts.push(`${s.check} da controllare`);
        if (s.same) parts.push(`${s.same} già uguali`);
        if (s.del) parts.push(`${s.del} da cancellare`);
        if (!parts.length) parts.push('Già aggiornato.');
      }
      if (c.id === 'config' && o.config === 'merge') {
        parts.push(S.plan.configKept.length
          ? `Dalla spada si tengono: ${S.plan.configKept.map(k => k.replace(/=.*$/, '')).slice(0, 8).join(', ')}${S.plan.configKept.length > 8 ? '…' : ''}`
          : 'Nessuna impostazione della spada diversa da quelle del preset.');
      }
      if (c.id === 'calib' && o.calib === 'replace') parts.push('Attenzione: la calibrazione è propria di ogni spada; sostituiscila solo se sai che serve.');
      if (c.kind === 'folder' && o[c.id] === 'replace' && s.del) parts.push(`Esempio di file cancellato: ${s.delExample}`);
      detail.textContent = parts.join(' · ');
    };
    rows.push(row);
  }

  // Firmware
  const fw = man.firmwareInfo || S.latestFirmware;
  const devFw = S.sdState.info && S.sdState.info.fw_version;
  let fwBlock = null;
  if (fw) {
    const box = h('input', { type: 'checkbox', checked: S.firmwareWanted, onchange: e => { S.firmwareWanted = e.target.checked; S.fwUserSet = true; renderSteps(); } });
    const needed = man.minFirmware && devFw && cmpVersion(devFw, man.minFirmware) < 0;
    fwBlock = h('div.stack', null,
      h('label.check', null, box, h('span', null, h('b', null, `Aggiorna anche il firmware alla versione ${fw.version}`),
        h('div.small.muted', null,
          sameFirmware(fw) ? 'Questa versione è già installata sulla spada.'
            : devFw ? `Ora sulla spada: ${devFw}.` : 'Non è possibile sapere che versione c\'è ora sulla spada (firmware precedente alla 1.0.8).',
          ' Il firmware si installa per ultimo: alla fine la spada si riavvia da sola.'))),
      needed ? msg('warn', `Questo preset richiede almeno il firmware ${man.minFirmware}: aggiorna anche il firmware.`) : null);
  } else if (man.minFirmware) {
    fwBlock = h('p.small.muted', null, `Questo preset richiede almeno il firmware ${man.minFirmware}.`);
  }

  const backupBox = h('input', { type: 'checkbox', checked: o.backup, onchange: e => { o.backup = e.target.checked; } });

  update();
  view.replaceChildren(panel(
    h('h2', null, `Cosa aggiornare - ${man.name}`),
    h('p.muted', null, 'Per ogni parte scegli cosa fare. "Aggiorna" scrive solo i file nuovi o cambiati; "Sostituisci tutto" rende la cartella identica a quella del preset, cancellando i file in più.'),
    h('div', null, rows),
    fwBlock ? h('div.panel.sub', null, fwBlock) : null,
    h('label.check', null, backupBox, h('span', null, 'Salva sul computer una copia di config.txt e calib.cfg prima di iniziare (consigliato)')),
    summaryBox,
    nav(back('sd'), h('button.big', { onclick: () => {
      if (S.plan.totals.write + S.plan.totals.check + S.plan.totals.del === 0) go(S.firmwareWanted ? 'firmware' : 'done');
      else go('install');
    } }, 'Avvia'))));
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
      items.push({ action: 'write', comp: c.id, ...f });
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
  const bar = h('div');
  const current = h('div.small.muted');
  const logBox = h('div.log.hidden');
  const stopBtn = h('button.secondary', { onclick: () => { stop = true; stopBtn.disabled = true; stopBtn.textContent = 'Interruzione dopo il file in corso…'; } }, 'Interrompi');
  const footer = h('div');
  let stop = false;

  const log = (text, kind) => {
    const d = h('div', { class: kind || '' }, text);
    logBox.append(d);
    logBox.scrollTop = logBox.scrollHeight;
  };

  const warning = msg('warn', h('b', null, 'Non scollegare la spada e non chiudere questa pagina'), ' finché l\'installazione non è terminata.');
  view.append(panel(
    title,
    warning,
    line, h('div.bar', null, bar), current,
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
      if (result.stopped) {
        title.textContent = 'Installazione interrotta';
        footer.replaceChildren(msg('warn', 'Quello che è già stato scritto è salvato. Riprendendo, la pagina continua da dove si era fermata.'),
          nav(h('button.secondary', { onclick: () => go('done') }, 'Chiudi'), h('button', { onclick: () => go('options') }, 'Riprendi')));
      } else {
        title.textContent = 'Installazione completata';
        footer.replaceChildren(msg('ok', `Scritti ${result.written} file (${fmtBytes(result.writtenBytes)})` +
          (result.deleted ? `, cancellati ${result.deleted}` : '') + (result.verifiedSame ? `, ${result.verifiedSame} erano già uguali` : '') + '.'),
          nav(h('span'), h('button.big', { onclick: () => go(S.firmwareWanted ? 'firmware' : 'done') }, S.firmwareWanted ? 'Avanti: firmware' : 'Avanti')));
      }
    })
    .catch(e => {
      window.removeEventListener('beforeunload', beforeUnload);
      stopBtn.remove();
      warning.remove();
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
    for (const name of ['config.txt', 'calib.cfg', MARKER_FILE, INFO_FILE]) {
      const f = await readFile(sd, name);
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
  view.append(panel(h('h2', null, 'Aggiorna il firmware'), body));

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
  const writeBtn = h('button.big', { disabled: true, onclick: () => flash() }, 'Installa il firmware');
  const bottomNav = nav(h('button.secondary', { onclick: () => go('done') }, 'Salta'), writeBtn);

  const choose = async () => {
    try {
      const dir = await pickDisk('eva01-fw');
      if (!(await ensurePermission(dir))) throw new Error('permesso di scrittura negato');
      const [bin, cfg] = await Promise.all([readFile(dir, 'FIRMWARE.BIN'), readFile(dir, 'config.txt')]);
      if (cfg) { out.replaceChildren(msg('err', 'Questo è il disco con i file della spada. Scegli l\'altro, quello piccolo con FIRMWARE.BIN.')); return; }
      if (!bin) { out.replaceChildren(msg('err', `Il disco "${dir.name}" non contiene FIRMWARE.BIN. Scegli il disco piccolo della spada.`)); return; }
      fwDir = dir;
      out.replaceChildren(msg('ok', 'Disco del firmware riconosciuto.'));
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
      out.replaceChildren(h('p', null, 'Scrittura sulla spada… (circa ' + fmtDuration(bytes.length / (130 * 1024)) + ')'));
      const startedAt = Date.now();
      let writeError = null;
      try { await writeFile(fwDir, 'FIRMWARE.BIN', bytes); } catch (e) { writeError = e; }

      // A scrittura finita la spada installa e si riavvia: la porta seriale
      // sparisce. Se la spada si scollega durante close() la scrittura puo'
      // dare errore anche se l'aggiornamento e' riuscito.
      out.replaceChildren(h('p', null, 'Attesa del riavvio della spada…'));
      const rebooted = await waitForReboot(startedAt, 20000);
      if (writeError && !rebooted) throw writeError;
      S.report.push(`Firmware ${fw.version} installato.`);
      S.fwRebooted = rebooted;
      bottomNav.remove();
      out.replaceChildren(rebooted
        ? msg('ok', h('b', null, 'Firmware installato.'), ' La spada si è riavviata con la nuova versione.')
        : msg('info', h('b', null, 'Firmware scritto.'), isDev() ? ' (modalità sviluppo: nessun riavvio da attendere)'
          : ' Se la lama ha smesso di pulsare e la spada si è riavviata, l\'aggiornamento è riuscito. Se la spada è ancora in modalità USB, scollegala, riavviala e riprova.'),
        nav(h('span'), h('button.big', { onclick: () => go('done') }, 'Avanti')));
    } catch (e) {
      out.replaceChildren(msg('err', 'Aggiornamento non riuscito: ' + errText(e)),
        h('p.small.muted', null, 'Il firmware precedente resta installato: la spada continua a funzionare. Scollegala, rimettila in modalità USB e riprova.'));
      writeBtn.disabled = false;
      select.disabled = false;
    }
  };

  body.replaceChildren(
    h('label.field', null, h('span', null, 'Versione da installare'), select),
    h('p', null, 'La spada mostra anche un secondo disco, piccolo, che contiene solo ', h('code', null, 'FIRMWARE.BIN'),
      '. Sceglilo qui sotto: la pagina sostituisce quel file e la spada si aggiorna e si riavvia da sola.'),
    S.choice.kind === 'preset' ? h('p.small.muted', null, 'Dopo il riavvio la spada esce dalla modalità USB: per questo il firmware si installa per ultimo.') : null,
    h('div.row', null, h('button', { onclick: choose }, 'Scegli il disco del firmware…')),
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
    h('h2', null, 'Fatto'),
    S.report.length ? h('ul', null, S.report.map(r => h('li', null, r))) : h('p.muted', null, 'Nessuna modifica fatta alla spada.'),
    h('h3', null, 'Per finire'),
    h('ol.instr', null,
      fwDone && S.fwRebooted ? h('li', null, 'La spada si è già riavviata con il nuovo firmware: puoi scollegare il cavo.')
        : h('li', null, 'In Windows, usa ', h('b', null, 'Rimozione sicura dell\'hardware'), ' (icona della chiavetta vicino all\'orologio) ed espelli il disco della spada.'),
      fwDone && S.fwRebooted ? null : h('li', null, fwDone
        ? 'Scollega il cavo. Se la spada non si è riavviata da sola, spegnila e riaccendila.'
        : 'Scollega il cavo e riavvia la spada: si esce dalla modalità USB solo riavviando.')),
    nav(h('span'), h('button.secondary', { onclick: () => { S.choice = null; S.manifest = null; S.options = null; S.sd = null; S.report = []; S.fwRebooted = false; S.firmwareWanted = false; S.fwUserSet = false; go('preset'); } }, 'Ricomincia'))));
}

go('browser');

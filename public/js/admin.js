/* ==========================================================================
   admin.js - gestione del repository: preset, firmware, pulizia.

   Il preset in modifica e' una mappa di file (percorso -> size, sha256 e,
   per quelli nuovi, il contenuto locale). Al salvataggio si caricano solo i
   file che il server non ha ancora, poi si salva il manifest come nuova
   versione. Le versioni non si modificano mai: si pubblica quella giusta.
   ========================================================================== */

import { $, $$, h, fmtBytes, fmtDate, sha256Hex, cmpVersion, errText, saveBlob } from './lib/util.js';
import { COMPONENTS, COMPONENT, classifyPath, normPath, summarize, DEFAULT_CONFIG_KEEP } from './lib/model.js';
import { admin, adminToken, downloadBlob, ApiError } from './lib/api.js';
import { readZip, ZipWriter } from './lib/zip.js';
import { pickDisk, collectFiles } from './lib/fsx.js';
import { checkFirmware, versionFromName } from './lib/esp.js';
import { isDev, devSeed } from './lib/dev.js';
import { log as reg, fileLines, startLog } from './lib/logbox.js';

startLog('EVA01 Loader - admin');

const app = $('#app');
let index = null;
let tab = 'presets';
let editor = null;   // preset in modifica

if (isDev()) {
  $('#devBadge').classList.remove('hidden');
  $('#clientLink').href = '../?dev=1';
}

$$('#tabs button').forEach(b => b.addEventListener('click', () => {
  if (editor && editor.dirty && !confirm('Ci sono modifiche non salvate. Uscire dall\'editor?')) return;
  editor = null;
  tab = b.dataset.tab;
  $$('#tabs button').forEach(x => x.classList.toggle('active', x === b));
  render();
}));

// --------------------------------------------------------------------------
// Avvio e accesso
// --------------------------------------------------------------------------
async function boot() {
  try {
    index = await admin.index();
    render();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) renderLogin();
    else app.replaceChildren(h('div.msg.err', null, 'Server non raggiungibile: ' + errText(e)));
  }
}

function renderLogin() {
  const input = h('input', { type: 'password', placeholder: 'Token admin' });
  const go = async () => { adminToken.set(input.value.trim()); await boot(); };
  input.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
  app.replaceChildren(h('div.panel', null,
    h('h2', null, 'Accesso admin'),
    h('p.muted', null, 'Normalmente l\'accesso passa da Cloudflare Access. Se è configurato un token (ADMIN_TOKEN), inseriscilo qui: resta solo in questa scheda.'),
    adminToken.get() ? h('div.msg.err', null, 'Token non valido.') : null,
    h('div.row', null, h('div', { style: 'flex:1;max-width:360px' }, input), h('button', { onclick: go }, 'Entra'))));
}

async function refreshIndex() { index = await admin.index(); }

function render() {
  if (editor) return renderEditor();
  if (tab === 'presets') return renderList();
  if (tab === 'firmware') return renderFirmware();
  return renderMaint();
}

// Area di stato riutilizzabile: testo + barra
function progressBox() {
  const text = h('div.small.muted');
  const bar = h('div');
  const box = h('div.stack.hidden', null, text, h('div.bar', null, bar));
  return {
    el: box,
    set(msg, frac) {
      box.classList.remove('hidden');
      text.textContent = msg;
      bar.style.width = frac == null ? '0' : Math.round(frac * 100) + '%';
    },
    hide() { box.classList.add('hidden'); },
  };
}

function summaryText(s) {
  if (!s) return '-';
  return COMPONENTS.filter(c => s[c.id] && s[c.id].count)
    .map(c => `${c.label} ${c.kind === 'folder' || c.kind === 'other' ? s[c.id].count + ' file, ' : ''}${fmtBytes(s[c.id].size)}`)
    .join(' · ') || 'vuoto';
}

// --------------------------------------------------------------------------
// Elenco preset
// --------------------------------------------------------------------------
function renderList() {
  const presets = Object.values(index.presets).sort((a, b) => a.name.localeCompare(b.name, 'it'));
  const rows = presets.map(p => {
    const latest = p.versions.find(v => v.version === p.latest);
    return h('tr', null,
      h('td', null, h('b', null, p.name), h('div.small.muted', null, p.id)),
      h('td', null, 'v' + p.latest, h('div.small.muted', null, fmtDate(p.updated))),
      h('td', null, p.published == null ? h('span.tag', null, 'non pubblicato')
        : h('span.tag.ok', null, 'pubblicato v' + p.published)),
      h('td.small', null, summaryText(latest && latest.summary)),
      h('td.num', null, h('button.secondary', { onclick: () => openEditor(p.id, p.latest) }, 'Apri')));
  });
  app.replaceChildren(
    h('div.row.between', { style: 'margin-bottom:14px' },
      h('h2', null, 'Preset'),
      h('div.row', null,
        isDev() ? h('button.secondary', { onclick: async () => { await devSeed(); alert('Dischi finti ricreati (dev-sd, dev-fw in OPFS).'); } }, 'Ricrea dischi finti') : null,
        h('button', { onclick: () => openEditor(null) }, 'Nuovo preset'))),
    presets.length
      ? h('div.panel', null, h('table', null,
          h('thead', null, h('tr', null, h('th', null, 'Nome'), h('th', null, 'Ultima versione'), h('th', null, 'Stato'), h('th', null, 'Contenuto'), h('th'))),
          h('tbody', null, rows)))
      : h('div.panel', null, h('p', null, 'Nessun preset. Crea il primo con "Nuovo preset": il modo più rapido è importare tutta la SD di una spada già configurata.')));
}

// --------------------------------------------------------------------------
// Editor
// --------------------------------------------------------------------------
async function openEditor(id, version) {
  editor = {
    isNew: !id, id: id || '', baseVersion: version || null,
    name: '', description: '', minFirmware: '', firmware: '', configKeep: DEFAULT_CONFIG_KEEP.join('\n'),
    files: new Map(), dirty: false, open: new Set(),
  };
  if (id) {
    try {
      const man = await admin.manifest(id, version);
      Object.assign(editor, {
        name: man.name, description: man.description || '', minFirmware: man.minFirmware || '',
        firmware: man.firmware || '', configKeep: (man.configKeep || DEFAULT_CONFIG_KEEP).join('\n'),
      });
      for (const f of man.files) editor.files.set(f.path.toLowerCase(), { ...f, local: null });
    } catch (e) {
      alert('Versione non leggibile: ' + errText(e));
      editor = null;
      return render();
    }
  }
  render();
}

function editorFiles() { return [...editor.files.values()]; }

function renderEditor() {
  const ed = editor;
  const preset = ed.id && index.presets[ed.id];
  const touch = () => { ed.dirty = true; };
  const field = (label, input, hint) => h('label.field', null, h('span', null, label), input, hint ? h('div.small.muted', null, hint) : null);

  const idInput = h('input', { type: 'text', value: ed.id, disabled: !ed.isNew, placeholder: 'es. sith-pack',
    oninput: e => { ed.id = e.target.value.trim().toLowerCase(); touch(); } });
  const nameInput = h('input', { type: 'text', value: ed.name, oninput: e => { ed.name = e.target.value; touch(); } });
  const descInput = h('textarea', { oninput: e => { ed.description = e.target.value; touch(); } });
  descInput.value = ed.description;
  const minFwInput = h('input', { type: 'text', value: ed.minFirmware, placeholder: 'es. 1.0.8 (vuoto = nessuno)',
    oninput: e => { ed.minFirmware = e.target.value.trim(); touch(); } });
  const fwList = [...index.firmware].sort((a, b) => cmpVersion(b.version, a.version));
  const fwSelect = h('select', { onchange: e => { ed.firmware = e.target.value; touch(); } },
    h('option', { value: '' }, 'Nessun firmware'),
    h('option', { value: 'latest' }, fwList.length ? `Sempre l'ultimo (ora ${fwList[0].version})` : 'Sempre l\'ultimo (libreria vuota)'),
    fwList.map(f => h('option', { value: f.version }, f.version + (f.notes ? ' - ' + f.notes.slice(0, 40) : ''))));
  fwSelect.value = ed.firmware;
  const keepInput = h('textarea', { oninput: e => { ed.configKeep = e.target.value; touch(); } });
  keepInput.value = ed.configKeep;

  const status = progressBox();
  const publishBox = h('input', { type: 'checkbox' });

  app.replaceChildren(
    h('div.row.between', { style: 'margin-bottom:14px' },
      h('h2', null, ed.isNew ? 'Nuovo preset' : `${ed.name} - modifica (da v${ed.baseVersion})`),
      h('button.secondary', { onclick: () => { if (!ed.dirty || confirm('Abbandonare le modifiche?')) { editor = null; render(); } } }, 'Chiudi')),

    h('div.panel.stack', null,
      h('div.grid2', null,
        field('Identificativo (nell\'indirizzo, non modificabile dopo)', idInput),
        field('Nome', nameInput)),
      field('Descrizione per l\'utente', descInput),
      h('div.grid2', null,
        field('Firmware da proporre', fwSelect, 'Il client lo propone come aggiornamento facoltativo.'),
        field('Firmware minimo richiesto dal preset', minFwInput, 'Se la spada dichiara una versione più vecchia, il client avvisa.')),
      field('Unione di config.txt: chiavi da conservare dalla spada', keepInput,
        'Una per riga. "chiave" = parte globale, "sezione/chiave" = dentro una sezione, * = qualsiasi testo. Es. wifi_*, profile*/blade_color')),

    h('div.panel', null,
      h('div.row.between', null,
        h('h3', null, `Contenuto: ${ed.files.size} file, ${fmtBytes(editorFiles().reduce((s, f) => s + f.size, 0))}`),
        h('div.row', null,
          h('button.secondary', { onclick: importFolder }, isDev() ? 'Importa dal disco finto' : 'Importa da cartella o dalla spada…'),
          h('button.secondary', { onclick: importZipPrompt }, 'Importa da zip…'))),
      h('p.small.muted', null, 'Importando puoi scegliere quali componenti sostituire: gli altri restano come sono.'),
      COMPONENTS.map(componentBlock)),

    h('div.panel.stack', null,
      h('label.check', null, publishBox, h('span', null, 'Pubblica subito questa versione (gli utenti la vedranno al posto della precedente)')),
      h('div.row', null,
        h('button.big', { onclick: () => saveEditor(status, publishBox.checked) }, 'Salva come nuova versione')),
      status.el),

    preset ? versionsPanel(preset) : null);
}

function componentBlock(c) {
  const ed = editor;
  const files = editorFiles().filter(f => classifyPath(f.path) === c.id).sort((a, b) => a.path.localeCompare(b.path));
  const size = files.reduce((s, f) => s + f.size, 0);
  const isOpen = ed.open.has(c.id);
  const newCount = files.filter(f => f.local).length;

  const singleInput = c.path ? h('input', { type: 'file', class: 'hidden', onchange: async e => {
    const file = e.target.files[0];
    if (!file) return;
    const sha256 = await sha256Hex(file);
    ed.files.set(c.path, { path: c.path, size: file.size, sha256, local: file });
    ed.dirty = true;
    render();
  } }) : null;

  return h('div.comp', null,
    h('div', null,
      h('span.what', null, c.label), ' ', h('span.small.muted', null, c.detail), ' ',
      files.length ? h('span.tag.ok', null, c.path ? fmtBytes(size) : `${files.length} file · ${fmtBytes(size)}`) : h('span.tag', null, 'assente'),
      newCount ? h('span.tag.warn', { style: 'margin-left:6px' }, `${newCount} nuovi`) : null),
    h('div.row.end', null,
      singleInput,
      c.path ? h('button.ghost', { onclick: () => singleInput.click() }, files.length ? 'Sostituisci…' : 'Carica…') : null,
      files.length && !c.path ? h('button.ghost', { onclick: () => { isOpen ? ed.open.delete(c.id) : ed.open.add(c.id); render(); } }, isOpen ? 'Nascondi' : 'Elenco') : null,
      files.length ? h('button.ghost', { onclick: () => {
        if (!confirm(`Togliere ${c.label} dal preset?`)) return;
        files.forEach(f => ed.files.delete(f.path.toLowerCase()));
        ed.dirty = true;
        render();
      } }, 'Togli') : null),
    isOpen ? h('div.detail', null, h('div.log', null,
      files.slice(0, 1000).map(f => h('div', null, `${f.path}  ${fmtBytes(f.size)}${f.local ? '  (nuovo)' : ''}`)),
      files.length > 1000 ? h('div', null, `… e altri ${files.length - 1000}`) : null)) : null);
}

// --------------------------------------------------------------------------
// Importazione
// --------------------------------------------------------------------------
// Se tutto sta dentro un'unica cartella (es. zip di "SD/…") e i nomi noti
// non sono in radice, toglie quel livello.
function stripCommonRoot(items) {
  const known = p => /^(sounds|html)\//i.test(p) || /^(config\.txt|calib\.(txt|cfg))$/i.test(p);
  if (items.some(i => known(i.path))) return items;
  const first = new Set(items.map(i => i.path.split('/')[0]));
  if (first.size !== 1 || items.some(i => !i.path.includes('/'))) return items;
  const prefix = [...first][0] + '/';
  const stripped = items.map(i => ({ ...i, path: i.path.slice(prefix.length) }));
  return stripped.some(i => known(i.path)) ? stripped : items;
}

async function importFolder() {
  let dir;
  try {
    dir = await pickDisk('eva01-import', 'read');
  } catch (e) {
    if (e.name !== 'AbortError') alert('Cartella non accessibile: ' + errText(e));
    return;
  }
  const dlg = busyDialog('Lettura della cartella…');
  try {
    const found = await collectFiles(dir, n => dlg.set(`Lettura della cartella… ${n} file`));
    reg.info(`Importazione dalla cartella "${dir.name}": ${found.length} file letti (i file di sistema non vengono nemmeno letti)`, found.map(f => `${f.path}  ${f.file.size}`));
    await reviewImport(stripCommonRoot(found.map(f => ({ path: f.path, size: f.file.size, getData: async () => f.file }))), dlg);
  } catch (e) {
    dlg.close();
    reg.error('Importazione dalla cartella', e);
    alert('Importazione non riuscita: ' + errText(e));
  }
}

function importZipPrompt() {
  const input = h('input', { type: 'file', accept: '.zip,application/zip', onchange: async () => {
    const file = input.files[0];
    if (!file) return;
    const dlg = busyDialog('Lettura dello zip…');
    try {
      const entries = await readZip(file);
      reg.info(`Importazione dallo zip "${file.name}": ${entries.length} voci`, entries.map(e => `${e.name}  ${e.size}`));
      await reviewImport(stripCommonRoot(entries.map(e => ({ path: e.name, size: e.size, getData: () => e.getData() }))), dlg);
    } catch (e) {
      dlg.close();
      reg.error('Lettura dello zip', e);
      alert('Zip non leggibile: ' + errText(e));
    }
  } });
  input.click();
}

// Calcola le impronte e chiede quali componenti prendere
async function reviewImport(items, dlg) {
  const accepted = [];
  const skipped = [];
  for (const it of items) {
    const path = normPath(it.path);
    if (!path || !classifyPath(path)) { skipped.push(it.path); continue; }
    accepted.push({ ...it, path });
  }
  const total = accepted.reduce((s, i) => s + i.size, 0);
  let done = 0;
  const files = [];
  for (const it of accepted) {
    dlg.set(`Calcolo delle impronte: ${files.length + 1}/${accepted.length} - ${it.path}`, total ? done / total : 0);
    const data = await it.getData();
    files.push({ path: it.path, size: data.size, sha256: await sha256Hex(data), local: data });
    done += it.size;
  }
  dlg.close();
  reg.info(`Importazione: ${files.length} file utilizzabili (percorso, byte, impronta)`, fileLines(files));
  if (skipped.length) reg.warn(`Importazione: ${skipped.length} file scartati (nomi di sistema o riservati, non vanno sulla spada)`, skipped);
  if (!files.length) { alert('Nessun file utilizzabile trovato.'); return; }

  const byComp = Object.fromEntries(COMPONENTS.map(c => [c.id, files.filter(f => classifyPath(f.path) === c.id)]));
  const checks = {};
  const d = h('dialog', null,
    h('h3', null, 'Cosa importare'),
    h('p.small.muted', null, 'I componenti scelti sostituiscono per intero quelli del preset in modifica.'),
    COMPONENTS.filter(c => byComp[c.id].length).map(c => {
      checks[c.id] = h('input', { type: 'checkbox', checked: true });
      const sz = byComp[c.id].reduce((s, f) => s + f.size, 0);
      return h('label.check', { style: 'margin:8px 0' }, checks[c.id],
        h('span', null, h('b', null, c.label), ` - ${byComp[c.id].length} file, ${fmtBytes(sz)}`,
          c.id === 'calib' ? h('div.small.warn', null, 'La calibrazione è della singola spada: includila solo se sai che serve.') : null));
    }),
    skipped.length ? h('p.small.muted', null, `${skipped.length} file ignorati (es. ${skipped[0]})`) : null,
    h('div.row.end', { style: 'margin-top:14px' },
      h('button.secondary', { onclick: () => d.close() }, 'Annulla'),
      h('button', { onclick: () => {
        reg.info('Importazione confermata: ' + COMPONENTS.filter(c => checks[c.id]).map(c =>
          `${c.label} ${checks[c.id].checked ? `presi (${byComp[c.id].length} file)` : 'lasciati com’erano'}`).join(', '));
        for (const c of COMPONENTS) {
          if (!checks[c.id] || !checks[c.id].checked) continue;
          for (const f of editorFiles()) if (classifyPath(f.path) === c.id) editor.files.delete(f.path.toLowerCase());
          for (const f of byComp[c.id]) editor.files.set(f.path.toLowerCase(), f);
          editor.dirty = true;
        }
        d.close();
        render();
      } }, 'Importa')));
  if (byComp.calib.length) checks.calib.checked = false;
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
}

function busyDialog(msg) {
  const text = h('div', null, msg);
  const bar = h('div');
  const d = h('dialog', null, h('div.stack', null, text, h('div.bar', null, bar)));
  d.addEventListener('cancel', e => e.preventDefault());
  document.body.append(d);
  d.showModal();
  return {
    set(m, frac) { text.textContent = m; bar.style.width = frac == null ? '0' : Math.round(frac * 100) + '%'; },
    close() { d.close(); d.remove(); },
  };
}

// --------------------------------------------------------------------------
// Salvataggio
// --------------------------------------------------------------------------
async function saveEditor(status, publish) {
  const ed = editor;
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(ed.id)) return alert('Identificativo non valido: lettere minuscole, numeri, - e _ (max 40).');
  if (ed.isNew && index.presets[ed.id]) return alert('Esiste già un preset con questo identificativo.');
  if (!ed.name.trim()) return alert('Manca il nome.');
  // File che non possono stare in un preset (es. desktop.ini entrati con
  // versioni precedenti): si tolgono qui, il server li rifiuterebbe
  const dropped = editorFiles().filter(f => !classifyPath(f.path));
  if (dropped.length) {
    for (const f of dropped) editor.files.delete(f.path.toLowerCase());
    reg.warn(`Tolti dal preset ${dropped.length} file di sistema o con nomi riservati`, dropped.map(f => f.path));
  }
  const files = editorFiles();
  if (!files.length) return alert('Il preset è vuoto.');
  reg.info(`Salvataggio di "${ed.id}": ${files.length} file`, fileLines(files));

  try {
    // 1. quali file mancano sul server
    status.set('Controllo dei file già presenti sul server…', 0);
    const unique = new Map();
    for (const f of files) unique.set(f.sha256, f);
    const all = [...unique.values()];
    const missing = new Set();
    for (let i = 0; i < all.length; i += 200) {
      const r = await admin.missing(all.slice(i, i + 200).map(f => ({ sha256: f.sha256, size: f.size })));
      r.missing.forEach(s => missing.add(s));
    }
    const toUpload = all.filter(f => missing.has(f.sha256));
    reg.info(`Sul server mancano ${toUpload.length} file su ${all.length} contenuti diversi`, toUpload.map(f => `${f.path}  ${f.size}`));
    const noData = toUpload.filter(f => !f.local);
    if (noData.length) throw new Error(`il server non ha più ${noData.length} file (es. ${noData[0].path}): reimportali`);

    // 2. caricamento, tre alla volta
    const totalBytes = toUpload.reduce((s, f) => s + f.size, 0);
    let sent = 0, next = 0, count = 0;
    const worker = async () => {
      while (next < toUpload.length) {
        const f = toUpload[next++];
        await admin.putBlob(f.sha256, f.local);
        sent += f.size;
        count++;
        status.set(`Caricamento ${count}/${toUpload.length} file - ${fmtBytes(sent)} di ${fmtBytes(totalBytes)}`, totalBytes ? sent / totalBytes : 1);
      }
    };
    await Promise.all([worker(), worker(), worker()]);

    // 3. manifest
    status.set('Salvataggio della versione…', 1);
    const res = await admin.savePreset(ed.id, {
      name: ed.name, description: ed.description, minFirmware: ed.minFirmware || null,
      firmware: ed.firmware || null,
      configKeep: ed.configKeep.split('\n').map(s => s.trim()).filter(Boolean),
      files: files.map(f => ({ path: f.path, size: f.size, sha256: f.sha256 })),
      publish,
    });
    await refreshIndex();
    const msg = `Salvata la versione ${res.version}${res.published ? ' (pubblicata)' : ''}. Caricati ${toUpload.length} file nuovi, ${fmtBytes(totalBytes)}.`;
    reg.ok(msg);
    await openEditor(ed.id, res.version);
    flash(msg, 'ok');
  } catch (e) {
    reg.error('Salvataggio', e);
    status.set('Errore: ' + errText(e));
    flash('Salvataggio non riuscito: ' + errText(e), 'err');
  }
}

function flash(text, kind) {
  const m = h(`div.msg.${kind}`, null, text);
  app.prepend(m);
  setTimeout(() => m.remove(), 8000);
}

// --------------------------------------------------------------------------
// Versioni
// --------------------------------------------------------------------------
function versionsPanel(p) {
  const rows = [...p.versions].sort((a, b) => b.version - a.version).map(v => h('tr', null,
    h('td', null, 'v' + v.version, v.version === p.published ? h('span.tag.ok', { style: 'margin-left:6px' }, 'pubblicata') : null),
    h('td.small', null, fmtDate(v.created)),
    h('td.small', null, summaryText(v.summary)),
    h('td.small', null, v.firmware ? (v.firmware === 'latest' ? 'ultimo' : v.firmware) : '-'),
    h('td.num', null,
      v.version === p.published
        ? h('button.ghost', { onclick: () => setPublished(p.id, null) }, 'Ritira')
        : h('button.ghost', { onclick: () => setPublished(p.id, v.version) }, 'Pubblica'),
      h('button.ghost', { onclick: () => { if (!editor.dirty || confirm('Abbandonare le modifiche?')) openEditor(p.id, v.version); } }, 'Apri'),
      h('button.ghost', { onclick: () => exportZip(p.id, v.version) }, 'Esporta zip'))));
  return h('div.panel', null,
    h('div.row.between', null,
      h('h3', null, 'Versioni'),
      h('button.danger', { onclick: () => removePreset(p) }, 'Elimina preset')),
    h('table', null, h('thead', null, h('tr', null, h('th', null, 'Versione'), h('th', null, 'Data'), h('th', null, 'Contenuto'), h('th', null, 'Firmware'), h('th'))),
      h('tbody', null, rows)));
}

async function setPublished(id, version) {
  try {
    await admin.publish(id, version);
    await refreshIndex();
    render();
    flash(version == null ? 'Preset ritirato: gli utenti non lo vedono più.' : `Pubblicata la versione ${version}.`, 'ok');
  } catch (e) { flash('Errore: ' + errText(e), 'err'); }
}

async function removePreset(p) {
  if (!confirm(`Eliminare il preset "${p.name}" con tutte le sue ${p.versions.length} versioni?\nI file restano sul server finché non fai "Pulisci" in Manutenzione.`)) return;
  try {
    await admin.deletePreset(p.id);
    await refreshIndex();
    editor = null;
    render();
    flash(`Preset "${p.name}" eliminato.`, 'ok');
  } catch (e) { flash('Errore: ' + errText(e), 'err'); }
}

async function exportZip(id, version) {
  const name = `${id}-v${version}.zip`;
  let writable = null;
  if ('showSaveFilePicker' in window && !isDev()) {
    try {
      const fh = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'Zip', accept: { 'application/zip': ['.zip'] } }] });
      writable = await fh.createWritable();
    } catch (e) { if (e.name === 'AbortError') return; }
  }
  const dlg = busyDialog('Preparazione dello zip…');
  try {
    const man = await admin.manifest(id, version);
    const parts = [];
    const zw = new ZipWriter(writable ? c => writable.write(c) : async c => { parts.push(c); });
    const total = man.files.reduce((s, f) => s + f.size, 0);
    let done = 0;
    for (const [i, f] of man.files.entries()) {
      dlg.set(`Scaricamento ${i + 1}/${man.files.length}: ${f.path}`, total ? done / total : 0);
      await zw.add(f.path, await downloadBlob(f.sha256, f.size));
      done += f.size;
    }
    await zw.close();
    if (writable) await writable.close();
    else saveBlob(new Blob(parts, { type: 'application/zip' }), name);
    dlg.close();
  } catch (e) {
    dlg.close();
    if (writable) { try { await writable.abort(); } catch { /* */ } }
    alert('Esportazione non riuscita: ' + errText(e));
  }
}

// --------------------------------------------------------------------------
// Firmware
// --------------------------------------------------------------------------
function firmwareUsers(version) {
  return Object.values(index.presets).filter(p => p.versions.some(v =>
    (v.version === p.published || v.version === p.latest) && v.firmware === version)).map(p => p.name);
}

function renderFirmware() {
  const list = [...index.firmware].sort((a, b) => cmpVersion(b.version, a.version));
  const fileInput = h('input', { type: 'file', accept: '.bin' });
  const verInput = h('input', { type: 'text', placeholder: 'es. 1.0.9' });
  const notesInput = h('input', { type: 'text', placeholder: 'novità di questa versione (facoltativo)' });
  const info = h('div.small');
  const status = progressBox();
  let checked = null;

  fileInput.addEventListener('change', async () => {
    checked = null;
    const f = fileInput.files[0];
    if (!f) return;
    const bytes = new Uint8Array(await f.arrayBuffer());
    const r = checkFirmware(bytes);
    if (!verInput.value) verInput.value = versionFromName(f.name);
    if (r.ok) {
      checked = { file: f, bytes, info: r.info };
      info.className = 'small ok';
      info.textContent = `Firmware ESP32-S3 valido, ${fmtBytes(bytes.length)}, compilato ${r.info.buildDate}`;
    } else {
      info.className = 'small err';
      info.textContent = 'File non valido: ' + r.problems.join('; ');
    }
  });

  const upload = async () => {
    const version = verInput.value.trim();
    if (!checked) return alert('Scegli un file firmware valido.');
    if (!/^\d+\.\d+\.\d+([.+-][0-9A-Za-z.+-]{1,30})?$/.test(version)) return alert('Versione non valida (es. 1.0.9).');
    if (index.firmware.some(f => f.version === version) && !confirm(`La versione ${version} esiste già. Sostituirla?`)) return;
    try {
      status.set('Calcolo dell\'impronta…', 0);
      const sha256 = await sha256Hex(checked.bytes);
      status.set('Caricamento…', 0.3);
      await admin.putBlob(sha256, new Blob([checked.bytes]));
      await admin.putFirmware(version, { sha256, file: checked.file.name, notes: notesInput.value,
                                         buildDate: checked.info.buildDate, fwHash: checked.info.fwHash });
      await refreshIndex();
      render();
      flash(`Firmware ${version} caricato.`, 'ok');
    } catch (e) { status.set('Errore: ' + errText(e)); }
  };

  app.replaceChildren(
    h('h2', { style: 'margin-bottom:14px' }, 'Libreria firmware'),
    h('div.panel.stack', null,
      h('h3', null, 'Carica un firmware'),
      h('div.grid2', null,
        h('label.field', null, h('span', null, 'File .bin (es. Release/EVA01_CORE.bin)'), fileInput),
        h('label.field', null, h('span', null, 'Versione'), verInput)),
      h('label.field', null, h('span', null, 'Note'), notesInput),
      info,
      h('div.row', null, h('button', { onclick: upload }, 'Carica')),
      status.el),
    h('div.panel', null, list.length ? h('table', null,
      h('thead', null, h('tr', null, h('th', null, 'Versione'), h('th', null, 'File'), h('th', null, 'Compilato'), h('th', null, 'Usato da'), h('th.num', null, 'Dimensione'), h('th'))),
      h('tbody', null, list.map((f, i) => {
        const users = firmwareUsers(f.version);
        return h('tr', null,
          h('td', null, h('b', null, f.version), i === 0 ? h('span.tag.ok', { style: 'margin-left:6px' }, 'ultimo') : null,
            f.notes ? h('div.small.muted', null, f.notes) : null),
          h('td.small', null, f.file || '-', h('div.muted', null, 'caricato ' + fmtDate(f.uploaded))),
          h('td.small', null, f.buildDate || '-'),
          h('td.small', null, users.join(', ') || '-'),
          h('td.num', null, fmtBytes(f.size)),
          h('td.num', null, h('button.ghost', { disabled: users.length > 0, title: users.length ? 'In uso da un preset' : '', onclick: async () => {
            if (!confirm(`Eliminare il firmware ${f.version}?`)) return;
            try { await admin.deleteFirmware(f.version); await refreshIndex(); render(); }
            catch (e) { flash('Errore: ' + errText(e), 'err'); }
          } }, 'Elimina')));
      }))) : h('p.muted', null, 'Nessun firmware caricato.')));
}

// --------------------------------------------------------------------------
// Manutenzione
// --------------------------------------------------------------------------
function renderMaint() {
  const out = h('div.small');
  const analyze = async () => {
    out.textContent = 'Analisi…';
    try {
      const r = await admin.gc(true);
      out.replaceChildren(
        h('p', null, `Sul server: ${r.blobs} file, ${fmtBytes(r.totalSize)}.`),
        h('p', null, `Non usati da nessuna versione di nessun preset né dalla libreria firmware: ${r.unused} file, ${fmtBytes(r.unusedSize)}.`),
        r.unused ? h('button.danger', { onclick: clean }, `Elimina ${r.unused} file non usati`) : h('p.ok', null, 'Niente da pulire.'));
    } catch (e) { out.textContent = 'Errore: ' + errText(e); }
  };
  const clean = async () => {
    if (!confirm('Eliminare definitivamente i file non usati? Non si possono recuperare.')) return;
    try {
      const r = await admin.gc(false);
      out.replaceChildren(h('p.ok', null, `Eliminati ${r.deleted} file, ${fmtBytes(r.unusedSize)} liberati.`));
    } catch (e) { out.textContent = 'Errore: ' + errText(e); }
  };
  app.replaceChildren(
    h('h2', { style: 'margin-bottom:14px' }, 'Manutenzione'),
    h('div.panel.stack', null,
      h('h3', null, 'File non più usati'),
      h('p.muted', null, 'Eliminare un preset non cancella i suoi file, che possono servire ad altri preset. Qui si cancellano quelli che non servono più a nessuno.'),
      h('div.row', null, h('button.secondary', { onclick: analyze }, 'Analizza')),
      out));
}

boot();

/* ==========================================================================
   logbox.js - registro di diagnostica di client e admin.

   Un pulsante "Registro" in basso a destra apre un pannello con tutto quello
   che la pagina ha fatto: file del preset, file trovati sulla scheda, nomi
   rifiutati da Chrome, piano, scritture, errori. Serve a capire se un
   problema nasce dal preset (admin) o dalla scrittura sulla spada (client).
   Il registro si copia o si scarica come testo.
   ========================================================================== */

const entries = [];          // { t, level, text, lines? }
let box = null, list = null, badge = null, errCount = 0;
const MAX_LINES_SHOWN = 400;

const time = d => d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0');

function ensureUi() {
  if (box) return;
  badge = document.createElement('button');
  badge.className = 'logbtn';
  badge.type = 'button';
  badge.addEventListener('click', () => box.classList.toggle('open'));
  box = document.createElement('section');
  box.className = 'logbox';
  box.innerHTML = `<header><b>Registro</b><span class="spacer"></span>
    <label class="small"><input type="checkbox" data-f="errors"> solo avvisi ed errori</label>
    <button type="button" data-a="copy">Copia</button><button type="button" data-a="save">Scarica</button>
    <button type="button" data-a="clear">Svuota</button><button type="button" data-a="close" aria-label="Chiudi">✕</button></header>
    <div class="loglist"></div>`;
  list = box.querySelector('.loglist');
  box.addEventListener('click', e => {
    const a = e.target.dataset && e.target.dataset.a;
    if (a === 'close') box.classList.remove('open');
    if (a === 'copy') navigator.clipboard.writeText(asText()).then(() => flash(e.target, 'Copiato'));
    if (a === 'save') {
      const url = URL.createObjectURL(new Blob([asText()], { type: 'text/plain' }));
      const link = Object.assign(document.createElement('a'), { href: url, download: `eva01loader-registro-${Date.now()}.txt` });
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    }
    if (a === 'clear') { entries.length = 0; errCount = 0; list.replaceChildren(); updateBadge(); }
  });
  box.querySelector('[data-f]').addEventListener('change', e => box.classList.toggle('only-issues', e.target.checked));
  document.body.append(badge, box);
  updateBadge();
}

function flash(btn, text) {
  const old = btn.textContent;
  btn.textContent = text;
  setTimeout(() => { btn.textContent = old; }, 1200);
}

function updateBadge() {
  badge.textContent = '';
  badge.append('Registro', Object.assign(document.createElement('span'), { className: 'n', textContent: String(entries.length) }));
  if (errCount) badge.append(Object.assign(document.createElement('span'), { className: 'n err', textContent: `${errCount} errori` }));
}

function render(e) {
  const row = document.createElement(e.lines ? 'details' : 'div');
  row.className = 'logrow ' + e.level;
  const head = document.createElement(e.lines ? 'summary' : 'span');
  head.textContent = `${time(e.t)}  ${e.text}${e.lines ? `  (${e.lines.length})` : ''}`;
  row.append(head);
  if (e.lines) {
    const pre = document.createElement('pre');
    const shown = e.lines.slice(0, MAX_LINES_SHOWN);
    pre.textContent = shown.join('\n') + (e.lines.length > shown.length ? `\n… altre ${e.lines.length - shown.length} righe (complete in Copia/Scarica)` : '');
    row.append(pre);
  }
  const atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 30;
  list.append(row);
  if (atBottom) list.scrollTop = list.scrollHeight;
}

function add(level, text, lines) {
  ensureUi();
  const e = { t: new Date(), level, text: String(text), lines: lines && lines.length ? lines.map(String) : null };
  entries.push(e);
  if (level === 'err') { errCount++; box.classList.add('open'); }
  render(e);
  updateBadge();
  (level === 'err' ? console.error : level === 'warn' ? console.warn : console.log)('[eva01loader]', e.text, e.lines || '');
}

export function asText() {
  return entries.map(e => `${time(e.t)} ${e.level.toUpperCase().padEnd(4)} ${e.text}` +
    (e.lines ? '\n' + e.lines.map(l => '        ' + l).join('\n') : '')).join('\n') + '\n';
}

export const log = {
  info: (text, lines) => add('info', text, lines),
  ok: (text, lines) => add('ok', text, lines),
  warn: (text, lines) => add('warn', text, lines),
  err: (text, lines) => add('err', text, lines),
  // errore con nome, messaggio e prime righe dello stack
  error(where, e) {
    const stack = e && e.stack ? String(e.stack).split('\n').slice(1, 6).map(s => s.trim()) : null;
    add('err', `${where}: ${e && e.name ? e.name + ': ' : ''}${e && e.message ? e.message : e}`, stack);
  },
};

// Elenco di file in righe leggibili: "percorso  dimensione  sha256 (inizio)"
export function fileLines(files) {
  return files.map(f => `${f.path}  ${f.size ?? ''}${f.sha256 ? '  ' + f.sha256.slice(0, 12) : ''}`);
}

export function startLog(title) {
  ensureUi();
  add('info', `${title} · ${navigator.userAgent.match(/(Edg|Chrome)\/[\d.]+/)?.[0] || navigator.userAgent}`);
  window.addEventListener('error', e => log.error('Errore della pagina', e.error || e.message));
  window.addEventListener('unhandledrejection', e => log.error('Errore non gestito', e.reason));
}

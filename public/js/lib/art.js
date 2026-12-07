/* ==========================================================================
   art.js - illustrazioni SVG della procedura guidata e icone.

   Ogni illustrazione e' una stringa SVG; le animazioni (classi a-*) sono in
   css/client.css e girano in loop. Le coordinate delle animazioni CSS sono
   unita' SVG del viewBox: se si sposta un elemento qui, va aggiornato anche
   il relativo @keyframes.

   Quello che si vede segue il firmware e la spada: il pulsante e' sul fondo
   dell'impugnatura; modalita' USB = pulsante tenuto premuto 3 s (button holdDelay 3000 in EVA01_CORE.ino), suono USB, poi la
   lama pulsa piano di blu e compaiono due dischi (SD + FIRMWARE.BIN).
   ========================================================================== */

const DEFS = `<defs>
  <linearGradient id="g-metal" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#8a95a5"/><stop offset=".35" stop-color="#4a5361"/><stop offset="1" stop-color="#20252d"/>
  </linearGradient>
  <linearGradient id="g-blade" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#9fd2ff"/><stop offset=".5" stop-color="#f2f9ff"/><stop offset="1" stop-color="#9fd2ff"/>
  </linearGradient>
  <linearGradient id="g-screen" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#10213a"/><stop offset="1" stop-color="#0a121e"/>
  </linearGradient>
  <filter id="f-glow" x="-30%" y="-300%" width="160%" height="700%"><feGaussianBlur stdDeviation="7"/></filter>
  <filter id="f-soft" x="-20%" y="-20%" width="140%" height="160%"><feDropShadow dx="0" dy="8" stdDeviation="9" flood-color="#000" flood-opacity=".5"/></filter>
</defs>`;

const svg = (vb, body, label) =>
  `<svg class="art" viewBox="${vb}" role="img" aria-label="${label}" xmlns="http://www.w3.org/2000/svg">${DEFS}${body}</svg>`;

// Elsa orizzontale: pomolo in x=0, emettitore in x=212, asse in y=0,
// pulsante sul fondo dell'impugnatura, centrato in (-3,0)
function hilt() {
  let rings = '';
  for (let i = 0; i < 7; i++) rings += `<rect x="${32 + i * 13}" y="-14" width="6" height="28" rx="1" fill="#141820" opacity=".75"/>`;
  return `<g>
    <rect x="0" y="-18" width="17" height="36" rx="5" fill="url(#g-metal)"/>
    <rect x="14" y="-14" width="176" height="28" rx="6" fill="url(#g-metal)"/>
    ${rings}
    <rect x="186" y="-20" width="24" height="40" rx="4" fill="url(#g-metal)"/>
    <rect x="207" y="-12" width="6" height="24" rx="2" fill="#141820"/>
    <rect x="-7" y="-10" width="9" height="20" rx="3.5" fill="#d23b3b" stroke="#141820" stroke-width="1.5"/>
  </g>`;
}

const bladeOff = (len = 172) => `<rect x="214" y="-8" width="${len}" height="16" rx="8" fill="none" stroke="#3a4554" stroke-width="2" stroke-dasharray="6 6"/>`;
const bladeOn = (cls, len = 172) => `
  <rect class="${cls}" x="214" y="-11" width="${len}" height="22" rx="11" fill="#4da3ff" filter="url(#f-glow)"/>
  <rect class="${cls}" x="214" y="-6" width="${len}" height="12" rx="6" fill="url(#g-blade)"/>`;

const POINTER = `<path d="M0 0 L0 17 L4.6 12.6 L7.8 19.6 L10.6 18.4 L7.4 11.6 L13.6 11.6 Z" fill="#fff" stroke="#0b0e13" stroke-width="1.4" stroke-linejoin="round"/>`;
const ripple = (cls, x, y) => `<circle class="${cls}" cx="${x}" cy="${y}" r="11" fill="none" stroke="#9fd2ff" stroke-width="2.5"/>`;

const folderIc = (x, y) => `<path d="M${x} ${y + 2} a2 2 0 0 1 2 -2 h5 l2 2.5 h8 a2 2 0 0 1 2 2 v9 a2 2 0 0 1 -2 2 h-15 a2 2 0 0 1 -2 -2 z" fill="#e8b74a"/>`;
const fileIc = (x, y, c = '#9aa7b8') => `<path d="M${x + 2} ${y} h8 l5 5 v11 a1.5 1.5 0 0 1 -1.5 1.5 h-11.5 a1.5 1.5 0 0 1 -1.5 -1.5 v-14.5 a1.5 1.5 0 0 1 1.5 -1.5 z" fill="${c}"/>`;
const driveIc = (x, y, s = 1) => `<g transform="translate(${x} ${y}) scale(${s})">
  <rect x="0" y="4" width="26" height="14" rx="3" fill="#7f8a99"/><rect x="2" y="6" width="22" height="7" rx="1.5" fill="#a9b3c1"/>
  <circle cx="21" cy="15.5" r="1.3" fill="#4cd07d"/></g>`;

// --------------------------------------------------------------------------
// Passo USB 1: spada accesa, lama spenta
// --------------------------------------------------------------------------
function power() {
  return svg('0 0 420 240', `
    <g transform="translate(26 150)">
      ${bladeOff(176)}
      <text x="302" y="-22" text-anchor="middle" class="t-dim">lama spenta</text>
      ${hilt()}
    </g>
    <g transform="translate(168 70)">
      <circle class="a-pwr-glow" r="26" fill="#4cd07d" filter="url(#f-glow)"/>
      <circle class="a-pwr" r="22" fill="#141a22" stroke-width="3"/>
      <path class="a-pwr-sym" d="M0 -11 V-1 M-7.5 -7 A10 10 0 1 0 7.5 -7" fill="none" stroke-width="3" stroke-linecap="round"/>
      <text class="a-pwr-txt t-ok" x="36" y="5">accesa</text>
    </g>`, 'Spada accesa con la lama spenta');
}

// --------------------------------------------------------------------------
// Passo USB 2: pulsante tenuto 3 s, suono, lama blu che pulsa
// --------------------------------------------------------------------------
function hold() {
  return svg('0 0 420 240', `
    <g transform="translate(82 160)">
      ${bladeOff(122)}
      ${bladeOn('a-hold-blade', 122)}
      ${hilt()}
      <circle class="a-ring" cx="-3" cy="0" r="19" fill="none" stroke="#5aa9ff" stroke-width="4" stroke-linecap="round"
              pathLength="100" transform="rotate(-90 -3 0)"/>
      <g fill="none" stroke="#9fd2ff" stroke-width="3" stroke-linecap="round">
        <path class="a-wave w1" d="M60 -30 Q80 -42 100 -30"/>
        <path class="a-wave w2" d="M50 -42 Q80 -60 110 -42"/>
        <path class="a-wave w3" d="M40 -54 Q80 -78 120 -54"/>
      </g>
      <text class="a-usb-lbl t-acc" x="130" y="-58">suono USB</text>
      <text class="a-blue-lbl t-acc" x="226" y="34" text-anchor="middle">la lama pulsa piano di blu</text>
      <g class="a-finger">
        <path d="M-120 -13 H-22 Q-9 -13 -9 0 Q-9 13 -22 13 H-120 Z" fill="#e0ab86"/>
        <path d="M-38 -9.5 H-24 Q-15 0 -24 9.5 H-38 Q-42 0 -38 -9.5 Z" fill="#f4d5bf"/>
      </g>
      <text x="-3" y="34" text-anchor="middle" class="t-dim">pulsante sul fondo</text>
    </g>
    <g transform="translate(300 52)">
      <rect x="-58" y="-18" width="116" height="34" rx="17" fill="#121a26" stroke="#2c3a4f"/>
      <text x="0" y="5" text-anchor="middle" class="t-big">3 secondi</text>
    </g>`, 'Tenere premuto il pulsante per 3 secondi');
}

// --------------------------------------------------------------------------
// Passo USB 3: cavo dalla spada al computer
// --------------------------------------------------------------------------
function cable() {
  return svg('0 0 420 240', `
    <g transform="translate(40 66) scale(.8)">
      ${bladeOn('a-usb-blade')}
      ${hilt()}
    </g>
    <path d="M72 128 C72 186 108 204 160 204 L236 204" fill="none" stroke="#2b3440" stroke-width="6" stroke-linecap="round"/>
    <path class="a-flow" d="M72 128 C72 186 108 204 160 204 L236 204" fill="none" stroke="#7cc4ff" stroke-width="2.4" stroke-linecap="round"/>
    <g class="a-plug">
      <line x1="72" y1="104" x2="72" y2="132" stroke="#2b3440" stroke-width="6" stroke-linecap="round"/>
      <rect x="65" y="84" width="14" height="22" rx="3" fill="#cfd6df"/>
      <rect x="68" y="77" width="8" height="8" rx="1.5" fill="#8b95a3"/>
    </g>
    <circle class="a-spark" cx="72" cy="78" r="9" fill="#9fd2ff" filter="url(#f-glow)"/>
    <text x="86" y="120" class="t-dim">USB-C</text>
    <g>
      <rect x="246" y="92" width="160" height="104" rx="8" fill="#1a2029" stroke="#3a4554"/>
      <rect x="254" y="100" width="144" height="86" rx="3" fill="url(#g-screen)"/>
      <path d="M234 196 H414 L405 209 H243 Z" fill="#2a313b"/>
      <g class="a-drv1"><rect x="266" y="116" width="56" height="54" rx="7" fill="#16263a" stroke="#4d8fda"/>${driveIc(281, 124)}<text x="294" y="161" text-anchor="middle" class="t-sm">E:</text></g>
      <g class="a-drv2"><rect x="330" y="116" width="56" height="54" rx="7" fill="#16263a" stroke="#4d8fda"/>${driveIc(345, 124)}<text x="358" y="161" text-anchor="middle" class="t-sm">F:</text></g>
    </g>`, 'Collegare la spada al computer con il cavo USB-C');
}

// --------------------------------------------------------------------------
// Passo USB 4: compaiono i due dischi, niente "analizza e correggi"
// --------------------------------------------------------------------------
function drives() {
  return svg('0 0 420 240', `
    <rect x="12" y="10" width="396" height="220" rx="10" fill="#161b22" stroke="#2d3540"/>
    <rect x="12" y="10" width="396" height="30" rx="10" fill="#1d232c"/><rect x="12" y="30" width="396" height="10" fill="#1d232c"/>
    <text x="28" y="30" class="t-sm">Questo PC</text>
    <g fill="#5d6776"><rect x="350" y="23" width="10" height="2"/><rect x="368" y="19" width="9" height="9" fill="none" stroke="#5d6776"/><path d="M386 19 l9 9 M395 19 l-9 9" stroke="#5d6776"/></g>
    <text x="28" y="64" class="t-dim">Dispositivi e unità</text>
    <g class="a-tile1">
      <rect x="28" y="74" width="182" height="62" rx="8" fill="#1b2a3d" stroke="#4d8fda"/>
      ${driveIc(40, 84, 1.25)}
      <text x="80" y="96" class="t-sm">Disco (E:)</text>
      <rect x="80" y="104" width="116" height="6" rx="3" fill="#263243"/><rect x="80" y="104" width="44" height="6" rx="3" fill="#4da3ff"/>
      <text x="80" y="126" class="t-xs">sounds · html · config.txt</text>
    </g>
    <g class="a-tile2">
      <rect x="222" y="74" width="172" height="62" rx="8" fill="#1b2a3d" stroke="#4d8fda"/>
      ${driveIc(234, 84, 1.25)}
      <text x="274" y="96" class="t-sm">FIRMWARE (F:)</text>
      <rect x="274" y="104" width="104" height="6" rx="3" fill="#263243"/><rect x="274" y="104" width="84" height="6" rx="3" fill="#4da3ff"/>
      <text x="274" y="126" class="t-xs">FIRMWARE.BIN</text>
    </g>
    <g class="a-toast" filter="url(#f-soft)">
      <rect x="120" y="148" width="276" height="72" rx="9" fill="#242b36" stroke="#3a4554"/>
      <text x="134" y="168" class="t-sm">Analizzare e correggere Disco (E:)?</text>
      <rect x="134" y="182" width="92" height="26" rx="6" fill="#2f3845"/>
      <text x="180" y="199" text-anchor="middle" class="t-xs">Analizza e correggi</text>
      <rect class="a-pick" x="234" y="182" width="148" height="26" rx="6" fill="#3d8bfd"/>
      <text x="308" y="199" text-anchor="middle" class="t-xs t-ink">Continua senza analizzare</text>
    </g>
    ${ripple('a-rip-toast', 308, 195)}
    <g class="a-ptr-toast">${POINTER}</g>`, 'Compaiono due dischi: Disco E con i file e FIRMWARE F');
}

// --------------------------------------------------------------------------
// Scelta del disco nel selettore di Chrome (target 'sd' o 'fw')
// --------------------------------------------------------------------------
function picker(target) {
  const fw = target === 'fw';
  const rowY = fw ? 110 : 86;
  const files = fw
    ? `${fileIc(150, 62, '#7cc4ff')}<text x="172" y="75" class="t-sm">FIRMWARE.BIN</text>`
    : `${folderIc(150, 62)}<text x="174" y="75" class="t-sm">sounds</text>
       ${folderIc(150, 86)}<text x="174" y="99" class="t-sm">html</text>
       ${fileIc(152, 108)}<text x="174" y="122" class="t-sm">config.txt</text>
       ${fileIc(152, 132)}<text x="174" y="146" class="t-sm">calib.txt</text>`;
  return svg('0 0 420 240', `
    <rect x="12" y="8" width="396" height="224" rx="10" fill="#161b22" stroke="#2d3540"/>
    <text x="28" y="30" class="t-sm">Seleziona la cartella da caricare</text>
    <line x1="12" y1="42" x2="408" y2="42" stroke="#2d3540"/>
    <line x1="132" y1="42" x2="132" y2="186" stroke="#2d3540"/>
    <rect class="a-row" x="18" y="${rowY - 13}" width="108" height="22" rx="5" fill="#1f3a5c"/>
    <g>
      <text x="28" y="66" class="t-dim">Questo PC</text>
      ${driveIc(26, 76, .62)}<text x="48" y="90" class="t-sm">Disco (E:)</text>
      ${driveIc(26, 100, .62)}<text x="48" y="114" class="t-sm">FIRMWARE (F:)</text>
      <text x="28" y="140" class="t-dim">Documenti</text>
      <text x="28" y="162" class="t-dim">Download</text>
    </g>
    <g class="a-files">${files}</g>
    <line x1="12" y1="186" x2="408" y2="186" stroke="#2d3540"/>
    <rect x="226" y="196" width="66" height="24" rx="6" fill="#2f3845"/><text x="259" y="212" text-anchor="middle" class="t-xs">Annulla</text>
    <rect class="a-selbtn" x="298" y="196" width="100" height="24" rx="6" fill="#3d8bfd"/><text x="348" y="212" text-anchor="middle" class="t-xs t-ink">Seleziona cartella</text>
    <g class="a-perm" filter="url(#f-soft)">
      <rect x="96" y="70" width="236" height="96" rx="10" fill="#242b36" stroke="#3a4554"/>
      <text x="112" y="96" class="t-sm">Consentire al sito di</text>
      <text x="112" y="114" class="t-sm">modificare i file?</text>
      <rect x="182" y="132" width="64" height="24" rx="6" fill="#2f3845"/><text x="214" y="148" text-anchor="middle" class="t-xs">Annulla</text>
      <rect x="252" y="132" width="68" height="24" rx="6" fill="#3d8bfd"/><text x="286" y="148" text-anchor="middle" class="t-xs t-ink">Consenti</text>
    </g>
    <g class="a-okbadge">
      <rect x="128" y="96" width="164" height="40" rx="20" fill="#10301f" stroke="#2f8f57"/>
      <path d="M148 116 l6 6 l12 -12" fill="none" stroke="#4cd07d" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
      <text x="176" y="121" class="t-sm t-ok">disco scelto</text>
    </g>
    ${ripple('a-rip1', 70, rowY)}${ripple('a-rip2', 348, 208)}${ripple('a-rip3', 286, 144)}
    <g class="a-ptr ${fw ? 'a-ptr-fw' : 'a-ptr-sd'}">${POINTER}</g>`,
  fw ? 'Scegliere il disco FIRMWARE e premere Seleziona cartella' : 'Scegliere il disco grande e premere Seleziona cartella');
}

// --------------------------------------------------------------------------
// Installazione: file dal server alla scheda della spada
// --------------------------------------------------------------------------
function install() {
  const doc = i => `<g class="a-doc d${i}">${fileIc(-8, -9, '#cfe6ff')}</g>`;
  return svg('0 0 420 150', `
    <g transform="translate(70 70)">
      <path d="M-34 14 a18 18 0 0 1 4 -35 a24 24 0 0 1 45 -6 a17 17 0 0 1 17 41 z" fill="#1b2a3d" stroke="#4d8fda" stroke-width="2"/>
      <text x="0" y="46" text-anchor="middle" class="t-dim">server</text>
    </g>
    <line x1="116" y1="70" x2="304" y2="70" stroke="#263243" stroke-width="4" stroke-linecap="round"/>
    <line class="a-flow2" x1="116" y1="70" x2="304" y2="70" stroke="#5aa9ff" stroke-width="2" stroke-linecap="round"/>
    <g transform="translate(116 70)">${doc(1)}${doc(2)}${doc(3)}</g>
    <g transform="translate(350 70)">
      <circle r="34" fill="#4da3ff" opacity=".18" class="a-sd-glow" filter="url(#f-glow)"/>
      <path d="M-18 -26 h24 l12 12 v40 a3 3 0 0 1 -3 3 h-33 a3 3 0 0 1 -3 -3 v-49 a3 3 0 0 1 3 -3 z" fill="#1b2a3d" stroke="#4d8fda" stroke-width="2"/>
      <g fill="#e8b74a"><rect x="-12" y="-20" width="4" height="9" rx="1"/><rect x="-5" y="-20" width="4" height="9" rx="1"/><rect x="2" y="-20" width="4" height="9" rx="1"/></g>
      <text x="0" y="50" text-anchor="middle" class="t-dim">spada</text>
    </g>`, 'Trasferimento dei file sulla spada');
}

function done() {
  return svg('0 0 120 120', `
    <circle class="a-done-glow" cx="60" cy="60" r="44" fill="#4cd07d" opacity=".25" filter="url(#f-glow)"/>
    <circle class="a-done-ring" cx="60" cy="60" r="42" fill="#0f2a1b" stroke="#4cd07d" stroke-width="4" pathLength="100"/>
    <path class="a-done-check" d="M40 61 l14 14 l27 -29" fill="none" stroke="#4cd07d" stroke-width="7"
          stroke-linecap="round" stroke-linejoin="round" pathLength="100"/>`, 'Completato');
}

// Simbolo del sito: piccola spada accesa
export const LOGO = `<svg class="logo" viewBox="0 0 64 24" aria-hidden="true">
  <defs><linearGradient id="lg-b" x1="0" x2="1"><stop offset="0" stop-color="#bfe3ff"/><stop offset="1" stop-color="#4da3ff"/></linearGradient>
  <filter id="lg-g" x="-20%" y="-200%" width="140%" height="500%"><feGaussianBlur stdDeviation="2"/></filter></defs>
  <rect x="22" y="9" width="40" height="6" rx="3" fill="#4da3ff" filter="url(#lg-g)"/>
  <rect x="22" y="10" width="40" height="4" rx="2" fill="url(#lg-b)"/>
  <rect x="2" y="8" width="21" height="8" rx="2" fill="#9aa5b4"/><rect x="7" y="8" width="2" height="8" fill="#3a414c"/><rect x="11" y="8" width="2" height="8" fill="#3a414c"/>
</svg>`;

export const ART = { power, hold, cable, drives, picker, install, done };

// --------------------------------------------------------------------------
// Icone (24x24, a tratto)
// --------------------------------------------------------------------------
const ICON_PATHS = {
  sounds: '<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16.5 9a4 4 0 0 1 0 6M19 6.5a8 8 0 0 1 0 11"/>',
  html: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  config: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
  calib: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  root: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>',
  firmware: '<rect x="7" y="7" width="10" height="10" rx="1.5"/><path d="M9.5 3v4M14.5 3v4M9.5 17v4M14.5 17v4M3 9.5h4M3 14.5h4M17 9.5h4M17 14.5h4"/>',
  usb: '<path d="M12 3v14M9 6l3-3 3 3M7 11v3l5 3M17 9v4l-5 3"/><circle cx="12" cy="19" r="2"/>',
  disk: '<rect x="3" y="7" width="18" height="10" rx="2"/><path d="M7 13h4"/><circle cx="17" cy="12" r="1"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5"/><path d="M5 20h14"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  shield: '<path d="M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z"/><path d="M8.5 12l2.5 2.5 4.5-5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  back: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
  eject: '<path d="M12 5l7 8H5z"/><path d="M5 18h14"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',
  warn: '<path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18v.5"/>',
};

export function icon(name, cls = '') {
  const span = document.createElement('span');
  span.className = 'ic ' + cls;
  span.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ''}</svg>`;
  return span;
}

// Riquadro con un'illustrazione; ricrearlo fa ripartire l'animazione
export function artFrame(name, arg, cls = '') {
  const d = document.createElement('div');
  d.className = 'art-frame ' + cls;
  d.innerHTML = ART[name](arg);
  return d;
}

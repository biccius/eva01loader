/* ==========================================================================
   esp.js - controllo di un file firmware prima di scriverlo.

   Intestazione dell'immagine ESP (esp_image_header_t) e descrittore
   dell'app (esp_app_desc_t, subito dopo l'intestazione del primo segmento,
   offset 32). Posizioni verificate su EVA01_CORE-1.0.8.bin.
   ========================================================================== */

const CHIP_IDS = { 0: 'ESP32', 2: 'ESP32-S2', 5: 'ESP32-C3', 9: 'ESP32-S3', 12: 'ESP32-C2', 13: 'ESP32-C6', 16: 'ESP32-H2' };
export const ESP32S3_CHIP_ID = 9;

function cstr(bytes, off, len) {
  const s = bytes.subarray(off, off + len);
  const end = s.indexOf(0);
  return new TextDecoder().decode(end >= 0 ? s.subarray(0, end) : s);
}

// { ok, problems[], info{} }
export function checkFirmware(bytes) {
  const problems = [];
  if (bytes.length < 256) return { ok: false, problems: ['file troppo corto'], info: null };
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[0] !== 0xE9) problems.push('non è un firmware ESP32 (byte iniziale errato)');
  const chipId = dv.getUint16(12, true);
  if (chipId !== ESP32S3_CHIP_ID) problems.push(`firmware per ${CHIP_IDS[chipId] || 'chip ' + chipId}, la spada è ESP32-S3`);
  const descOk = dv.getUint32(32, true) === 0xABCD5432;
  if (!descOk) problems.push('descrittore dell\'applicazione mancante');
  const info = {
    chip: CHIP_IDS[chipId] || String(chipId),
    segments: bytes[1],
    version: descOk ? cstr(bytes, 48, 32) : '',
    project: descOk ? cstr(bytes, 80, 32) : '',
    buildDate: descOk ? `${cstr(bytes, 128, 16)} ${cstr(bytes, 112, 16)}` : '',
    idf: descOk ? cstr(bytes, 144, 32) : '',
    // SHA-256 dell'ELF (app_elf_sha256, byte 0xB0..0xCF): e' il "fwHash" che
    // la spada riporta in /api/system e in eva01_info.json (initialization.cpp)
    fwHash: descOk ? Array.from(bytes.subarray(0xB0, 0xD0), b => b.toString(16).padStart(2, '0')).join('') : '',
  };
  return { ok: problems.length === 0, problems, info };
}

// "EVA01_CORE-1.0.8.bin" -> "1.0.8"
export function versionFromName(name) {
  const m = /(\d+\.\d+\.\d+)/.exec(name || '');
  return m ? m[1] : '';
}

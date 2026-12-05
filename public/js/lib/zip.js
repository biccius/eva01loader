/* ==========================================================================
   zip.js - lettura e scrittura di archivi zip, senza librerie esterne.

   Lettura: metodi STORE e DEFLATE (con DecompressionStream del browser),
   letti a pezzi dal Blob senza caricare tutto l'archivio in memoria.
   Scrittura: solo STORE (i wav non si comprimono), con un "sink" che riceve
   i pezzi in ordine: un array di Blob o un file aperto con showSaveFilePicker.
   ZIP64 non e' supportato: archivi e file oltre 4 GB vengono rifiutati.
   ========================================================================== */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes, crc = 0) {
  crc = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  return ~crc >>> 0;
}

// --------------------------------------------------------------------------
// Lettura
// --------------------------------------------------------------------------
export async function readZip(blob) {
  const size = blob.size;
  const tailLen = Math.min(size, 65557);
  const tail = new Uint8Array(await blob.slice(size - tailLen).arrayBuffer());
  const tdv = new DataView(tail.buffer);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tdv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('non è un archivio zip');
  const count = tdv.getUint16(eocd + 10, true);
  const cdSize = tdv.getUint32(eocd + 12, true);
  const cdOffset = tdv.getUint32(eocd + 16, true);
  if (count === 0xFFFF || cdOffset === 0xFFFFFFFF) throw new Error('archivio ZIP64 (oltre 4 GB) non supportato');

  const cd = new Uint8Array(await blob.slice(cdOffset, cdOffset + cdSize).arrayBuffer());
  const dv = new DataView(cd.buffer);
  const utf8 = new TextDecoder('utf-8');
  const entries = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('indice dello zip rovinato');
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const crc = dv.getUint32(p + 16, true);
    const csize = dv.getUint32(p + 20, true);
    const usize = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOffset = dv.getUint32(p + 42, true);
    // Compress-Archive di Windows PowerShell 5 scrive i percorsi con "\"
    const name = utf8.decode(cd.subarray(p + 46, p + 46 + nameLen)).replace(/\\/g, '/');
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;   // cartella
    entries.push({
      name, size: usize, compressedSize: csize, crc, method,
      encrypted: !!(flags & 1),
      async getData() {
        if (this.encrypted) throw new Error(`${name}: file protetto da password`);
        const lh = new DataView(await blob.slice(localOffset, localOffset + 30).arrayBuffer());
        if (lh.getUint32(0, true) !== 0x04034b50) throw new Error(`${name}: intestazione rovinata`);
        const start = localOffset + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
        const raw = blob.slice(start, start + csize);
        if (method === 0) return raw;
        if (method === 8) {
          const out = await new Response(raw.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
          if (out.size !== usize) throw new Error(`${name}: dimensione dopo la decompressione errata`);
          return out;
        }
        throw new Error(`${name}: metodo di compressione ${method} non supportato`);
      },
    });
  }
  return entries;
}

// --------------------------------------------------------------------------
// Scrittura (STORE)
// --------------------------------------------------------------------------
function dosDateTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

export class ZipWriter {
  // sink(chunk): riceve Uint8Array o Blob, nell'ordine
  constructor(sink) {
    this.sink = sink;
    this.offset = 0;
    this.central = [];
    this.enc = new TextEncoder();
  }

  async _out(chunk) {
    await this.sink(chunk);
    this.offset += chunk instanceof Blob ? chunk.size : chunk.length;
  }

  async add(name, data, date = new Date()) {
    const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data;
    if (bytes.length >= 0xFFFFFFFF || this.offset >= 0xFFFFFFFF) throw new Error('archivio oltre 4 GB non supportato');
    const nameBytes = this.enc.encode(name);
    const crc = crc32(bytes);
    const { time, date: dd } = dosDateTime(date);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);
    lh.setUint16(6, 0x0800, true);          // nomi in UTF-8
    lh.setUint16(8, 0, true);               // STORE
    lh.setUint16(10, time, true);
    lh.setUint16(12, dd, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, bytes.length, true);
    lh.setUint32(22, bytes.length, true);
    lh.setUint16(26, nameBytes.length, true);
    const localOffset = this.offset;
    await this._out(new Uint8Array(lh.buffer));
    await this._out(nameBytes);
    await this._out(bytes);
    this.central.push({ nameBytes, crc, size: bytes.length, time, date: dd, localOffset });
  }

  async close() {
    const cdStart = this.offset;
    for (const e of this.central) {
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true);
      c.setUint16(4, 20, true);
      c.setUint16(6, 20, true);
      c.setUint16(8, 0x0800, true);
      c.setUint16(10, 0, true);
      c.setUint16(12, e.time, true);
      c.setUint16(14, e.date, true);
      c.setUint32(16, e.crc, true);
      c.setUint32(20, e.size, true);
      c.setUint32(24, e.size, true);
      c.setUint16(28, e.nameBytes.length, true);
      c.setUint32(42, e.localOffset, true);
      await this._out(new Uint8Array(c.buffer));
      await this._out(e.nameBytes);
    }
    if (this.central.length > 0xFFFE || this.offset >= 0xFFFFFFFF) throw new Error('troppi file per uno zip senza ZIP64');
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, this.central.length, true);
    end.setUint16(10, this.central.length, true);
    end.setUint32(12, this.offset - cdStart, true);
    end.setUint32(16, cdStart, true);
    await this._out(new Uint8Array(end.buffer));
  }
}

// Zip piccolo tutto in memoria: [{ name, data }] -> Blob
export async function makeZipBlob(files) {
  const parts = [];
  const zw = new ZipWriter(async c => { parts.push(c); });
  for (const f of files) await zw.add(f.name, f.data, f.date);
  await zw.close();
  return new Blob(parts, { type: 'application/zip' });
}

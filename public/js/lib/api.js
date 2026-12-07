/* ==========================================================================
   api.js - chiamate al Worker (o al Worker nel browser in modalita' dev).
   ========================================================================== */

import { isDev, devFetch, DEV_TOKEN } from './dev.js';
import { sha256Hex } from './util.js';

const TOKEN_KEY = 'eva01loader.adminToken';

export const adminToken = {
  get: () => (isDev() ? DEV_TOKEN : sessionStorage.getItem(TOKEN_KEY)),
  set: t => (t ? sessionStorage.setItem(TOKEN_KEY, t) : sessionStorage.removeItem(TOKEN_KEY)),
};

export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export async function rawFetch(path, init = {}) {
  return isDev() ? devFetch(path, init) : fetch(path, init);
}

async function call(path, { method = 'GET', body, admin = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (admin && adminToken.get()) headers.authorization = 'Bearer ' + adminToken.get();
  const r = await rawFetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' });
  let data = null;
  try { data = await r.json(); } catch { /* risposta non JSON */ }
  if (!r.ok) throw new ApiError(r.status, (data && data.error) || `errore ${r.status}`);
  return data;
}

// --- pubblica -------------------------------------------------------------
export const listPresets = () => call('/api/presets');
export const getPreset = (id, version) => call('/api/presets/' + encodeURIComponent(id) + (version != null ? '/' + version : ''));
export const listFirmware = () => call('/api/firmware');

// Scarica un file del repository e ne verifica l'impronta
export async function downloadBlob(sha256, expectedSize, signal) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await rawFetch('/api/blob/' + sha256, { signal });
      if (!r.ok) throw new ApiError(r.status, `download non riuscito (${r.status})`);
      const buf = await r.arrayBuffer();
      if (expectedSize != null && buf.byteLength !== expectedSize) throw new Error('download incompleto');
      if ((await sha256Hex(buf)) !== sha256) throw new Error('file arrivato rovinato');
      return new Uint8Array(buf);
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      lastErr = e;
    }
  }
  throw lastErr;
}

// --- admin ----------------------------------------------------------------
export const admin = {
  index: () => call('/api/admin/index', { admin: true }),
  manifest: (id, v) => call(`/api/admin/presets/${id}/${v}`, { admin: true }),
  savePreset: (id, data) => call(`/api/admin/presets/${id}`, { method: 'PUT', body: data, admin: true }),
  publish: (id, version) => call(`/api/admin/presets/${id}/publish`, { method: 'POST', body: { version }, admin: true }),
  deletePreset: id => call(`/api/admin/presets/${id}`, { method: 'DELETE', admin: true }),
  missing: blobs => call('/api/admin/blobs/missing', { method: 'POST', body: { blobs }, admin: true }),
  putFirmware: (version, data) => call(`/api/admin/firmware/${encodeURIComponent(version)}`, { method: 'PUT', body: data, admin: true }),
  deleteFirmware: version => call(`/api/admin/firmware/${encodeURIComponent(version)}`, { method: 'DELETE', admin: true }),
  gc: dryRun => call('/api/admin/gc', { method: 'POST', body: { dryRun }, admin: true }),

  async putBlob(sha256, blob) {
    const headers = { 'content-type': 'application/octet-stream' };
    if (adminToken.get()) headers.authorization = 'Bearer ' + adminToken.get();
    const r = await rawFetch('/api/admin/blobs/' + sha256, { method: 'PUT', headers, body: blob, credentials: 'same-origin' });
    let data = null;
    try { data = await r.json(); } catch { /* */ }
    if (!r.ok) throw new ApiError(r.status, (data && data.error) || `caricamento non riuscito (${r.status})`);
    return data;
  },
};

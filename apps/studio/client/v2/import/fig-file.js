// client/v2/import/fig-file.js — a Figma file (or a Figma ⌘C) to the studio: its bytes, to `POST /_api/figma/import-file`.
// The answer is counts and codes; the words are figma-model.js's.

/**
 * @param {Blob | Uint8Array} bytes
 * @param {{ name?: string | null, folder?: string }} opts
 * @returns {Promise<{ ok: boolean, json: any }>}
 */
export async function sendFigFile(bytes, { name = null, folder = '' } = {}) {
  const q = new URLSearchParams();
  if (name) q.set('name', String(name).slice(0, 200));
  if (folder) q.set('folder', folder);
  try {
    const res = await fetch(`/_api/figma/import-file?${q}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bytes,
    });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok && json?.ok !== false, json };
  } catch {
    return { ok: false, json: { reason: 'network' } };
  }
}

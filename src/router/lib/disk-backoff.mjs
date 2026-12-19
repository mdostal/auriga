// PANT-1235: core-api GET /api/disk. 503 with disk.backoff means the Docker VM
// is at or above 85% and a new dispatch would add another multi-GB work dir.
// 200, 502, and any unreadable answer are not a back-off: core-api already
// treats an unreadable disk the same way (fail open).

export async function readDiskBackoff({
  baseUrl = process.env.PANTHEON_API_URL || 'http://core-api:3012',
  fetchImpl = fetch,
} = {}) {
  const url = `${String(baseUrl).replace(/\/+$/, '')}/api/disk`;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(3000) });
    const status = res.status;
    if (status === 200 || status === 502) return { backoff: false, status };
    if (status !== 503) return { backoff: false, status };
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    const flagged = body?.backoff === true || body?.disk?.backoff === true;
    return { backoff: flagged, status };
  } catch {
    return { backoff: false, status: null };
  }
}

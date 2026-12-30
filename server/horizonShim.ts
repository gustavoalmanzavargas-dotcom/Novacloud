// Transitional shim: Nova Horizon is its own repo/instance
// (Ceyeberkepp/novahorizon) running on NovaCloud infrastructure, not a
// page in this console. When the operator sets NOVAHORIZON_URL to that
// instance, /horizon here redirects to it. When unset, requests fall
// through to the existing embedded surface so nothing breaks before the
// own instance is deployed and verified. No fake destination is invented.

export function horizonRedirectTarget(
  configured: string | undefined,
  requestPath: string,
  queryString = '',
): string | null {
  const raw = String(configured || '').trim();
  if (!raw) return null;
  let base: URL;
  try { base = new URL(raw); } catch { return null; }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') return null;
  if (base.username || base.password) return null;
  if (requestPath !== '/horizon' && !requestPath.startsWith('/horizon/')) return null;
  const sub = requestPath.slice('/horizon'.length) || '/';
  // Reject traversal / smuggled separators in the carried subpath.
  let decoded: string;
  try { decoded = decodeURIComponent(sub); } catch { return null; }
  if (decoded.includes('\\') || decoded.split('/').includes('..')
      || /[\u0000-\u001f\u007f]/.test(decoded)) return null;
  const basePath = base.pathname.replace(/\/+$/, '');
  const target = new URL(base.origin + basePath + sub);
  if (queryString) target.search = queryString.startsWith('?') ? queryString : `?${queryString}`;
  return target.toString();
}

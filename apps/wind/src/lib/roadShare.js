/**
 * A roads link names one camera, one wind meter, or one road segment.
 * The id stays in the hash so a refresh opens that same place.
 */

const KINDS = ['camera', 'meter', 'road'];

export function roadShareTarget(hash) {
  const text = String(hash || '');
  const qIndex = text.indexOf('?');
  if (qIndex < 0) return null;
  const params = new URLSearchParams(text.slice(qIndex + 1));
  for (const kind of KINDS) {
    const id = params.get(kind);
    if (id) return { kind, id };
  }
  return null;
}

export function roadShareHash(kind, id) {
  const params = new URLSearchParams();
  params.set(kind, String(id));
  return `#roads?${params.toString()}`;
}

export function roadShareUrl(kind, id) {
  const url = new URL(window.location.href);
  url.hash = roadShareHash(kind, id);
  return url.toString();
}

export function applyRoadShare(kind, id) {
  const url = new URL(window.location.href);
  url.hash = roadShareHash(kind, id);
  if (`${url.pathname}${url.search}${url.hash}` === `${window.location.pathname}${window.location.search}${window.location.hash}`) {
    return url.toString();
  }
  window.history.replaceState(null, '', url);
  return url.toString();
}

export function clearRoadShare() {
  const url = new URL(window.location.href);
  const base = url.hash.split('?')[0];
  if ((base !== '#roads' && base !== '#udot') || !url.hash.includes('?')) return;
  url.hash = '#roads';
  window.history.replaceState(null, '', url);
}

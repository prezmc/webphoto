export async function api(method, url, body) {
  const init = { method, headers: { 'X-WebPhoto': '1' }, credentials: 'same-origin' };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const data = (res.headers.get('content-type') || '').includes('json') ? await res.json() : null;
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    if (res.status === 401 && !url.startsWith('/api/public') && !url.startsWith('/api/auth/login')) {
      window.dispatchEvent(new CustomEvent('wp:unauthorized'));
    }
    throw err;
  }
  return data;
}
export const get = (u) => api('GET', u);
/** The shared library's owner id: every signed-in person can edit what it owns. */
export const library = { id: null };
export const canEdit = (ownerId, userId) => ownerId === userId || (library.id != null && ownerId === library.id);
export const post = (u, b = {}) => api('POST', u, b);
export const put = (u, b = {}) => api('PUT', u, b);
export const patch = (u, b = {}) => api('PATCH', u, b);
export const del = (u, b) => api('DELETE', u, b);

/** Upload one file with progress; resolves with server JSON. */
export function uploadFile(file, { albumId, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    fd.append('name', file.name);
    fd.append('lastModified', String(file.lastModified || ''));
    fd.append('tzOffset', String(new Date().getTimezoneOffset()));
    if (albumId) fd.append('albumId', albumId);
    fd.append('file', file);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/photos/upload');
    xhr.setRequestHeader('X-WebPhoto', '1');
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new Error(data?.error || `Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error('Network error'));
    xhr.send(fd);
  });
}

/** URL builders for library photos vs. public shared photos. */
export const libraryUrls = {
  img: (p, size) => `/api/photos/${p.id}/img/${size}?v=${p.version}`,
  original: (p) => `/api/photos/${p.id}/original`,
  details: (p) => `/api/photos/${p.id}`,
  video: (p, compat) => `/api/photos/${p.id}/video${compat ? '?compat=1' : ''}`,
  live: (p, compat) => `/api/photos/${p.id}/live${compat ? '?compat=1' : ''}`,
};
export const shareUrls = (token) => ({
  img: (p, size) => `/api/public/albums/${token}/photos/${p.id}/img/${size}?v=${p.version}`,
  original: (p) => `/api/public/albums/${token}/photos/${p.id}/original`,
  details: (p) => `/api/public/albums/${token}/photos/${p.id}`,
  video: (p, compat) => `/api/public/albums/${token}/photos/${p.id}/video${compat ? '?compat=1' : ''}`,
  live: (p, compat) => `/api/public/albums/${token}/photos/${p.id}/live${compat ? '?compat=1' : ''}`,
});

/**
 * Usage analytics for visitors (not signed in) on public pages: a small fire-and-forget POST.
 * "Where from" is the page the visitor arrived from when they first opened WebPhoto; later
 * pages they click through to count as coming from within WebPhoto.
 */
const landing = { path: location.pathname, ref: document.referrer || '' };
/** The address bar changed without a click (e.g. /s/<token> → /g/<name>): still the landing page. */
export function renamedLanding(from, to) { if (landing.path === from) landing.path = to; }
export function track(kind, extra = {}) {
  try {
    const internal = location.pathname !== landing.path;
    fetch('/api/public/analytics', {
      method: 'POST', keepalive: true, credentials: 'same-origin',
      headers: { 'X-WebPhoto': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, ...extra, ref: internal ? null : landing.ref, internal }),
    }).catch(() => {});
  } catch { /* never let analytics break a page */ }
}

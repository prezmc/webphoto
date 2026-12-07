// Interface themes. Classic is the built-in look; the others are one stylesheet each
// (/css/themes/<id>.css), loaded only when in use. The server lists the same ids (server/themes.js).
export const THEMES = [
  { id: 'classic', name: 'Classic', blurb: 'The original WebPhoto look: bright, friendly and rounded.',
    font: 'ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif', weight: 700, radius: 6, gap: 3,
    light: { bg: '#f6f7f9', side: '#f6f7f9', surface: '#ffffff', text: '#0e1525', muted: '#6b7486', accent: '#4f5bf5', line: '#e3e6eb' },
    dark: { bg: '#0b0d12', side: '#0b0d12', surface: '#13161d', text: '#e9ecf2', muted: '#8b93a6', accent: '#7c86ff', line: '#252a36' } },
  { id: 'lumen', name: 'Lumen', blurb: 'Quiet and precise. Ink on paper, hairline detail, nothing competing with your photos.',
    font: '"Inter var", Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif', weight: 600, radius: 4, gap: 1,
    light: { bg: '#fafaf9', side: '#fafaf9', surface: '#ffffff', text: '#111111', muted: '#868682', accent: '#111111', line: '#e7e7e4' },
    dark: { bg: '#0b0b0c', side: '#0b0b0c', surface: '#131314', text: '#ededeb', muted: '#8a8a87', accent: '#f2f2f0', line: '#232325' } },
  { id: 'gallery', name: 'Gallery', blurb: 'Editorial calm. Warm paper, serif titles and room around every picture.',
    font: '"Iowan Old Style", "Palatino Linotype", Palatino, Charter, Georgia, serif', weight: 400, radius: 0, gap: 4,
    light: { bg: '#f4f1ea', side: '#f4f1ea', surface: '#faf8f3', text: '#1f1b16', muted: '#8b8274', accent: '#9b4a2c', line: '#d9d1c2' },
    dark: { bg: '#15130f', side: '#15130f', surface: '#1c1915', text: '#ede6d8', muted: '#988f80', accent: '#d7956b', line: '#39332a' } },
  { id: 'darkroom', name: 'Darkroom', blurb: 'Cinematic. Bigger photos edge to edge on near-black, a slim rail and one warm accent.',
    font: 'ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif', weight: 300, radius: 0, gap: 1, rail: true,
    light: { bg: '#ffffff', side: '#ffffff', surface: '#ffffff', text: '#0a0a0a', muted: '#8b8b87', accent: '#b5741c', line: '#e4e4e1' },
    dark: { bg: '#060606', side: '#060606', surface: '#101010', text: '#f1f0ec', muted: '#74736f', accent: '#f0b35a', line: '#222222' } },
];
export const themeById = (id) => THEMES.find((t) => t.id === id) || THEMES[0];

let pending = null;
/** Switches the page to a theme: loads its stylesheet first, so the change happens in one step. */
export function applyLook(id) {
  const t = themeById(id).id;
  const html = document.documentElement;
  if ((html.dataset.look || 'classic') === t && !pending) return Promise.resolve();
  const old = document.getElementById('look-css');
  const done = () => {
    if (t === 'classic') delete html.dataset.look; else html.dataset.look = t;
    document.querySelectorAll('link[data-look-css]').forEach((l) => { if (l !== link) l.remove(); });
    if (old && old !== link) old.remove();
    if (link) link.id = 'look-css';
    pending = null;
    updateThemeColor();
    window.dispatchEvent(new Event('wp:look'));
  };
  let link = null;
  if (t === 'classic') { done(); return Promise.resolve(); }
  link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = `/css/themes/${t}.css`;
  link.dataset.lookCss = '';
  const p = pending = new Promise((resolve) => {
    link.onload = link.onerror = () => { if (pending === p) done(); resolve(); };
  });
  document.head.append(link);
  return p;
}

/** The browser/PWA title bar follows the page background. */
export function updateThemeColor() {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) return;
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  if (bg) meta.setAttribute('content', bg);
}

/** Pre-load a theme's stylesheet (e.g. on hover in the picker) so switching is instant. */
export function prefetchLook(id) {
  if (id === 'classic' || document.querySelector(`link[rel="prefetch"][data-look-pre="${id}"]`)) return;
  const l = document.createElement('link');
  l.rel = 'prefetch'; l.as = 'style'; l.href = `/css/themes/${id}.css`; l.dataset.lookPre = id;
  document.head.append(l);
}

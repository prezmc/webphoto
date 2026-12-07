// Interface themes. Each one except Classic is a stylesheet at /css/themes/<id>.css.
import fs from 'node:fs';
import path from 'node:path';
import { getSetting } from './db.js';

export const THEMES = ['classic', 'lumen', 'gallery', 'darkroom'];
export const isTheme = (t) => THEMES.includes(t);

/** The site-wide default (admins choose it); Classic unless set. */
export const defaultTheme = () => { const t = getSetting('default_theme'); return isTheme(t) ? t : 'classic'; };
/** The theme a request should see: the signed-in user's own, or the site default. */
export const themeFor = (user) => (user && isTheme(user.theme) ? user.theme : defaultTheme());

let shell = null;
/** index.html with the theme applied up front, so the first paint already has it (no inline script: CSP). */
export function renderShell(publicDir, theme) {
  if (!shell) shell = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  if (theme === 'classic') return shell;
  return shell
    .replace('<html lang="en">', `<html lang="en" data-look="${theme}">`)
    .replace('<link rel="stylesheet" href="/css/app.css">', `<link rel="stylesheet" href="/css/app.css">\n  <link rel="stylesheet" href="/css/themes/${theme}.css" id="look-css">`);
}

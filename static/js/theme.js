/* Theme: System / Light / Dark.
   index.html resolves the theme before first paint (same rules, so there is no flash); this file keeps it
   in step afterwards. "System" follows the real appearance live. The optional ?scheme=dark|light hint from
   MD Editor.app is trusted until the web view reports its own appearance (a web view that is not yet in a
   window can report "light" wrongly). */
'use strict';

const THEME_MODES = ['system', 'light', 'dark'];
const THEME_LABEL = { system: 'System', light: 'Light', dark: 'Dark' };
const themeBtn = $('#btnTheme');
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
let schemeHint = window.__mdSchemeHint || null;

const themePref = () => { const v = store.get(KEYS.theme); return THEME_MODES.includes(v) ? v : 'system'; };

function applyTheme(pref) {
  const dark = pref === 'system' ? (schemeHint ? schemeHint === 'dark' : darkQuery.matches) : pref === 'dark';
  const root = document.documentElement;
  root.dataset.themePref = pref;
  root.dataset.theme = dark ? 'dark' : 'light';
  const next = THEME_MODES[(THEME_MODES.indexOf(pref) + 1) % THEME_MODES.length];
  themeBtn.title = `Theme: ${THEME_LABEL[pref]} (click for ${THEME_LABEL[next]})`;
  themeBtn.setAttribute('aria-label', themeBtn.title);
}

themeBtn.addEventListener('click', () => {
  const pref = themePref();
  const next = THEME_MODES[(THEME_MODES.indexOf(pref) + 1) % THEME_MODES.length];
  store.set(KEYS.theme, next);
  applyTheme(next);
});

const onSystemChange = () => { schemeHint = null; if (themePref() === 'system') applyTheme('system'); };
if (darkQuery.addEventListener) darkQuery.addEventListener('change', onSystemChange);
else darkQuery.addListener(onSystemChange);   // older WebKit

applyTheme(themePref());

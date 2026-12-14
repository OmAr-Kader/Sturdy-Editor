// static/js/theme.js

/* Theme switching: system → light → dark, remembered as sturdyEditor.theme.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html).

   The inline script in index.html resolves the theme before first paint; this file only reacts to the
   toolbar button and to the system appearance changing while "system" is active. Every colour in the
   app — including the CodeMirror editor — is a CSS variable, so switching is just the data-theme
   attribute. __mdSchemeHint is the ?scheme= hint from Sturdy Editor.app, trusted until the web view
   reports its own appearance via prefers-color-scheme. */
'use strict';

const THEME_KEY = KEYS.theme;
const themeBtn = $('#btnTheme');
const sysDark = matchMedia('(prefers-color-scheme: dark)');

function currentPref() {
  const pref = document.documentElement.dataset.themePref;
  return pref === 'light' || pref === 'dark' ? pref : 'system';
}

function applyTheme(pref) {
  const dark = pref === 'system'
    ? (window.__mdSchemeHint ? window.__mdSchemeHint === 'dark' : sysDark.matches)
    : pref === 'dark';
  const root = document.documentElement;
  root.dataset.themePref = pref;
  root.dataset.theme = dark ? 'dark' : 'light';
}

themeBtn.addEventListener('click', () => {
  const next = { system: 'light', light: 'dark', dark: 'system' }[currentPref()];
  store.set(THEME_KEY, next === 'system' ? '' : next);
  applyTheme(next);
});

sysDark.addEventListener('change', () => {
  if (currentPref() === 'system') { window.__mdSchemeHint = null; applyTheme('system'); }
});

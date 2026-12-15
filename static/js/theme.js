// static/js/theme.js

/* Theme switching: the preference lives in the app's Settings (System / Dark / Light, default
   System) and is pushed here from Swift via ?theme= on load and window.mdEditorSetTheme(pref)
   on change. Classic script: top-level names are shared with the other files in static/js
   (load order is in index.html).

   The inline script in index.html resolves the theme before first paint; this file reacts to
   native theme changes and to the system appearance changing while "system" is active. Every
   colour in the app — including the CodeMirror editor — is a CSS variable, so switching is just
   the data-theme attribute. */
'use strict';

const sysDark = matchMedia('(prefers-color-scheme: dark)');

function normalizeThemePref(pref) {
  return pref === 'light' || pref === 'dark' ? pref : 'system';
}

function currentPref() {
  return normalizeThemePref(document.documentElement.dataset.themePref);
}

/* `isDark` is supplied by Swift for the System preference: inside the app's WebView,
   prefers-color-scheme can still reflect the previous forced Light/Dark appearance right after
   the switch back to System, so matchMedia alone would briefly (or permanently) pick the wrong
   side. When omitted, fall back to the media query. */
function applyTheme(pref, isDark) {
  pref = normalizeThemePref(pref);
  const dark = pref === 'system'
    ? (typeof isDark === 'boolean' ? isDark : sysDark.matches)
    : pref === 'dark';
  const root = document.documentElement;
  root.dataset.themePref = pref;
  root.dataset.theme = dark ? 'dark' : 'light';
}

// Called from Swift (BrowserTab.applyTheme) when the Settings picker changes.
window.mdEditorSetTheme = applyTheme;

sysDark.addEventListener('change', () => {
  if (currentPref() === 'system') applyTheme('system');
});

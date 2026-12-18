// static/js/entry.js

import { createHighlighterCore } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'

import rust from '@shikijs/langs/rust'
import swift from '@shikijs/langs/swift'
import kotlin from '@shikijs/langs/kotlin'
import typescript from '@shikijs/langs/typescript'
import javascript from '@shikijs/langs/javascript'
import json from '@shikijs/langs/json'
import bash from '@shikijs/langs/bash'
import log from '@shikijs/langs/log'
import toml from '@shikijs/langs/toml'
import yaml from '@shikijs/langs/yaml'
import html from '@shikijs/langs/html'
import css from '@shikijs/langs/css'
import markdown from '@shikijs/langs/markdown'
import diff from '@shikijs/langs/diff'
import sql from '@shikijs/langs/sql'
import python from '@shikijs/langs/python'
// added: the file types the editor already opens (CODE_EXTS in static/js/util.js)
import go from '@shikijs/langs/go'
import c from '@shikijs/langs/c'
import java from '@shikijs/langs/java'
import dart from '@shikijs/langs/dart'
import jsx from '@shikijs/langs/jsx'
import tsx from '@shikijs/langs/tsx'
import xml from '@shikijs/langs/xml'
// added: the remaining CodeMirror-supported file types from Info.plist
import json5 from '@shikijs/langs/json5'
import scss from '@shikijs/langs/scss'
import sass from '@shikijs/langs/sass'
import less from '@shikijs/langs/less'
import mdx from '@shikijs/langs/mdx'
import cpp from '@shikijs/langs/cpp'
import php from '@shikijs/langs/php'
import csharp from '@shikijs/langs/csharp'
import scala from '@shikijs/langs/scala'
import objectiveC from '@shikijs/langs/objective-c'
import ruby from '@shikijs/langs/ruby'
import ini from '@shikijs/langs/ini'
import lua from '@shikijs/langs/lua'
import perl from '@shikijs/langs/perl'
import powershell from '@shikijs/langs/powershell'
import groovy from '@shikijs/langs/groovy'
import proto from '@shikijs/langs/proto'
import cmake from '@shikijs/langs/cmake'

import githubLight from '@shikijs/themes/github-light'
import githubDark from '@shikijs/themes/github-dark'

const THEMES = { light: 'github-light', dark: 'github-dark' }
let hl = null

async function init() {
  if (hl) return hl
  hl = await createHighlighterCore({
    themes: [githubLight, githubDark],
    langs: [rust, swift, kotlin, typescript, javascript, json, bash, log,
            toml, yaml, html, css, markdown, diff, sql, python,
            go, c, java, dart, jsx, tsx, xml,
            json5, scss, sass, less, mdx, cpp, php, csharp, scala, objectiveC,
            ruby, ini, lua, perl, powershell, groovy, proto, cmake],
    engine: createJavaScriptRegexEngine(),
  })
  return hl
}

function has(lang) {
  return !!hl && hl.getLoadedLanguages().includes(lang)
}

// Whole snippet -> '<pre class="shiki ..."><code>...</code></pre>' (preview code blocks). Unchanged.
function codeToHtml(code, lang) {
  return hl.codeToHtml(code, {
    lang: has(lang) ? lang : 'text',
    themes: THEMES,
    defaultColor: false,
  })
}

/* ---- Incremental coloring, one line at a time (editor, compare) ----
   tokenizeLine(line, lang, state) colors ONE line (no newline inside) and returns
     { html, state }   html  = the line's spans only (no <pre>, no newline), text identical to `line`
                       state = opaque grammar state at the END of the line; pass it back for the next line.
   state = null for the first line. A state must only be reused with the same lang.
   sameState(a, b) is true when two end-of-line states are identical, i.e. nothing after that line can
   look different, so the caller may stop re-coloring. It returns false whenever it is not sure. */
const escapeText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')

function tokenizeLine(line, lang, state) {
  if (!has(lang)) return { html: escapeText(line), state: null }
  const r = hl.codeToTokens(line, {
    lang,
    themes: THEMES,
    defaultColor: false,
    ...(state ? { grammarState: state } : {}),
  })
  let html = ''
  for (const t of r.tokens[0] || []) {
    if (!t.content) continue
    let style = ''
    for (const k in t.htmlStyle) style += k + ':' + t.htmlStyle[k] + ';'
    html += style ? '<span style="' + style + '">' + escapeText(t.content) + '</span>' : escapeText(t.content)
  }
  return { html, state: r.grammarState }
}

function sameState(a, b) {
  if (!a || !b) return false
  try {
    return ['github-light', 'github-dark'].every((th) => {
      const x = a.getInternalStack(th), y = b.getInternalStack(th)
      return !!x && !!y && x.equals(y)
    })
  } catch (e) { return false }
}

window.ShikiHL = { init, has, codeToHtml, tokenizeLine, sameState }

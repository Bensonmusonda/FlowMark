import { EditorState, Compartment, StateEffect, StateField } from '@codemirror/state';
import { EditorView, keymap, drawSelection, dropCursor, Decoration, ViewPlugin, WidgetType } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, undo, redo, selectAll } from '@codemirror/commands';
import { search, searchKeymap, openSearchPanel, closeSearchPanel, searchPanelOpen } from '@codemirror/search';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import { languages } from '@codemirror/language-data';
import { syntaxHighlighting, HighlightStyle, syntaxTree, ensureSyntaxTree } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import katex from 'katex';
import CommandRegistry from './commands/registry.js';
import {
  wrapSelection,
  insertLink,
  insertImage,
  insertCodeBlock,
  insertTable,
  insertCallout,
  insertMathBlock,
  insertHorizontalRule,
  toggleLinePrefix,
  toggleHeading,
} from './commands/insert.js';
import { appendInlineMarkdown } from './commands/inlineRenderer.js';
import { closeBrackets, closeBracketsKeymap, autocompletion, completionKeymap } from '@codemirror/autocomplete';
import { calloutCompletion, fenceLanguageCompletion, emojiCompletion } from './commands/completion.js';
import { Document, TabManager } from './model/document.js';
import { FloatingWidgetManager } from './ui/floatingWidgets.js';
import { contextMenu } from './ui/contextMenu.js';
import TabBarUI from './ui/tabs.js';
import FileTreeUI from './ui/fileTree.js';
import { UtilityPane } from './ui/utilityPane.js';
import { PluginManagerPanel } from './ui/plugins-panel.js';
import { renderExtensionDetailView } from './ui/extensionDetailView.js';
import { SettingsDialog } from './ui/settingsDialog.js';
import { generalTab } from './ui/settingsTabs/generalTab.js';
import { appearanceTab } from './ui/settingsTabs/appearanceTab.js';
import { pluginsTab } from './ui/settingsTabs/pluginsTab.js';
import { shortcutsTab } from './ui/settingsTabs/shortcutsTab.js';
import { privacyTab } from './ui/settingsTabs/privacyTab.js';
import { aboutTab } from './ui/settingsTabs/aboutTab.js';
import SessionManager from './session/sessionManager.js';
import { extractFrontmatter, stringifyFrontmatter } from './parser/frontmatter.js';
import { PropertiesCardWidget } from './ui/propertiesCard.js';
import {
  appendTableExitLine,
  resolveTableExit,
  resolveTableNavigation,
} from './editor/table-navigation.js';

// ── Line-click boundary precision & coordinate normalization ───────────────
//
// When line-height is large (e.g. 1.9), lines have custom indentation/padding,
// or the document is scrolled with variable-height blocks (frontmatter/embeds),
// clicking near the bottom half-leading of a .cm-line can cause CodeMirror's
// HeightMap binary branch (yOffset >= block.bottom) to overshoot into line N+1.
//
// This normalizer maps the click directly to the clicked .cm-line DOM element using
// the browser's layout caret (caretRangeFromPoint / caretPositionFromPoint), falling back
// to the line's visual vertical center and clamping strictly to the clicked line's bounds.

function getPreciseLinePos(view, coords) {
  if (!coords || typeof coords.x !== 'number' || typeof coords.y !== 'number' || !view?.dom) {
    return null;
  }
  try {
    const doc = view.dom.ownerDocument || document;
    const contentDOM = view.contentDOM;
    if (!contentDOM) return null;

    const contentRect = contentDOM.getBoundingClientRect();
    const clampedX = Math.max(contentRect.left + 24, Math.min(coords.x, contentRect.right - 24));

    let hit = doc.elementFromPoint(coords.x, coords.y);
    let lineEl = hit?.closest?.('.cm-line');
    if (!lineEl) {
      hit = doc.elementFromPoint(clampedX, coords.y);
      lineEl = hit?.closest?.('.cm-line');
    }
    if (!lineEl) return null;

    const lineRect = lineEl.getBoundingClientRect();
    if (coords.y < lineRect.top || coords.y > lineRect.bottom) {
      return null;
    }

    const startPos = view.posAtDOM(lineEl, 0);
    const targetLine = view.state.doc.lineAt(startPos);

    // 1. Try browser layout caret first for exact intra-line position
    if (doc.caretPositionFromPoint) {
      const point = doc.caretPositionFromPoint(coords.x, coords.y) || doc.caretPositionFromPoint(clampedX, coords.y);
      if (point && lineEl.contains(point.offsetNode)) {
        const domPos = view.posAtDOM(point.offsetNode, point.offset);
        if (domPos != null) {
          const clamped = Math.max(targetLine.from, Math.min(domPos, targetLine.to));
          return { pos: clamped, assoc: -1, targetLine };
        }
      }
    } else if (doc.caretRangeFromPoint) {
      const range = doc.caretRangeFromPoint(coords.x, coords.y) || doc.caretRangeFromPoint(clampedX, coords.y);
      if (range && lineEl.contains(range.startContainer)) {
        const domPos = view.posAtDOM(range.startContainer, range.startOffset);
        if (domPos != null) {
          const clamped = Math.max(targetLine.from, Math.min(domPos, targetLine.to));
          return { pos: clamped, assoc: -1, targetLine };
        }
      }
    }

    // 2. If browser caretRange didn't hit text (e.g. clicked in leading or trailing whitespace),
    // sample at the vertical center of the clicked line so HeightMap evaluates inside line N:
    const safeY = lineRect.top + lineRect.height / 2;
    return { fallbackCoords: { x: coords.x, y: safeY }, targetLine };
  } catch {
    return null;
  }
}

const origPosAndSideAtCoords = EditorView.prototype.posAndSideAtCoords;
const origPosAtCoords = EditorView.prototype.posAtCoords;

EditorView.prototype.posAndSideAtCoords = function(coords, precise) {
  const preciseResult = getPreciseLinePos(this, coords);
  if (preciseResult && typeof preciseResult.pos === 'number') {
    return preciseResult;
  }
  const queryCoords = preciseResult?.fallbackCoords || coords;
  const res = origPosAndSideAtCoords.call(this, queryCoords, precise);
  if (res && preciseResult?.targetLine && res.pos > preciseResult.targetLine.to) {
    return { pos: preciseResult.targetLine.to, assoc: -1 };
  }
  return res;
};

EditorView.prototype.posAtCoords = function(coords, precise) {
  const preciseResult = getPreciseLinePos(this, coords);
  if (preciseResult && typeof preciseResult.pos === 'number') {
    return preciseResult.pos;
  }
  const queryCoords = preciseResult?.fallbackCoords || coords;
  const res = origPosAtCoords.call(this, queryCoords, precise);
  if (typeof res === 'number' && preciseResult?.targetLine && res > preciseResult.targetLine.to) {
    return preciseResult.targetLine.to;
  }
  return res;
};

// ── Live-preview stability primitives ────────────────────────────────────────
//
// Invariants (derived from obsidian_formatting_blueprint.md §2.1, §2.5, §3):
//
//  1. Concealment is an EMPTY `Decoration.replace({})`. No widget, no DOM node,
//     no `display:none`, no `font-size:0`. A zero-width replace cannot change a
//     line's strut, so hiding `#`/`**`/`>` never resizes the line box.
//  2. Concealment never changes font metrics: sizes, weights and line heights
//     live on spans/line classes that survive concealment.
//  3. Syntax-tree work is bounded to the viewport (`visibleRanges` + a small
//     margin). `ensureSyntaxTree(state, doc.length, …)` is forbidden: on a long
//     document it either blocks for the whole budget or returns a partial tree,
//     and a partial tree produces a different decoration set mid-scroll.
//  4. Rebuilds are frozen while the pointer is down or an IME composition is in
//     flight; decorations are mapped through changes instead, then rebuilt once.
//  5. Every remaining WidgetType is inline and reports `estimatedHeight = 0`,
//     keeping it below CodeMirror's 5px height-relevance threshold so inline
//     widgets can never enter the height map.

const HIDE = Decoration.replace({});          // zero-width, zero-height concealment
const refreshEffect = StateEffect.define();   // force one rebuild after a drag
const interaction = { dragging: false, pointerDown: false };

const PARSE_MARGIN = 2000;                    // chars past the viewport to parse
const PARSE_BUDGET_MS = 20;                   // hard budget for that parse

function activeRanges(view) {
  // Blurred editor reveals nothing: every range stops being active, exactly as
  // Obsidian does (`e.hasFocus ? selection.ranges : []`).
  return view.hasFocus ? view.state.selection.ranges : [];
}

function rangeTouches(ranges, from, to) {
  if (interaction.dragging) return false;
  for (const r of ranges) {
    if (!r.empty) continue; // Passive selection drag never un-conceals block embeds
    if (r.from <= to && r.to >= from) return true;
  }
  return false;
}

/**
 * Inline construct is active when the cursor is contained within it.
 * When text is actively selected, freeze inline constructs (never expand/collapse mid-drag).
 */
function inlineIsActive(view, from, to) {
  if (!view.hasFocus) return false;
  if (!view.state.selection.main.empty) return false;
  for (const r of view.state.selection.ranges) {
    if (r.empty && r.from >= from && r.to <= to) return true;
  }
  return false;
}

/**
 * Block construct (heading, quote) is active when editing is confined to this single line.
 * When selection spans across multiple lines, keep all lines rendered.
 */
function lineIsActive(view, pos) {
  if (!view.hasFocus) return false;
  const line = view.state.doc.lineAt(pos);
  for (const r of view.state.selection.ranges) {
    if (r.from >= line.from && r.to <= line.to) return true;
  }
  return false;
}

/**
 * End of the run of spaces/tabs starting at `pos`, clamped to its line.
 *
 * Lezer emits `HeaderMark`/`QuoteMark`/`ListMark` for the punctuation only —
 * the space after `#`, `>` or `-` belongs to the surrounding text. Hiding just
 * the mark therefore leaves a stray leading space, so concealment always
 * swallows the gap that follows it.
 */
function skipSpaces(doc, pos) {
  const line = doc.lineAt(pos);
  let end = pos;
  while (end < line.to) {
    const ch = doc.sliceString(end, end + 1);
    if (ch !== ' ' && ch !== '\t') break;
    end++;
  }
  return end;
}

/** Length of a leading blockquote prefix (`  > > `) in characters. */
function quotePrefixLength(text) {
  const m = text.match(/^(\s*(?:>\s*)+)?/);
  return m[1] ? m[1].length : 0;
}

/**
 * Parse only as far as the viewport needs, with a hard time budget.
 * Returns the best tree available; never forces a full-document parse.
 */
function viewportTree(view) {
  const target = Math.min(view.state.doc.length, view.viewport.to + PARSE_MARGIN);
  return ensureSyntaxTree(view.state, target, PARSE_BUDGET_MS) || syntaxTree(view.state);
}

/** Iterate the tree strictly inside `view.visibleRanges`. */
function forEachVisibleNode(view, tree, enter) {
  const ranges = view.visibleRanges.length
    ? view.visibleRanges
    : [{ from: 0, to: Math.min(view.state.doc.length, PARSE_MARGIN) }];
  for (const { from, to } of ranges) {
    tree.iterate({ from, to, enter });
  }
}

function wantsRebuild(update) {
  if (update.docChanged || update.selectionSet ||
      update.viewportChanged || update.focusChanged) return true;
  return update.transactions.some(tr => tr.effects.some(e => e.is(refreshEffect)));
}

/** True when the line range overlaps any currently rendered viewport segment. */
function lineIsVisible(view, from, to) {
  if (!view.visibleRanges.length) return true;
  for (const range of view.visibleRanges) {
    if (range.from <= to && range.to >= from) return true;
  }
  return false;
}

/**
 * Shared update policy for every decoration plugin: freeze during composition,
 * active pointer drags, and text selections, otherwise rebuild on the cheap triggers only.
 */
function updateDecorations(plugin, update) {
  if (update.view.composing) {
    if (update.docChanged) plugin.decorations = plugin.decorations.map(update.changes);
    return;
  }
  // Always rebuild when viewport scrolled, doc changed, or refresh effect was dispatched
  if (update.viewportChanged || update.docChanged ||
      update.transactions.some(tr => tr.effects.some(e => e.is(refreshEffect)))) {
    plugin.decorations = plugin.compute(update.view);
    return;
  }
  // A selection may move before the browser finishes mapping the mousedown
  // coordinate to a document position. Freezing all decoration rebuilds until
  // mouseup prevents syntax concealment from changing line geometry underneath
  // that first click, in both single-click and drag flows.
  if (interaction.pointerDown || interaction.dragging ||
      !update.view.state.selection.main.empty) {
    return;
  }
  if (wantsRebuild(update)) plugin.decorations = plugin.compute(update.view);
}

// ── Callouts ──────────────────────────────────────────────────────────────────
// A callout is a whole-block replacement widget. CodeMirror rejects block
// decorations that come from a ViewPlugin ("Block decorations may not be
// specified via plugins"), so they are produced by a StateField and exposed
// through `EditorView.decorations.from(field)`.
//
// Un-concealment is "don't emit": when the selection touches the block the
// field produces no decoration and the raw `> [!NOTE]` lines render normally.

const CALLOUT_HEADER_RE = /^\s*>\s*\[!([A-Za-z0-9_-]+)\](?:[ \t]+(.*))?$/;
const CALLOUT_LINE_RE = /^\s*>/;
const IMAGE_RE = /!\[([^\]]*)\]\(([^)]*)\)/g;
const FOOTNOTE_REF_RE = /\[\^([^\]\n]+)\]/g;
const FENCE_RE = /^\s*(```|~~~)/;
const TABLE_DELIM_RE = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/;

/** Split a GFM row on unescaped pipes, dropping the optional border cells. */
function splitTableRow(text) {
  const cells = [];
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && text[i + 1] === '|') { current += '|'; i++; continue; }
    if (ch === '|') { cells.push(current); current = ''; continue; }
    current += ch;
  }
  cells.push(current);
  if (cells.length && cells[0].trim() === '') cells.shift();
  if (cells.length && cells[cells.length - 1].trim() === '') cells.pop();
  return cells.map((cell) => cell.trim());
}

/**
 * Same split, but keeping each cell's trimmed source range so a cell edit is a
 * single replace transaction against the markdown text.
 */
function splitTableRowRanges(text, offset) {
  const bounds = [];
  let cellStart = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && text[i + 1] === '|') { i++; continue; }
    if (ch === '|') { bounds.push([cellStart, i]); cellStart = i + 1; }
  }
  bounds.push([cellStart, text.length]);
  if (bounds.length && text.slice(bounds[0][0], bounds[0][1]).trim() === '') bounds.shift();
  if (bounds.length && text.slice(bounds[bounds.length - 1][0], bounds[bounds.length - 1][1]).trim() === '') {
    bounds.pop();
  }
  return bounds.map(([start, end]) => {
    const raw = text.slice(start, end);
    const trimmed = raw.trim();
    // Whitespace-only cell (every cell of a freshly inserted row): trimming
    // lead and trail independently would give from > to, i.e. an invalid
    // change range that makes every commit throw. Cover the raw span instead.
    if (trimmed === '') {
      return { from: offset + start, to: offset + end, text: '' };
    }
    const lead = raw.length - raw.trimStart().length;
    const trail = raw.length - raw.trimEnd().length;
    return {
      from: offset + start + lead,
      to: offset + end - trail,
      text: trimmed,
    };
  });
}

/** Column alignment from the delimiter row (`:---`, `:---:`, `---:`). */
function parseTableAlignments(text) {
  return splitTableRow(text).map((cell) => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });
}

const CALLOUT_ICON_ALIASES = {
  note: 'info', info: 'info', todo: 'check',
  tip: 'bulb', hint: 'bulb',
  important: 'flame',
  success: 'check', check: 'check', done: 'check',
  warning: 'alert', caution: 'alert', attention: 'alert',
  danger: 'zap', error: 'zap',
  bug: 'bug',
  fail: 'x', failure: 'x',
  question: 'help', help: 'help', faq: 'help',
  example: 'list',
  quote: 'quote', cite: 'quote',
};

const CALLOUT_ICONS = {
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/>',
  bulb: '<path d="M9 18h6"/><path d="M10 21h4"/><path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.1 1 1.9h5c0-.8.4-1.4 1-1.9A6 6 0 0 0 12 3z"/>',
  alert: '<path d="M12 3 2.5 20h19L12 3z"/><path d="M12 9v5"/><path d="M12 17h.01"/>',
  flame: '<path d="M12 3c3 4 5 6.5 5 9.5a5 5 0 0 1-10 0C7 10 8.5 8 10 6c0 3 1.5 4 2 4 0-2 .5-4 0-7z"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.6 2.3c-.7.4-1.1.9-1.1 1.7"/><path d="M12 17h.01"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13"/><path d="M3 6h.01M3 12h.01M3 18h.01"/>',
  quote: '<path d="M7 7h4v4c0 3-1.2 4.8-3.5 6"/><path d="M14 7h4v4c0 3-1.2 4.8-3.5 6"/>',
  zap: '<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z"/>',
  bug: '<circle cx="12" cy="13" r="4"/><path d="M12 9V6"/><path d="m8 11-3-2"/><path d="m16 11 3-2"/><path d="M8 15H5"/><path d="M16 15h3"/><path d="m9 18-2 2"/><path d="m15 18 2 2"/>',
  x: '<circle cx="12" cy="12" r="9"/><path d="m9 9 6 6M15 9l-6 6"/>',
};

function calloutIconSvg(type) {
  const key = CALLOUT_ICON_ALIASES[type] || 'info';
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${CALLOUT_ICONS[key] || CALLOUT_ICONS.info}</svg>`;
}

function stripQuotePrefix(text) {
  return text.replace(/^\s*>\s?/, '');
}

function capitalize(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

class CalloutBlockWidget extends WidgetType {
  constructor(calloutType, title, bodyText, lineCount, from, to) {
    super();
    this.calloutType = calloutType;
    this.title = title;
    this.bodyText = bodyText;
    this.lineCount = lineCount;
    this.from = from;
    this.to = to;
    this._resizeObserver = null;
  }

  get estimatedHeight() {
    return Math.max(48, this.lineCount * 24);
  }

  eq(other) {
    return (
      other instanceof CalloutBlockWidget &&
      this.calloutType === other.calloutType &&
      this.title === other.title &&
      this.bodyText === other.bodyText &&
      this.from === other.from &&
      this.to === other.to
    );
  }

  toDOM(view) {
    // Wrapper carries the block spacing (padding, so it is part of the
    // measured box — a margin would collapse out and desync the height map).
    // The inner card carries the callout chrome.
    const root = document.createElement('div');
    root.className = 'cm-embed-block cm-callout';
    root.tabIndex = -1;

    const card = document.createElement('div');
    card.className = 'callout';
    card.setAttribute('data-callout', this.calloutType);

    // Title bar
    const titleEl = document.createElement('div');
    titleEl.className = 'callout-title';
    const iconEl = document.createElement('div');
    iconEl.className = 'callout-icon';
    iconEl.innerHTML = calloutIconSvg(this.calloutType);
    const innerTitle = document.createElement('div');
    innerTitle.className = 'callout-title-inner';
    innerTitle.textContent = this.title;
    titleEl.appendChild(iconEl);
    titleEl.appendChild(innerTitle);
    card.appendChild(titleEl);

    // Body content: blank lines separate paragraphs, soft wraps join.
    if (this.bodyText.trim().length > 0) {
      const contentEl = document.createElement('div');
      contentEl.className = 'callout-content';
      for (const para of this.bodyText.split(/\n\s*\n/)) {
        const text = para.replace(/\n/g, ' ').trim();
        if (!text) continue;
        const pEl = document.createElement('p');
        appendInlineMarkdown(pEl, text);
        contentEl.appendChild(pEl);
      }
      if (contentEl.childNodes.length > 0) card.appendChild(contentEl);
    }

    root.appendChild(card);

    // Click-to-edit: place the caret inside the block, which makes the state
    // field stop emitting the widget and reveals the raw markdown.
    root.addEventListener('click', (e) => {
      e.preventDefault();
      const pos = Math.min(view.state.doc.length, this.from + 2);
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: false });
      view.focus();
    });

    // Late layout changes (fonts, wrapping, images) re-seed the height map.
    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver(() => view.requestMeasure());
      this._resizeObserver.observe(root);
    }
    return root;
  }

  destroy() {
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
  }
}

/**
 * Resolve an image target to a URL the renderer can load.
 * Remote/data/file URLs pass through; relative paths are resolved against the
 * open document's directory (the page itself is `src/index.html`, so leaving
 * them relative would resolve against the wrong folder).
 */
function resolveImageUrl(url) {
  if (/^(?:https?|data|blob|file):/i.test(url)) return url;
  if (/^[A-Za-z]:[\\/]/.test(url)) return 'file:///' + url.replace(/\\/g, '/');
  if (url.startsWith('/')) return url;
  if (!currentDocPath) return url;
  const dir = currentDocPath.replace(/[\\/][^\\/]*$/, '');
  const joined = `${dir}/${url}`.replace(/\\/g, '/');
  return 'file:///' + encodeURI(joined);
}

/**
 * `![alt](url)` → <img>. Supports Obsidian's `![alt|300](url)` and
 * `![alt|300x200](url)` dimension suffixes, and renders as a block when the
 * image is alone on its line (matching Obsidian's positional rule).
 */
class ImageWidget extends WidgetType {
  constructor(url, alt, width, height, from, to, block) {
    super();
    this.url = url;
    this.alt = alt;
    this.width = width;
    this.height = height;
    this.from = from;
    this.to = to;
    this.block = block;
    this._resizeObserver = null;
  }

  get estimatedHeight() {
    // A known height is the best estimate; otherwise reserve a few lines
    // before the resource loads (inline images are one text line tall).
    if (this.height) return Math.max(30, this.height);
    return this.block ? 48 : 30;
  }

  eq(other) {
    return (
      other instanceof ImageWidget &&
      this.url === other.url &&
      this.alt === other.alt &&
      this.width === other.width &&
      this.height === other.height &&
      this.from === other.from &&
      this.to === other.to &&
      this.block === other.block
    );
  }

  toDOM(view) {
    const root = document.createElement(this.block ? 'div' : 'span');
    root.className = this.block ? 'cm-image-block' : 'cm-image-inline';
    root.tabIndex = -1;

    const wrap = document.createElement('span');
    wrap.className = 'image-wrapper';

    const img = document.createElement('img');
    img.alt = this.alt;
    img.draggable = false;
    if (this.width) img.setAttribute('width', String(this.width));
    if (this.height) img.setAttribute('height', String(this.height));

    // Broken resources must not collapse the line: replace the <img> with a
    // badge that keeps a minimum box, then let the observer re-measure.
    const fail = () => {
      if (root.classList.contains('is-broken')) return;
      root.classList.add('is-broken');
      img.remove();
      const badge = document.createElement('span');
      badge.className = 'cm-image-fallback';
      badge.textContent = this.alt || 'Image failed to load';
      wrap.appendChild(badge);
      view.requestMeasure();
    };
    img.addEventListener('error', fail, { once: true });
    img.addEventListener('load', () => view.requestMeasure(), { once: true });
    img.src = resolveImageUrl(this.url);

    wrap.appendChild(img);
    root.appendChild(wrap);

    root.addEventListener('click', (e) => {
      e.preventDefault();
      const pos = Math.min(view.state.doc.length, this.from + 2);
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: false });
      view.focus();
    });

    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver(() => view.requestMeasure());
      this._resizeObserver.observe(root);
    }
    return root;
  }

  destroy() {
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
  }
}

// Measured line height of the editor, refreshed by `lineHeightProbe` below.
// The height estimate for a table is expressed in source lines, so it tracks
// the editor's font metrics instead of a hardcoded pixel value.
let editorLineHeight = 28;

// In-grid editing state. Cell editing happens in an <input> overlay, so the
// document selection never enters the table range and the widget stays
// rendered. These values live at module scope because they must survive the
// widget rebuild that follows every commit.
let pendingTableCell = null;   // { table, row, col } to focus after a rebuild
let queuedTableCell = null;    // cell clicked while another cell was editing
let activeTableCellEditor = null;
let activeMathEditor = null;   // { item, card, commit, cancel }
let pendingMathOpen = null;    // block `from` to open after a rebuild
let activeTableMenu = null;
let tableMenuCleanup = null;
let activeMathMenu = null;
let mathMenuCleanup = null;

// Horizontal scroll offset per table, restored across widget rebuilds so
// navigating cells does not snap the table back to the left.
const tableScrollPositions = new Map();

// Rebuilds the embed field for UI-only changes (opening a phantom row,
// cancelling an edit) that do not touch the document or the selection.
const tableCellUiEffect = StateEffect.define();
const tableSourceEffect = StateEffect.define();

function tableCellAt(spec, row, col) {
  if (row === -1) return spec.header.cells[col];
  const sourceRow = spec.rows[row];
  return sourceRow ? sourceRow.cells[col] : undefined;
}

function tableCellElement(root, row, col) {
  const tr = row === -1
    ? root.querySelector('thead tr')
    : root.querySelectorAll('tbody tr')[row];
  return tr && tr.children[col] ? tr.children[col] : null;
}

function applyTableCellCommit(view, root, spec, row, col, value, nav, changed) {
  // A commit computed against a table that no longer exists at these offsets
  // (undo, another edit) must not write into unrelated text.
  const fresh = scanEmbeds(view.state).tables.find((table) => table.from === spec.from);
  if (!fresh || fresh.key !== spec.key) return;

  const doc = view.state.doc;
  const changes = [];
  let pending = null;
  let exit = null;
  const hadPending = pendingTableCell !== null;

  // Consume the queued cell exactly once; a stale queue must not jump the
  // caret on some later commit.
  if (queuedTableCell && queuedTableCell.table === spec.from) {
    pending = queuedTableCell;
  }
  queuedTableCell = null;

  if (row === spec.rows.length) {
    // Phantom row: it only exists once it has content, so an empty one is
    // discarded by simply not writing anything.
    if (value !== '') {
      const colCount = Math.max(spec.header.cells.length, col + 1);
      const cells = new Array(colCount).fill('');
      cells[col] = value;
      const insertAt = spec.rows.length
        ? spec.rows[spec.rows.length - 1].lineTo
        : spec.delimiterLineTo;
      changes.push({ from: insertAt, to: insertAt, insert: '\n| ' + cells.join(' | ') + ' |' });
      const grown = { header: spec.header, rows: spec.rows.concat([{ cells }]) };
      const target = nav === 'none' ? null : resolveTableNavigation(grown, spec.rows.length, col, nav);
      if (target === 'exit-below' || target === 'exit-above') {
        exit = resolveTableExit(spec, doc, target);
      } else if (target) {
        pending = { table: spec.from, row: target.row, col: target.col };
      }
    } else if (nav !== 'none') {
      exit = resolveTableExit(spec, doc, 'exit-below');
    }
  } else {
    const sourceCell = tableCellAt(spec, row, col);
    if (sourceCell) {
      if (changed) {
        // Empty cells now span their surrounding spaces; pad the value so the
        // row keeps `| value |` spacing instead of collapsing to `|value|`.
        const insert = sourceCell.text === '' && value !== ''
          ? ' ' + value + ' '
          : value;
        changes.push({ from: sourceCell.from, to: sourceCell.to, insert });
      }
    } else if (row >= 0) {
      // Ragged row: adding a cell rewrites that row in a canonical shape.
      const sourceRow = spec.rows[row];
      const colCount = Math.max(spec.header.cells.length, col + 1);
      const cells = sourceRow.cells.map((cell) => cell.text);
      while (cells.length < colCount) cells.push('');
      cells[col] = value;
      changes.push({
        from: sourceRow.lineFrom,
        to: sourceRow.lineTo,
        insert: '| ' + cells.join(' | ') + ' |',
      });
    }
    if (nav !== 'none') {
      const target = resolveTableNavigation(spec, row, col, nav);
      if (target === 'exit-below' || target === 'exit-above') {
        exit = resolveTableExit(spec, doc, target);
      } else if (target) {
        pending = { table: spec.from, row: target.row, col: target.col };
      }
    }
  }

  if (exit === null && !pending && changes.length === 0 && !hadPending) {
    // Nothing to write and nowhere to go: closing the editor is enough. Not
    // dispatching avoids a pointless widget rebuild (and its scroll jitter).
    pendingTableCell = null;
    return;
  }

  // Moving to an existing cell with no text change needs no document update:
  // move the editor inside the current DOM instead of rebuilding the table.
  if (exit === null && changes.length === 0 && !hadPending && pending &&
      pending.row < spec.rows.length && pending.row >= -1) {
    const targetEl = tableCellElement(root, pending.row, pending.col);
    if (targetEl) {
      pendingTableCell = null;
      startTableCellEditor(view, root, spec, targetEl, pending.row, pending.col);
      return;
    }
  }

  if (exit !== null) {
    pending = null;
    changes.splice(0, changes.length, ...appendTableExitLine(doc, changes, exit));
  }

  // Record the undo caret *before* publishing the pending cell: the
  // selection-only dispatch rebuilds the widget, and a pending queue set first
  // would be consumed by that throwaway build, losing the cell the user
  // clicked (and its editor).
  parkTableCaret(view, spec);
  pendingTableCell = pending;

  const transaction = { effects: tableCellUiEffect.of(null) };
  if (exit !== null) {
    // The exit position was computed against the old document; map it so a
    // ragged-row rewrite (which can change line length) cannot land the caret
    // inside the table text.
    const changeSet = view.state.changes(changes);
    transaction.changes = changeSet;
    transaction.selection = { anchor: changeSet.mapPos(exit.position, 1) };
  } else if (changes.length) {
    transaction.changes = changes;
  }
  view.dispatch(transaction);
  if (exit !== null) view.focus();
}

function startTableCellEditor(view, root, spec, cellEl, row, col, clientX) {
  if (!cellEl || activeTableCellEditor) return;
  const sourceCell = tableCellAt(spec, row, col);
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'cm-table-cell-input';
  input.value = sourceCell ? sourceCell.text : '';
  input.spellcheck = false;
  input.setAttribute('aria-label', 'Table cell');

  cellEl.classList.add('is-editing');
  cellEl.appendChild(input);

  let done = false;
  const closeUi = () => {
    cellEl.classList.remove('is-editing');
    if (input.parentNode) input.parentNode.removeChild(input);
    activeTableCellEditor = null;
  };
  const handle = {
    cellEl,
    commit(nav) {
      if (done) return;
      done = true;
      const value = input.value;
      const original = sourceCell ? sourceCell.text : '';
      closeUi();
      applyTableCellCommit(view, root, spec, row, col, value, nav,
        value !== original || (!sourceCell && value !== ''));
    },
  };
  activeTableCellEditor = handle;

  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Backspace' && e.shiftKey) {
      e.preventDefault();
      if (row >= 0 && spec.rows[row]) {
        const rowSource = spec.rows[row];
        const hasContent = input.value.trim() !== '' ||
          rowSource.cells.some((cell) => cell.text.trim() !== '');
        if (!hasContent || window.confirm('Delete this row?')) {
          done = true;
          closeUi();
          // Move the editor to the row that takes the deleted row's place
          // instead of focusing the document (which would scroll to the
          // unrelated text selection).
          const remaining = spec.rows.length - 1;
          const target = remaining === 0 ? 0 : Math.min(row, remaining - 1);
          pendingTableCell = { table: spec.from, row: target, col };
          tableDeleteRow(view, spec, row);
        }
      }
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      handle.commit(e.shiftKey ? 'up' : 'enter');
    } else if (e.key === 'Tab') {
      e.preventDefault();
      handle.commit(e.shiftKey ? 'prev' : 'next');
    } else if (e.key === 'Escape') {
      e.preventDefault();
      done = true;
      closeUi();
      pendingTableCell = null;
      view.dispatch({ effects: tableCellUiEffect.of(null) });
      view.focus();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      handle.commit('down');
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      handle.commit('up');
    } else if (e.key === 'ArrowLeft' && input.selectionStart === 0 && input.selectionEnd === 0) {
      e.preventDefault();
      // At the table's edge stay in the cell instead of closing the editor and
      // handing the key to the document (which caused cursor loss + scrolling).
      if (resolveTableNavigation(spec, row, col, 'left')) handle.commit('left');
    } else if (e.key === 'ArrowRight' &&
               input.selectionStart === input.value.length &&
               input.selectionEnd === input.value.length) {
      e.preventDefault();
      if (resolveTableNavigation(spec, row, col, 'right')) handle.commit('right');
    }
  });
  input.addEventListener('blur', () => { if (!done) handle.commit('none'); });

  requestAnimationFrame(() => {
    if (!input.isConnected) return;
    input.focus({ preventScroll: true });
    const length = input.value.length;
    let caret = length;
    // Park the caret near the click instead of always at the end.
    if (typeof clientX === 'number') {
      const rect = cellEl.getBoundingClientRect();
      const gutter = 14;
      const usable = Math.max(1, rect.width - gutter * 2);
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left - gutter) / usable));
      caret = Math.round(ratio * length);
    }
    try { input.setSelectionRange(caret, caret); } catch (err) { /* older engines */ }
  });
}

function revealTableSource(view, spec) {
  pendingTableCell = null;
  requestAnimationFrame(() => {
    const fresh = scanEmbeds(view.state).tables.find(
      (table) => table.from === spec.from && table.key === spec.key,
    );
    if (!fresh) return;
    view.dispatch({
      selection: { anchor: Math.min(view.state.doc.length, fresh.from + 2) },
      effects: tableSourceEffect.of(fresh.from),
    });
    view.focus();
  });
}

/**
 * GFM table rendered as one block widget for the whole contiguous table.
 * Cells are edited through an input overlay; the widget itself stays rendered
 * because the document selection never enters the table range.
 * The DOM is built node-by-node (no innerHTML) so cell content cannot inject
 * markup.
 */
function tableRowText(cells) {
  return '| ' + cells.join(' | ') + ' |';
}

function tableNormalizedCells(spec, row) {
  const colCount = Math.max(1, spec.header.cells.length);
  const source = row === -1 ? spec.header.cells : (spec.rows[row] ? spec.rows[row].cells : []);
  const cells = source.map((cell) => cell.text);
  while (cells.length < colCount) cells.push('');
  return cells;
}

/**
 * Re-scan and confirm the table a menu was opened on is still byte-identical.
 * A captured spec holds character offsets; if the document changes while the
 * menu is open (undo, typing elsewhere) those offsets point into the wrong
 * text and a rewrite would corrupt neighbouring lines.
 */
function resolveTableSpec(view, spec) {
  const fresh = scanEmbeds(view.state).tables.find((table) => table.from === spec.from);
  return fresh && fresh.key === spec.key ? fresh : null;
}

/**
 * Nearest caret position outside a replaced range, so focusing the editor
 * never un-conceals the construct and never lands inside it.
 */
function caretAnchorOutside(doc, from, to) {
  if (from > 0) return doc.lineAt(from - 1).from;
  if (to < doc.length) return doc.lineAt(Math.min(doc.length, to + 1)).from;
  return 0;
}

function parkCaretOutside(view, from, to) {
  const anchor = caretAnchorOutside(view.state.doc, from, to);
  const main = view.state.selection.main;
  if (main.empty && main.head === anchor) return;
  view.dispatch({ selection: { anchor }, scrollIntoView: false });
}

/** Focus the editor without scrolling to a caret that may be far away. */
function focusEditorWithoutScroll(view) {
  const scroller = view.scrollDOM;
  const top = scroller.scrollTop;
  if (document.activeElement !== view.contentDOM) {
    view.contentDOM.focus({ preventScroll: true });
  }
  scroller.scrollTop = top;
}

function tableCaretAnchor(doc, spec) {
  return caretAnchorOutside(doc, spec.from, spec.to);
}

/**
 * Move the caret next to the table *before* an edit, in its own selection-only
 * transaction. CodeMirror's history restores the selection recorded before a
 * change, so a caret set inside the change transaction is ignored on undo —
 * which is why undo used to jump to whatever stale position (usually 0) the
 * document selection had. Selection-only transactions are not undo steps.
 */
function parkTableCaret(view, spec) {
  const anchor = tableCaretAnchor(view.state.doc, spec);
  const main = view.state.selection.main;
  if (main.empty && main.head === anchor) return;
  view.dispatch({ selection: { anchor }, scrollIntoView: false });
}

/** Reject out-of-range or overlapping edit sets before CM6 sees them. */
function dispatchTableChanges(view, spec, changes) {
  const length = view.state.doc.length;
  const sorted = changes.slice().sort((a, b) => a.from - b.from);
  let lastTo = -1;
  for (const change of sorted) {
    if (change.from < 0 || change.to > length || change.from > change.to) return;
    if (change.from < lastTo) return;
    lastTo = Math.max(lastTo, change.to);
  }

  parkTableCaret(view, spec);
  const scroller = view.scrollDOM;
  const scrollTop = scroller.scrollTop;
  view.dispatch({
    changes: view.state.changes(sorted),
    scrollIntoView: false,
    userEvent: 'input.table',
  });
  // Put focus back without letting the browser scroll to the new caret.
  if (!view.hasFocus) view.contentDOM.focus({ preventScroll: true });
  scroller.scrollTop = scrollTop;
}

function tableInsertRow(view, spec, row, below) {
  const colCount = Math.max(1, spec.header.cells.length);
  const text = tableRowText(new Array(colCount).fill(''));
  let position;
  if (row === -1) {
    position = spec.delimiter.lineTo;    // header context: first data row
  } else {
    position = below ? spec.rows[row].lineTo : spec.rows[row].lineFrom;
  }
  const insert = (row === -1 || below) ? '\n' + text : text + '\n';
  dispatchTableChanges(view, spec, [{ from: position, to: position, insert }]);
}

function tableDeleteRow(view, spec, row) {
  if (row < 0 || !spec.rows[row]) return;
  const line = spec.rows[row];
  const from = row === 0 ? spec.delimiter.lineTo : line.lineFrom - 1;
  dispatchTableChanges(view, spec, [{ from, to: line.lineTo }]);
}

function tableMutateColumns(view, spec, col, mode) {
  const colCount = Math.max(1, spec.header.cells.length);
  if (mode === 'delete' && colCount <= 1) return;

  const transform = (cells, isDelimiter) => {
    const list = cells.slice();
    if (mode === 'delete') {
      list.splice(col, 1);
    } else {
      const at = mode === 'insert-left' ? col : col + 1;
      list.splice(at, 0, isDelimiter ? '---' : '');
    }
    return tableRowText(list);
  };

  const changes = [
    {
      from: spec.header.lineFrom,
      to: spec.header.lineTo,
      insert: transform(tableNormalizedCells(spec, -1), false),
    },
    {
      from: spec.delimiter.lineFrom,
      to: spec.delimiter.lineTo,
      insert: transform(spec.delimiter.cells.map((cell) => cell.text), true),
    },
  ];
  spec.rows.forEach((rowSource, index) => {
    changes.push({
      from: rowSource.lineFrom,
      to: rowSource.lineTo,
      insert: transform(tableNormalizedCells(spec, index), false),
    });
  });
  dispatchTableChanges(view, spec, changes);
}

function tableSetColumnAlignment(view, spec, col, alignment) {
  const token = alignment === 'center' ? ':---:' : alignment === 'right' ? '---:' : ':---';
  const cells = spec.delimiter.cells.map((cell) => cell.text);
  while (cells.length <= col) cells.push('---');
  cells[col] = token;
  dispatchTableChanges(view, spec, [{
    from: spec.delimiter.lineFrom,
    to: spec.delimiter.lineTo,
    insert: tableRowText(cells),
  }]);
}

function closeTableMenu() {
  if (activeTableMenu) {
    activeTableMenu.remove();
    activeTableMenu = null;
  }
  if (tableMenuCleanup) {
    tableMenuCleanup();
    tableMenuCleanup = null;
  }
}

// An open menu holds character offsets from the document at open time. Any
// document change (undo, typing, another edit) invalidates them, so the menu
// must disappear rather than act on stale positions.
const tableMenuDismiss = EditorView.updateListener.of((update) => {
  if (update.docChanged) {
    closeTableMenu();
    closeMathMenu();
  }
});

function closeMathMenu() {
  if (activeMathMenu) { activeMathMenu.remove(); activeMathMenu = null; }
  if (mathMenuCleanup) { mathMenuCleanup(); mathMenuCleanup = null; }
}

/** Context menu for a rendered equation: raw source access and copy. */
function openMathMenu(view, item, x, y) {
  closeTableMenu();
  closeMathMenu();
  const menu = document.createElement('div');
  menu.className = 'cm-context-menu menu-section';

  const add = (label, action) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('mousedown', (e) => e.preventDefault());
    button.addEventListener('click', () => { closeMathMenu(); action(); });
    menu.appendChild(button);
  };

  add('Edit source', () => {
    const offset = item.kind === 'block' ? 2 : 1;
    view.dispatch({
      selection: { anchor: Math.min(view.state.doc.length, item.from + offset) },
      scrollIntoView: false,
    });
    view.focus();
  });
  add('Copy TeX', () => { copyToClipboard(item.tex.trim()); });

  menu.style.visibility = 'hidden';
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8)) + 'px';
  menu.style.top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8)) + 'px';
  menu.style.visibility = '';
  activeMathMenu = menu;

  const onPointerDown = (event) => { if (!menu.contains(event.target)) closeMathMenu(); };
  const onKeyDown = (event) => {
    if (event.key === 'Escape') { event.preventDefault(); closeMathMenu(); }
  };
  const onDismiss = () => closeMathMenu();
  document.addEventListener('mousedown', onPointerDown, true);
  document.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('scroll', onDismiss, true);
  window.addEventListener('resize', onDismiss);
  window.addEventListener('blur', onDismiss);
  mathMenuCleanup = () => {
    document.removeEventListener('mousedown', onPointerDown, true);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('scroll', onDismiss, true);
    window.removeEventListener('resize', onDismiss);
    window.removeEventListener('blur', onDismiss);
  };
}

function openTableMenu(view, spec, row, col, x, y) {
  closeTableMenu();
  closeMathMenu();
  const menu = document.createElement('div');
  menu.className = 'cm-context-menu menu-section';

  const add = (label, action, options) => {
    const opts = options || {};
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    if (opts.shortcut) {
      const hint = document.createElement('span');
      hint.className = 'shortcut';
      hint.textContent = opts.shortcut;
      button.appendChild(hint);
    }
    if (opts.disabled) button.disabled = true;
    else {
      // Keep focus in the editor: focusing the menu button would blur the
      // contenteditable, and any later view.focus() would scroll the document
      // back to wherever the (unrelated) text selection still is.
      button.addEventListener('mousedown', (e) => e.preventDefault());
      button.addEventListener('click', () => {
        closeTableMenu();
        // Re-scan: if the document changed while the menu was open (undo, typing),
        // the captured offsets are stale and applying them would corrupt the text.
        const fresh = resolveTableSpec(view, spec);
        if (!fresh) return;
        action(fresh);
      });
    }
    menu.appendChild(button);
  };
  const divider = () => {
    const el = document.createElement('div');
    el.className = 'menu-divider';
    menu.appendChild(el);
  };

  add('Insert row above', (s) => tableInsertRow(view, s, row, false));
  add('Insert row below', (s) => tableInsertRow(view, s, row, true));
  add('Insert column left', (s) => tableMutateColumns(view, s, col, 'insert-left'));
  add('Insert column right', (s) => tableMutateColumns(view, s, col, 'insert-right'));
  divider();
  add('Delete row', (s) => tableDeleteRow(view, s, row),
    { disabled: row < 0, shortcut: 'Shift+Backspace' });
  add('Delete column', (s) => tableMutateColumns(view, s, col, 'delete'),
    { disabled: Math.max(1, spec.header.cells.length) <= 1 });
  divider();
  const current = spec.alignments[col] || 'left';
  add('Align left', (s) => tableSetColumnAlignment(view, s, col, 'left'),
    { disabled: current === 'left' });
  add('Align center', (s) => tableSetColumnAlignment(view, s, col, 'center'),
    { disabled: current === 'center' });
  add('Align right', (s) => tableSetColumnAlignment(view, s, col, 'right'),
    { disabled: current === 'right' });
  divider();
  add('Copy table', (s) => { copyToClipboard(s.key); });
  add('Edit source', (s) => revealTableSource(view, s));

  menu.style.visibility = 'hidden';
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8)) + 'px';
  menu.style.top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8)) + 'px';
  menu.style.visibility = '';
  activeTableMenu = menu;

  const onPointerDown = (event) => {
    if (!menu.contains(event.target)) closeTableMenu();
  };
  const onKeyDown = (event) => {
    if (event.key === 'Escape') { event.preventDefault(); closeTableMenu(); }
  };
  const onDismiss = () => closeTableMenu();
  document.addEventListener('mousedown', onPointerDown, true);
  document.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('scroll', onDismiss, true);
  window.addEventListener('resize', onDismiss);
  window.addEventListener('blur', onDismiss);
  tableMenuCleanup = () => {
    document.removeEventListener('mousedown', onPointerDown, true);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('scroll', onDismiss, true);
    window.removeEventListener('resize', onDismiss);
    window.removeEventListener('blur', onDismiss);
  };
}

class TableBlockWidget extends WidgetType {
  constructor(spec, uiKey) {
    super();
    this.spec = spec;
    this.uiKey = uiKey;
    this._resizeObserver = null;
    this._root = null;
  }

  get estimatedHeight() {
    return Math.max(48, this.spec.lineStarts.length * (editorLineHeight || 28));
  }

  eq(other) {
    // `key` covers the raw source, `uiKey` covers phantom/editor state: equal
    // both means the rendered table would be identical, so the DOM is reused.
    return other instanceof TableBlockWidget &&
      this.spec.from === other.spec.from &&
      this.spec.key === other.spec.key &&
      this.uiKey === other.uiKey;
  }

  toDOM(view) {
    const spec = this.spec;
    const root = document.createElement('div');
    root.className = 'cm-embed-block cm-table-widget';
    root.tabIndex = -1;
    this._root = root;

    const table = document.createElement('table');
    table.className = 'fm-table';
    const colCount = Math.max(1, spec.header.cells.length);

    const buildCell = (tag, index, text) => {
      const cellEl = document.createElement(tag);
      cellEl.style.textAlign = spec.alignments[index] || 'left';
      const inner = document.createElement('div');
      inner.className = 'fm-cell';
      appendInlineMarkdown(inner, text);
      cellEl.appendChild(inner);
      return cellEl;
    };

    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (let i = 0; i < colCount; i++) {
      const cell = spec.header.cells[i];
      headRow.appendChild(buildCell('th', i, cell ? cell.text : ''));
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const sourceRow of spec.rows) {
      const tr = document.createElement('tr');
      for (let i = 0; i < colCount; i++) {
        const cell = sourceRow.cells[i];
        tr.appendChild(buildCell('td', i, cell ? cell.text : ''));
      }
      tbody.appendChild(tr);
    }
    const pending = pendingTableCell;
    if (pending && pending.table === spec.from && pending.row === spec.rows.length) {
      const tr = document.createElement('tr');
      tr.className = 'cm-table-phantom';
      for (let i = 0; i < colCount; i++) tr.appendChild(buildCell('td', i, ''));
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);

    // The scroll container is a separate element: paint containment on the
    // widget root clips descendants, so the scroller (and its scrollbar) must
    // live inside that clip to stay visible.
    const scroller = document.createElement('div');
    scroller.className = 'cm-table-scroll';
    scroller.appendChild(table);
    root.appendChild(scroller);

    const savedScroll = tableScrollPositions.get(spec.from) || 0;
    if (savedScroll) scroller.scrollLeft = savedScroll;
    scroller.addEventListener('scroll', () => {
      tableScrollPositions.set(spec.from, scroller.scrollLeft);
    }, { passive: true });

    root.addEventListener('mousedown', (e) => {
      const target = e.target;
      const cellEl = target && target.closest ? target.closest('td,th') : null;
      if (!cellEl || (target.closest && target.closest('input'))) return;
      e.preventDefault();
      const row = cellEl.parentElement.rowIndex - 1;   // header row -> -1
      const col = cellEl.cellIndex;
      if (activeTableCellEditor) {
        if (activeTableCellEditor.cellEl === cellEl) return;
        queuedTableCell = { table: spec.from, row, col };
        activeTableCellEditor.commit('none');
        return;
      }
      startTableCellEditor(view, root, spec, cellEl, row, col, e.clientX);
    });

    // Double-clicking the table's padding is the escape hatch to raw source.
    root.addEventListener('dblclick', (e) => {
      const target = e.target;
      if (target && target.closest && target.closest('td,th')) return;
      revealTableSource(view, spec);
    });

    root.addEventListener('contextmenu', (e) => {
      const target = e.target;
      const cellEl = target && target.closest ? target.closest('td,th') : null;
      if (!cellEl) return;
      e.preventDefault();
      const row = cellEl.parentElement.rowIndex - 1;
      const col = cellEl.cellIndex;
      // Commit any open cell first so the menu operates on current source.
      if (activeTableCellEditor) activeTableCellEditor.commit('none');
      const fresh = scanEmbeds(view.state).tables.find((table) => table.from === spec.from) || spec;
      // A right-click on a phantom row commits it away; clamp to a real row.
      const safeRow = Math.min(row, fresh.rows.length - 1);
      openTableMenu(view, fresh, safeRow, col, e.clientX, e.clientY);
    });

    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver(() => view.requestMeasure());
      this._resizeObserver.observe(root);
    }

    const reopen = pendingTableCell;
    if (reopen && reopen.table === spec.from) {
      requestAnimationFrame(() => {
        // A newer build superseded this one; it owns the queue now, so leave
        // `pendingTableCell` intact for it instead of clearing it here.
        if (!root.isConnected) return;
        if (pendingTableCell !== reopen) return;
        const targetRow = reopen.row === -1
          ? root.querySelector('thead tr')
          : root.querySelectorAll('tbody tr')[reopen.row];
        const cellEl = targetRow ? targetRow.children[reopen.col] : null;
        if (!cellEl) return;
        pendingTableCell = null;
        startTableCellEditor(view, root, spec, cellEl, reopen.row, reopen.col);
      });
    }
    return root;
  }

  destroy() {
    closeTableMenu();
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    if (this._root && activeTableCellEditor &&
        this._root.contains(activeTableCellEditor.cellEl)) {
      activeTableCellEditor = null;
      pendingTableCell = null;
    }
  }
}

const lineHeightProbe = ViewPlugin.fromClass(class {
  constructor(view) { editorLineHeight = view.defaultLineHeight || 28; }
  update(update) { editorLineHeight = update.view.defaultLineHeight || 28; }
});

function renderMathHtml(tex, displayMode) {
  try {
    return katex.renderToString(tex, {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
    });
  } catch (err) {
    return null;
  }
}

/**
 * Single-dollar spans on one line. Double-dollar runs are left to the block
 * detector, and escaped `\$` is skipped.
 */
function scanInlineMath(text) {
  const spans = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\\') { i += 2; continue; }
    if (text[i] !== '$') { i++; continue; }
    let run = 0;
    while (text[i + run] === '$') run++;
    if (run >= 2) { i += run; continue; }

    let j = i + 1;
    let closed = -1;
    while (j < text.length) {
      if (text[j] === '\\') { j += 2; continue; }
      if (text[j] === '$') {
        let closeRun = 0;
        while (text[j + closeRun] === '$') closeRun++;
        if (closeRun === 1) { closed = j; break; }
        j += closeRun;
        continue;
      }
      j++;
    }
    if (closed === -1) { i++; continue; }
    spans.push({ start: i, end: closed + 1, tex: text.slice(i + 1, closed) });
    i = closed + 1;
  }
  return spans;
}

class MathInlineWidget extends WidgetType {
  constructor(item) {
    super();
    this.item = item;
  }

  get estimatedHeight() { return 24; }

  eq(other) {
    return other instanceof MathInlineWidget &&
      this.item.tex === other.item.tex &&
      this.item.from === other.item.from &&
      this.item.to === other.item.to;
  }

  toDOM(view) {
    const el = document.createElement('span');
    const html = renderMathHtml(this.item.tex, false);
    el.className = 'cm-math-inline';
    if (!html || html.includes('katex-error')) el.classList.add('cm-math-error');
    if (html) el.innerHTML = html;
    else el.textContent = this.item.tex;
    el.title = this.item.tex;
    el.addEventListener('mousedown', (e) => e.preventDefault());
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openMathMenu(view, this.item, e.clientX, e.clientY);
    });
    el.addEventListener('click', (e) => {
      e.preventDefault();
      view.dispatch({
        selection: { anchor: Math.min(view.state.doc.length, this.item.from + 1) },
        scrollIntoView: false,
      });
      view.focus();
    });
    return el;
  }
}

/**
 * In-place TeX editor for one block equation. The card stays rendered while a
 * textarea overlays it and KaTeX re-renders the draft underneath, so editing
 * never collapses the block into raw source. Commit on Esc-click-away,
 * Cmd/Ctrl+Enter, or blur; one transaction, one undo step.
 */
function openMathEditor(view, card, formula, item) {
  if (activeMathEditor) {
    if (activeMathEditor.item.from === item.from) return;
    // Another block is being edited: let it commit, then reopen on the rebuilt
    // DOM (this card is about to be replaced).
    pendingMathOpen = item.from;
    activeMathEditor.commit();
    return;
  }

  const editor = document.createElement('div');
  editor.className = 'cm-math-editor';

  const area = document.createElement('textarea');
  area.className = 'cm-math-input';
  area.value = item.tex.replace(/^\n+|\n+$/g, '');
  area.spellcheck = false;
  area.rows = Math.max(3, Math.min(14, area.value.split('\n').length + 1));
  area.setAttribute('aria-label', 'TeX source');

  const preview = document.createElement('div');
  preview.className = 'cm-math-preview';

  editor.appendChild(area);
  editor.appendChild(preview);
  card.appendChild(editor);
  card.classList.add('is-editing');
  formula.style.display = 'none';

  const syncPreviewScroll = () => {
    preview.classList.toggle(
      'is-scrollable', preview.scrollWidth > preview.clientWidth + 2);
  };

  const updatePreview = () => {
    const html = renderMathHtml(area.value, true);
    if (!html || html.includes('katex-error')) preview.classList.add('cm-math-error');
    else preview.classList.remove('cm-math-error');
    preview.innerHTML = html || '';
    requestAnimationFrame(syncPreviewScroll);
    area.style.height = 'auto';
    area.style.height = Math.min(360, Math.max(72, area.scrollHeight)) + 'px';
  };
  updatePreview();

  let done = false;
  const closeUi = () => {
    card.classList.remove('is-editing');
    formula.style.display = '';
    if (editor.parentNode) editor.parentNode.removeChild(editor);
    activeMathEditor = null;
  };

  const commit = (focusAfter = true) => {
    if (done) return;
    done = true;
    const tex = area.value.replace(/\s+$/, '');
    closeUi();
    if (tex.trim() === item.tex.trim()) {
      if (focusAfter) focusEditorWithoutScroll(view);
      return;
    }
    // An empty draft means "cancel" rather than an empty `$$` block.
    if (!tex.trim()) {
      if (focusAfter) focusEditorWithoutScroll(view);
      return;
    }
    const text = item.singleLine ? '$$' + tex + '$$' : '$$\n' + tex + '\n$$';
    parkCaretOutside(view, item.lineFrom, item.lineTo);
    view.dispatch({
      changes: { from: item.lineFrom, to: item.lineTo, insert: text },
      userEvent: 'input.math',
    });
    if (focusAfter) focusEditorWithoutScroll(view);
  };

  const cancel = () => {
    if (done) return;
    done = true;
    closeUi();
    focusEditorWithoutScroll(view);
  };

  activeMathEditor = { item, card, commit, cancel };

  area.addEventListener('input', updatePreview);
  area.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      commit();
    }
  });
  area.addEventListener('blur', () => { if (!done) commit(false); });

  requestAnimationFrame(() => {
    if (!area.isConnected) return;
    area.focus({ preventScroll: true });
    const end = area.value.length;
    try { area.setSelectionRange(end, end); } catch (err) { /* older engines */ }
    updatePreview();
  });
}

class MathBlockWidget extends WidgetType {
  constructor(item) {
    super();
    this.item = item;
    this._resizeObserver = null;
    this._root = null;
  }

  get estimatedHeight() {
    return Math.max(72, (this.item.lineCount || 1) * 24);
  }

  eq(other) {
    return other instanceof MathBlockWidget &&
      this.item.tex === other.item.tex &&
      this.item.from === other.item.from &&
      this.item.to === other.item.to;
  }

  toDOM(view) {
    const root = document.createElement('div');
    root.className = 'cm-embed-block cm-math-block';
    this._root = root;

    const card = document.createElement('div');
    card.className = 'cm-math-card';

    const formula = document.createElement('div');
    formula.className = 'cm-math-render';
    const html = renderMathHtml(this.item.tex, true);
    if (!html || html.includes('katex-error')) formula.classList.add('cm-math-error');
    if (html) formula.innerHTML = html;
    else formula.textContent = this.item.tex;

    const copy = document.createElement('span');
    copy.className = 'cm-math-copy';
    copy.textContent = 'TEX';
    copy.title = 'Copy TeX';
    copy.addEventListener('mousedown', (e) => e.preventDefault());
    copy.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      copyToClipboard(this.item.tex.trim()).then((ok) => {
        if (!ok) return;
        copy.textContent = 'Copied';
        copy.classList.add('is-copied');
        setTimeout(() => {
          copy.textContent = 'TEX';
          copy.classList.remove('is-copied');
        }, 1200);
      });
    });

    formula.addEventListener('mousedown', (e) => e.preventDefault());
    formula.addEventListener('click', (e) => {
      e.preventDefault();
      openMathEditor(view, card, formula, this.item);
    });

    card.addEventListener('contextmenu', (e) => {
      // While the overlay is open let the textarea keep its native menu.
      if (activeMathEditor) return;
      e.preventDefault();
      openMathMenu(view, this.item, e.clientX, e.clientY);
    });

    // Wide equations scroll here rather than widening the document.
    const scroller = document.createElement('div');
    scroller.className = 'cm-math-scroll';
    scroller.appendChild(formula);
    card.appendChild(scroller);
    card.appendChild(copy);
    root.appendChild(card);

    // Only enable overflow when the formula really is wider than the card:
    // fractional metrics under centred layout could otherwise paint a
    // scrollbar under formulas that fit.
    const syncScroll = () => {
      scroller.classList.toggle(
        'is-scrollable', scroller.scrollWidth > scroller.clientWidth + 2);
    };
    requestAnimationFrame(syncScroll);
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(syncScroll).catch(() => {});
    }

    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver(() => {
        syncScroll();
        view.requestMeasure();
      });
      this._resizeObserver.observe(root);
    }

    if (pendingMathOpen === this.item.from) {
      pendingMathOpen = null;
      requestAnimationFrame(() => {
        if (!root.isConnected) return;
        openMathEditor(view, card, formula, this.item);
      });
    }
    return root;
  }

  destroy() {
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    if (this._root && activeMathEditor && this._root.contains(activeMathEditor.card)) {
      activeMathEditor = null;
      pendingMathOpen = null;
    }
  }
}

/**
 * Scan the document for `> [!TYPE]` blocks, images, GFM tables and math.
 *
 * Document-wide rather than viewport-limited: the field must also know about
 * embeds just outside the viewport so their block height is reserved before
 * they scroll into view (height-map stability). Fenced code is skipped, and a
 * callout or table consumes its own lines so nested content is not rescanned.
 */
function scanEmbeds(state) {
  const doc = state.doc;
  let frontmatter = null;
  const callouts = [];
  const images = [];
  const tables = [];
  const math = [];
  let inFence = false;

  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n);
    const text = line.text;

    // Frontmatter: must start at line 1 with `---`
    if (n === 1 && text.trim() === '---') {
      let closeLine = null;
      for (let k = 2; k <= doc.lines; k++) {
        const nextLine = doc.line(k);
        if (nextLine.text.trim() === '---' || nextLine.text.trim() === '...') {
          closeLine = nextLine;
          break;
        }
      }
      if (closeLine) {
        const fullDoc = doc.toString();
        const extracted = extractFrontmatter(fullDoc);
        if (extracted.hasFrontmatter) {
          frontmatter = {
            ...extracted,
            from: 0,
            to: closeLine.to,
          };
          n = closeLine.number;
          continue;
        }
      } else {
        // Line 1 is `---` without closing fence yet — treat as initial frontmatter block
        frontmatter = {
          hasFrontmatter: true,
          from: 0,
          to: line.to,
          yaml: '',
          data: {},
          entries: [],
          lineCount: 1,
        };
        continue;
      }
    }

    // Fenced code is verbatim: no callouts, no images.
    if (FENCE_RE.test(text)) { inFence = !inFence; continue; }
    if (inFence) continue;

    if (text.indexOf('[!') !== -1) {
      const match = CALLOUT_HEADER_RE.exec(text);
      if (match) {
        const type = match[1].toLowerCase();
        const title = (match[2] || '').trim() || capitalize(type);

        let last = line;
        const body = [];
        let k = n + 1;
        while (k <= doc.lines) {
          const next = doc.line(k);
          if (!CALLOUT_LINE_RE.test(next.text)) break;
          body.push(stripQuotePrefix(next.text));
          last = next;
          k++;
        }

        callouts.push({
          type,
          title,
          bodyText: body.join('\n'),
          lineCount: last.number - line.number + 1,
          from: line.from,
          to: last.to,
        });
        n = last.number;
        continue;   // images inside a callout body are part of the block
      }
    }

    // GFM table: a header row, a delimiter row, then contiguous pipe rows.
    if (text.indexOf('|') !== -1 && n < doc.lines) {
      const delimiter = doc.line(n + 1);
      if (delimiter.text.indexOf('|') !== -1 && TABLE_DELIM_RE.test(delimiter.text)) {
        const alignments = parseTableAlignments(delimiter.text);
        const dataRows = [];
        const lineStarts = [line.from, delimiter.from];
        let last = delimiter;
        let k = n + 2;
        while (k <= doc.lines) {
          const row = doc.line(k);
          if (row.text.indexOf('|') === -1 || row.text.trim() === '') break;
          dataRows.push({
            lineFrom: row.from,
            lineTo: row.to,
            cells: splitTableRowRanges(row.text, row.from),
          });
          lineStarts.push(row.from);
          last = row;
          k++;
        }
        tables.push({
          from: line.from,
          to: last.to,
          key: doc.sliceString(line.from, last.to),
          alignments,
          header: {
            lineFrom: line.from,
            lineTo: line.to,
            cells: splitTableRowRanges(text, line.from),
          },
          rows: dataRows,
          delimiter: {
            lineFrom: delimiter.from,
            lineTo: delimiter.to,
            cells: splitTableRowRanges(delimiter.text, delimiter.from),
          },
          delimiterLineTo: delimiter.to,
          lineStarts,
        });
        n = last.number;
        continue;
      }
    }

    // Display math: a line starting with `$$`, closed by a line ending in `$$`.
    const trimmedLine = text.trim();
    if (trimmedLine.startsWith('$$')) {
      const openIndex = text.indexOf('$$');
      let closeLine = null;
      let tex = null;
      const sameLineRest = text.slice(openIndex + 2);
      if (sameLineRest.trimEnd().endsWith('$$')) {
        closeLine = line;
        tex = text.slice(openIndex + 2, text.lastIndexOf('$$'));
      } else {
        for (let k = n + 1; k <= doc.lines; k++) {
          const candidate = doc.line(k);
          if (candidate.text.trimEnd().endsWith('$$')) {
            closeLine = candidate;
            tex = doc.sliceString(line.from + openIndex + 2, candidate.from + candidate.text.lastIndexOf('$$'));
            break;
          }
        }
      }
      if (closeLine && tex !== null) {
        math.push({
          kind: 'block',
          from: line.from,
          to: closeLine.to,
          lineFrom: line.from,
          lineTo: closeLine.to,
          lineCount: closeLine.number - line.number + 1,
          singleLine: closeLine.number === line.number,
          tex,
        });
        n = closeLine.number;
        continue;
      }
      // Unterminated `$$`: leave the text alone rather than swallowing the doc.
    }

    if (text.indexOf('$') !== -1) {
      for (const span of scanInlineMath(text)) {
        // `$...$` inside an inline-code span is literal text.
        const before = text.slice(0, span.start).replace(/\\`/g, '');
        if (((before.match(/`/g) || []).length & 1) === 1) continue;
        math.push({
          kind: 'inline',
          from: line.from + span.start,
          to: line.from + span.end,
          tex: span.tex,
        });
      }
    }

    if (text.indexOf('![') === -1) continue;

    IMAGE_RE.lastIndex = 0;
    let match;
    while ((match = IMAGE_RE.exec(text)) !== null) {
      // Escaped `!\[` is literal text, not an image.
      if (match.index > 0 && text[match.index - 1] === '\\') continue;

      // `![alt](url)` written inside an inline-code span is documentation, not
      // an image. An odd number of unescaped backticks before the match means
      // the match is inside a span that is still open.
      const before = text.slice(0, match.index).replace(/\\`/g, '');
      if (((before.match(/`/g) || []).length & 1) === 1) continue;

      const from = line.from + match.index;
      const to = from + match[0].length;

      // Alt text may carry an Obsidian size suffix: `alt|300` / `alt|300x200`.
      let alt = match[1];
      let width = null;
      let height = null;
      const pipe = alt.lastIndexOf('|');
      if (pipe !== -1) {
        const dims = /^(\d+)(?:\s*x\s*(\d+))?$/.exec(alt.slice(pipe + 1).trim());
        if (dims) {
          width = Number(dims[1]);
          height = dims[2] ? Number(dims[2]) : null;
          alt = alt.slice(0, pipe);
        }
      }

      // Target may be `<url>` or `url "title"`.
      let url = match[2].trim();
      if (url.startsWith('<') && url.endsWith('>')) {
        url = url.slice(1, -1);
      } else {
        const titled = /^(\S+)\s+["'].*["']$/.exec(url);
        if (titled) url = titled[1];
      }
      if (!url) continue;

      const aloneOnLine =
        text.slice(0, match.index).trim() === '' &&
        text.slice(match.index + match[0].length).trim() === '';

      images.push({
        url,
        alt: alt.trim(),
        width,
        height,
        from,
        to,
        block: aloneOnLine,
        lineFrom: line.from,
        lineTo: line.to,
      });
    }
  }

  // Math and images can nest in each other's source text (`![$x$](url)`,
  // `$![a](b)$`). Only one replacement may own a range, so the image wins for
  // alt text and the inner math span is dropped.
  const keptMath = math.filter((item) =>
    !images.some((image) => item.from < image.to && item.to > image.from));
  const keptImages = images.filter((image) =>
    !keptMath.some((item) => image.from < item.to && image.to > item.from));
  return { frontmatter, callouts, images: keptImages, tables, math: keptMath };
}

// Frontmatter raw YAML toggle effect & field
export const setRawFrontmatterEffect = StateEffect.define();

export const rawFrontmatterField = StateField.define({
  create: () => false,
  update(isRaw, tr) {
    for (const e of tr.effects) {
      if (e.is(setRawFrontmatterEffect)) return e.value;
    }
    // Automatically return to rendered properties when caret leaves frontmatter
    if (isRaw && tr.selection) {
      const { frontmatter } = scanEmbeds(tr.state);
      if (frontmatter && !rangeTouches(tr.state.selection.ranges, frontmatter.from, frontmatter.to)) {
        return false;
      }
    }
    return isRaw;
  },
});

const tableSourceField = StateField.define({
  create: () => null,
  update(tableFrom, tr) {
    for (const effect of tr.effects) {
      if (effect.is(tableSourceEffect)) return effect.value;
    }
    if (tableFrom === null || (!tr.docChanged && !tr.selection)) return tableFrom;

    const mappedFrom = tr.docChanged ? tr.changes.mapPos(tableFrom, -1) : tableFrom;
    const table = scanEmbeds(tr.state).tables.find(item => item.from === mappedFrom);
    const cursor = tr.state.selection.main;
    return table && cursor.empty && cursor.head >= table.from && cursor.head <= table.to
      ? mappedFrom
      : null;
  },
});

function buildEmbedDecos(state, tableSourceFrom = null, embeds = scanEmbeds(state)) {
  const ranges = [];
  const { frontmatter, callouts, images, tables, math } = embeds;
  const selection = state.selection.ranges;

  if (frontmatter) {
    const isRaw = state.field(rawFrontmatterField, false);
    if (!isRaw) {
      ranges.push(Decoration.replace({
        widget: new PropertiesCardWidget({
          ...frontmatter,
          onViewSource: () => {
            if (typeof view !== 'undefined' && view) {
              view.dispatch({
                effects: setRawFrontmatterEffect.of(true),
                selection: { anchor: Math.min(view.state.doc.length, frontmatter.from + 4) },
                scrollIntoView: true,
              });
              view.focus();
            }
          },
        }),
        block: true,
      }).range(frontmatter.from, frontmatter.to));
    }
  }

  for (const block of callouts) {
    // "Don't emit" un-concealment: selection inside the block reveals source.
    if (rangeTouches(selection, block.from, block.to)) continue;
    ranges.push(Decoration.replace({
      widget: new CalloutBlockWidget(
        block.type, block.title, block.bodyText, block.lineCount, block.from, block.to),
      block: true,
    }).range(block.from, block.to));
  }

  for (const table of tables) {
    if (tableSourceFrom === table.from && rangeTouches(selection, table.from, table.to)) continue;
    const pending = pendingTableCell;
    const uiKey = pending && pending.table === table.from
      ? pending.row + ':' + pending.col
      : '';
    ranges.push(Decoration.replace({
      widget: new TableBlockWidget(table, uiKey),
      block: true,
    }).range(table.from, table.to));
  }

  for (const item of math) {
    if (rangeTouches(selection, item.from, item.to)) continue;
    if (item.kind === 'block') {
      ranges.push(Decoration.replace({
        widget: new MathBlockWidget(item),
        block: true,
      }).range(item.lineFrom, item.lineTo));
    } else {
      ranges.push(Decoration.replace({
        widget: new MathInlineWidget(item),
      }).range(item.from, item.to));
    }
  }

  // A queued math edit whose block moved (an earlier edit changed its offset)
  // must not linger and reopen on an unrelated formula later.
  if (pendingMathOpen !== null && !math.some((item) => item.from === pendingMathOpen)) {
    pendingMathOpen = null;
  }

  for (const image of images) {
    if (rangeTouches(selection, image.from, image.to)) continue;
    const widget = new ImageWidget(
      image.url, image.alt, image.width, image.height, image.from, image.to, image.block);
    if (image.block) {
      // Block images must cover whole lines; the widget keeps the image
      // centred while the source line (including trailing spaces) is hidden.
      ranges.push(Decoration.replace({ widget, block: true })
        .range(image.lineFrom, image.lineTo));
    } else {
      ranges.push(Decoration.replace({ widget }).range(image.from, image.to));
    }
  }

  return Decoration.set(ranges, true);
}

const embedField = StateField.define({
  create: (state) => buildEmbedDecos(state),
  update(deco, tr) {
    // Do not conceal or reveal block embeds while a pointer is in flight.
    // Changing replacement ranges in the mousedown transaction can move the
    // line under the pointer and make the first click select the next line.
    if (interaction.pointerDown && tr.selection && !tr.docChanged) return deco;
    if (!tr.docChanged && !tr.selection &&
        !tr.effects.some((effect) =>
          effect.is(tableCellUiEffect) || effect.is(tableSourceEffect) || effect.is(setRawFrontmatterEffect))) {
      return deco;
    }
    return buildEmbedDecos(tr.state, tr.state.field(tableSourceField, false));
  },
  provide: (field) => EditorView.decorations.from(field),
});

/** True when `pos` sits inside a currently rendered embed (callout or image). */
function embedCovers(state, pos) {
  const decos = state.field(embedField, false);
  if (!decos) return false;
  // Probe a one-character interval rather than [pos, pos]: a zero-length
  // query is exclusive at a range's start, so a node sitting exactly on the
  // block's first position would otherwise slip through.
  const to = Math.min(state.doc.length, pos + 1);
  let hit = false;
  decos.between(pos, to, () => { hit = true; return false; });
  return hit;
}

// ── Highlight style — theme-aware via Compartment ─────────────────────────────
const highlightCompartment = new Compartment();

function makeHighlight(isDark, accentColor) {
  const accent = accentColor || (isDark ? '#7cb8f0' : '#3a7bd5');
  const h1   = isDark ? '#f0f0f0' : '#111111';
  const h2   = isDark ? '#ebebeb' : '#1a1a1a';
  const h3   = isDark ? '#e0e0e0' : '#222222';
  const bold = isDark ? '#f0f0f0' : '#111111';
  const quot = isDark ? '#bcbcbc' : '#6b6b5c';
  const sep  = isDark ? '#444'    : '#cccccc';
  const url  = isDark ? '#555'    : '#aaaaaa';
  return syntaxHighlighting(HighlightStyle.define([
    // Heading metrics live on the heading text span, which survives token
    // concealment. Because the span keeps its font-size and line-height
    // whether the `#` marker is shown or hidden, the line box cannot change.
    { tag: t.heading1, fontSize: '2em',   lineHeight: '1.3',  fontWeight: '700', color: h1, textDecoration: 'none' },
    { tag: t.heading2, fontSize: '1.5em', lineHeight: '1.35', fontWeight: '700', color: h2, textDecoration: 'none' },
    { tag: t.heading3, fontSize: '1.2em', lineHeight: '1.4',  fontWeight: '700', color: h3, textDecoration: 'none' },
    { tag: t.strong,   fontWeight: '700', color: bold },
    { tag: t.emphasis, fontStyle: 'italic' },
    { tag: t.strikethrough, textDecoration: 'line-through', opacity: '0.7' },
    { tag: t.monospace, fontFamily: "'Cascadia Code','Fira Code','Consolas',monospace" },
    { tag: t.link, color: accent, textDecoration: 'underline' },
    { tag: t.url,  color: url, fontSize: '0.85em' },
    { tag: t.quote, color: quot, fontStyle: 'italic' },
    { tag: t.keyword,     color: '#c678dd', fontFamily: "'Cascadia Code','Consolas',monospace" },
    { tag: t.string,      color: '#98c379' },
    { tag: t.comment,     color: '#5c6370', fontStyle: 'italic' },
    { tag: t.variableName,color: '#61afef' },
    { tag: t.contentSeparator, color: sep },
  ]));
}

// List markers are *marked*, never replaced. A `-` → `•` widget swap changes
// the glyph's advance width, which reflows wrapped lines and perturbs the
// height map on the active line. Keeping the original character in the flow
// and restyling it with CSS leaves the line box byte-identical.
//
// The mark is emitted on active lines too (only its colour changes): the mark
// also carries the fixed-width marker box that the hanging indent aligns to.
// Dropping it on the active line would change the advance width and shift the
// whole paragraph horizontally — the same jitter class, just triggered by the
// caret instead of by scroll.
const LIST_MARK_DECO = {
  bullet:       Decoration.mark({ class: 'cm-list-mark cm-list-mark-bullet' }),
  bulletActive: Decoration.mark({ class: 'cm-list-mark cm-list-mark-bullet cm-list-mark-active' }),
  number:       Decoration.mark({ class: 'cm-list-mark cm-list-mark-number' }),
  numberActive: Decoration.mark({ class: 'cm-list-mark cm-list-mark-number cm-list-mark-active' }),
};
const MAX_LIST_DEPTH = 4;

/**
 * Nesting depth from the syntax tree, not from the source spaces: a 4-space
 * indent, a 2-space indent and a tab all mean "one level deeper" to the parser,
 * and the parser's notion is the one that matches the rendered structure.
 */
function listItemDepth(node) {
  let depth = 0;
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (cur.name === 'ListItem') depth++;
  }
  return Math.max(0, Math.min(MAX_LIST_DEPTH, depth - 1));
}

const bulletPlugin = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.compute(view); }
  update(update) { updateDecorations(this, update); }

  compute(view) {
    const tree = viewportTree(view);
    const doc = view.state.doc;
    /** line.from -> { lineFrom, markFrom, markTo, indentStart, depth, isTask } */
    const lines = new Map();

    forEachVisibleNode(view, tree, (node) => {
      const name = node.type.name;
      if (embedCovers(view.state, node.from)) return;
      if (name === 'TaskMarker') {
        const info = lines.get(doc.lineAt(node.from).from);
        if (info) info.isTask = true;
        return;
      }
      if (name !== 'ListMark') return;

      const line = doc.lineAt(node.from);
      if (lines.has(line.from)) return;             // first marker on the line wins

      // Indentation beyond any blockquote prefix becomes a depth class; the
      // source spaces themselves are concealed so indentation is pure CSS and
      // wrapped lines can align to a column rather than to raw spaces.
      const quoteEnd = line.from + quotePrefixLength(line.text);
      const depth = listItemDepth(node.node);
      lines.set(line.from, {
        lineFrom: line.from,
        markFrom: node.from,
        markTo: node.to,
        indentStart: quoteEnd,
        depth,
        isTask: false,
      });
    });

    const decos = [];
    for (const info of lines.values()) {
      // Line decoration is unconditional: it carries the hanging indent and is
      // identical on active and inactive lines, so the caret cannot reflow it.
      decos.push(Decoration.line({ class: `cm-list-line cm-list-depth-${info.depth}` })
        .range(info.lineFrom));

      if (info.indentStart < info.markFrom) {
        decos.push(HIDE.range(info.indentStart, info.markFrom));   // source indent
      }

      if (info.isTask) continue;                     // checkbox plugin owns the dash

      // Swallow the gap after the marker so the fixed-width marker box is the
      // only spacing before the item text.
      const gapEnd = skipSpaces(doc, info.markTo);
      if (gapEnd > info.markTo) decos.push(HIDE.range(info.markTo, gapEnd));

      const marker = doc.sliceString(info.markFrom, info.markTo);
      const isBullet = marker === '-' || marker === '*' || marker === '+';
      const sel = view.state.selection.main;
      const active = view.hasFocus && sel.empty && (sel.from >= info.markFrom && sel.to <= info.markTo + 1);
      const key = (isBullet ? 'bullet' : 'number') + (active ? 'Active' : '');
      decos.push(LIST_MARK_DECO[key].range(info.markFrom, info.markTo));
    }
    return Decoration.set(decos, true);
  }
}, { decorations: v => v.decorations });

// ── Checkbox widget ───────────────────────────────────────────────────────────
// The only remaining WidgetType. It is inline, fixed-size and reports
// `estimatedHeight = 0`, so CodeMirror excludes it from height estimation
// (`heightRelevant` requires an estimate >= 5px) while still measuring it.
class CheckboxWidget extends WidgetType {
  constructor(checked, from) { super(); this.checked = checked; this.from = from; }

  // `from` participates in equality: the DOM handler closes over this offset,
  // so a widget moved by an edit must be rebuilt rather than silently reused.
  eq(other) { return other.checked === this.checked && other.from === this.from; }

  get estimatedHeight() { return 0; }

  toDOM(view) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = this.checked;
    box.className = 'cm-checkbox';
    box.addEventListener('mousedown', e => {
      e.preventDefault();
      const pos = this.from;
      const text = view.state.doc.sliceString(pos, pos + 3);
      const replacement = text === '[ ]' ? '[x]' : '[ ]';
      view.dispatch({ changes: { from: pos, to: pos + 3, insert: replacement } });
    });
    // Apply current accent color via CSS variable (already set on :root)
    box.style.setProperty('--cb-accent', 'var(--accent)');
    return box;
  }
  ignoreEvent() { return false; }
}

const checkboxPlugin = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.compute(view); }
  update(update) { updateDecorations(this, update); }

  compute(view) {
    const tree = viewportTree(view);
    const doc = view.state.doc;
    const listMarks = new Map();   // line number -> ListMark range
    const tasks = [];

    forEachVisibleNode(view, tree, (node) => {
      const name = node.type.name;
      // A rendered callout replaces these lines wholesale; decorating inside a
      // block replacement would overlap it.
      if (embedCovers(view.state, node.from)) return;
      if (name === 'ListMark') {
        listMarks.set(doc.lineAt(node.from).number, { from: node.from, to: node.to });
      } else if (name === 'TaskMarker') {
        const text = doc.sliceString(node.from, node.to);
        tasks.push({
          from: node.from,
          to: node.to,
          checked: text.toLowerCase() === '[x]',
          line: doc.lineAt(node.from).number,
        });
      }
    });

    const decos = [];
    const sel = view.state.selection.main;
    for (const t of tasks) {
      // Keep checkbox clickable while editing the task line; only reveal raw [ ]
      // if the caret is literally placed between/around the brackets.
      const bracketsActive = view.hasFocus && sel.empty && (sel.from >= t.from && sel.to <= t.to);
      const listMark = listMarks.get(t.line);
      const dashActive = listMark && view.hasFocus && sel.empty && (sel.from >= listMark.from && sel.to <= listMark.to);

      // Conceal the dash *and* the gap after it unless the caret is directly on the dash
      if (listMark && !dashActive) {
        decos.push(HIDE.range(listMark.from, skipSpaces(doc, listMark.to)));
      }

      if (bracketsActive) continue;

      decos.push(Decoration.replace({ widget: new CheckboxWidget(t.checked, t.from) })
        .range(t.from, t.to));
    }
    return Decoration.set(decos, true);
  }
}, { decorations: v => v.decorations });

// ── Note linking — [[filename]] ───────────────────────────────────────────────
const noteLinkMark = Decoration.mark({ class: 'cm-note-link' });

const noteLinkPlugin = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.compute(view); }
  update(update) { updateDecorations(this, update); }

  compute(view) {
    const decos = [];
    const doc = view.state.doc;
    const re = /\[\[([^\]\n]+)\]\]/g;

    for (const { from, to } of view.visibleRanges) {
      const text = doc.sliceString(from, to);
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text)) !== null) {
        const start = from + m.index;
        const end = start + m[0].length;
        if (embedCovers(view.state, start)) continue;
        // Only reveal raw [[...]] syntax when the caret is directly inside the link
        if (inlineIsActive(view, start, end)) continue;
        decos.push(HIDE.range(start, start + 2));
        decos.push(noteLinkMark.range(start + 2, end - 2));
        decos.push(HIDE.range(end - 2, end));
      }
    }
    return Decoration.set(decos, true);
  }
}, { decorations: v => v.decorations });

async function handleNoteLinkClick(e, view) {
  if (!e.ctrlKey) return false;
  const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
  if (pos == null) return false;
  const text = view.state.doc.toString();
  const before = text.lastIndexOf('[[', pos);
  if (before === -1) return false;
  const after = text.indexOf(']]', before);
  if (after === -1 || pos > after + 2) return false;
  if (text.slice(before, after).includes('\n')) return false;
  const name = text.slice(before + 2, after).trim();
  if (!name) return false;
  e.preventDefault();
  const target = name.endsWith('.md') ? name : name + '.md';
  const result = await window.fileAPI.openPath(target);
  if (!result.canceled) {
    openFilePath(result.filePath, result.content);
    view.focus();
    return true;
  }
  // File not found — offer to create
  const shouldCreate = await showConfirm(`"${target}" doesn't exist. Create it?`, 'Create');
  if (!shouldCreate) return true;
  const created = await window.fileAPI.createAndOpen(target);
  if (!created.canceled) {
    openFilePath(created.filePath, '');
    view.focus();
  }
  return true;
}

function handleMarkdownLinkClick(e, view) {
  if (!e.ctrlKey) return false;
  const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
  if (pos == null) return false;

  const doc = view.state.doc;
  const tree = syntaxTree(view.state);
  let url = null;

  if (tree) {
    let node = tree.resolveInner(pos, 1);
    while (node) {
      if (node.name === 'Link' || node.name === 'Autolink') {
        if (node.name === 'Autolink') {
          url = doc.sliceString(node.from, node.to).replace(/^<|>$/g, '').trim();
        } else {
          const urlNode = node.getChild('URL');
          if (urlNode) {
            url = doc.sliceString(urlNode.from, urlNode.to).trim();
          } else {
            const raw = doc.sliceString(node.from, node.to);
            const m = raw.match(/\((https?:\/\/[^\s)]+)\)/);
            if (m) url = m[1].trim();
          }
        }
        break;
      }
      node = node.parent;
    }
  }

  // Fallback: search line text around pos
  if (!url) {
    const line = doc.lineAt(pos);
    const lineOffset = pos - line.from;
    const linkRe = /\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)|<(https?:\/\/[^\s>]+)>/g;
    let match;
    while ((match = linkRe.exec(line.text)) !== null) {
      const matchStart = match.index;
      const matchEnd = match.index + match[0].length;
      if (lineOffset >= matchStart && lineOffset <= matchEnd) {
        url = match[2] || match[3];
        break;
      }
    }
  }

  if (url) {
    e.preventDefault();
    e.stopPropagation();
    if (window.shellAPI?.openExternal) {
      window.shellAPI.openExternal(url);
    } else if (typeof window !== 'undefined' && window.open) {
      window.open(url, '_blank');
    }
    return true;
  }
  return false;
}

// ── Syntax concealment ────────────────────────────────────────────────────────
// Empty replace decorations only — no widget, no DOM node, no font-size:0.
// Block-ish constructs (headings, quotes) reveal per line; inline constructs
// reveal when the selection intersects the enclosing node, which is the same
// granularity Obsidian uses.
const INLINE_MARKS = new Set([
  'HeaderMark', 'EmphasisMark', 'StrikethroughMark',
  'LinkMark', 'URL', 'CodeMark', 'QuoteMark',
]);

/**
 * Line framing for one fenced code block, plus fence concealment.
 *
 * All framing lives on `Decoration.line` classes that are emitted in *both*
 * states — only the fence text is hidden when the block is inactive — so
 * revealing the fences cannot change any line's box.
 */
// Transient "copied" state for the language pill. Kept outside the widget so
// it survives decoration rebuilds and can expire on a timer.
let copiedBadge = { key: -1, until: 0 };

async function copyToClipboard(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (err) { /* fall back to execCommand */ }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch (err) {
    return false;
  }
}

/**
 * Language pill for a fenced block. A widget rather than a CSS pseudo-element,
 * because it must receive clicks (copy the snippet). It is absolutely
 * positioned and reports `estimatedHeight = 0`, so it adds no layout at all.
 */
class LangBadgeWidget extends WidgetType {
  constructor(lang, key, contentFrom, contentTo, copied) {
    super();
    this.lang = lang;
    this.key = key;
    this.contentFrom = contentFrom;
    this.contentTo = contentTo;
    this.copied = copied;
  }

  get estimatedHeight() { return 0; }

  eq(other) {
    return other instanceof LangBadgeWidget &&
      this.lang === other.lang &&
      this.key === other.key &&
      this.contentFrom === other.contentFrom &&
      this.contentTo === other.contentTo &&
      this.copied === other.copied;
  }

  toDOM(view) {
    const el = document.createElement('span');
    el.className = this.copied ? 'cm-lang-badge is-copied' : 'cm-lang-badge';
    el.textContent = this.copied ? 'Copied' : this.lang;
    el.title = 'Copy code';
    el.setAttribute('role', 'button');

    // Never let the click move the caret or start a text selection.
    el.addEventListener('mousedown', (e) => e.preventDefault());
    el.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const code = view.state.doc.sliceString(this.contentFrom, this.contentTo)
        .replace(/\n$/, '');
      copyToClipboard(code).then((ok) => {
        if (!ok) return;
        copiedBadge = { key: this.key, until: Date.now() + 1400 };
        el.textContent = 'Copied';
        el.classList.add('is-copied');
        setTimeout(() => {
          copiedBadge = { key: -1, until: 0 };
          if (view.dom.isConnected) view.dispatch({ effects: refreshEffect.of(null) });
        }, 1400);
      });
    });
    return el;
  }

  ignoreEvent() { return true; }
}

function addCodeBlockDecorations(view, node, decos) {
  const doc = view.state.doc;
  const startLine = doc.lineAt(node.from);
  const endLine = doc.lineAt(Math.min(node.to, doc.length));
  if (endLine.number < startLine.number) return;

  const isActive = rangeTouches(view.state.selection.ranges, node.from, node.to);

  // Language lives in the tree (works for backticks, tildes and indentation).
  const infoNode = typeof node.getChild === 'function' ? node.getChild('CodeInfo') : null;
  const lang = infoNode ? doc.sliceString(infoNode.from, infoNode.to).trim().split(/\s+/)[0] : '';

  const first = node.firstChild;
  const last = node.lastChild;
  // Compare positions, not node identity: SyntaxNode getters may hand back
  // fresh wrapper objects, and an unterminated fence has only the opening mark.
  // A single-line block cannot have a separate closing fence to hide.
  const closing = last && last.name === 'CodeMark' &&
    endLine.number > startLine.number &&
    (!first || last.from > first.from) ? last : null;

  // Code body, used by the badge's copy action.
  const contentFrom = Math.min(doc.length, startLine.to + 1);
  const contentTo = closing ? closing.from : endLine.to;
  const copied = copiedBadge.key === node.from && copiedBadge.until > Date.now();

  for (let n = startLine.number; n <= endLine.number; n++) {
    const line = doc.line(n);
    if (!lineIsVisible(view, line.from, line.to)) continue;
    let cls = 'cm-codeblock-line';
    if (n === startLine.number) cls += ' cm-codeblock-begin';
    if (n === endLine.number) cls += ' cm-codeblock-end';
    decos.push(Decoration.line({ class: cls }).range(line.from));

    if (n === startLine.number && !isActive && lang) {
      decos.push(Decoration.widget({
        widget: new LangBadgeWidget(lang, node.from, contentFrom, contentTo, copied),
        side: 1,
      }).range(line.to));
    }
  }

  if (isActive) return;

  // Conceal the fence tokens themselves (not the whole line), so a fenced
  // block inside a blockquote keeps its `>` prefix.
  if (first && first.name === 'CodeMark') {
    decos.push(HIDE.range(first.from, startLine.to));
  }
  // Only hide a closing fence when one exists; an unterminated block ends on
  // its last code line, which must stay visible.
  if (closing) {
    decos.push(HIDE.range(closing.from, endLine.to));
  }
}

function isFrontmatterDelimiter(state, pos) {
  const doc = state.doc;
  if (doc.lines < 2) return false;
  const line = doc.lineAt(pos);
  const trimmed = line.text.trim();
  if (trimmed !== '---' && trimmed !== '...') return false;

  if (line.number === 1) {
    for (let k = 2; k <= doc.lines; k++) {
      const next = doc.line(k).text.trim();
      if (next === '---' || next === '...') return true;
    }
    return false;
  }

  if (doc.line(1).text.trim() === '---') {
    for (let k = 2; k <= doc.lines; k++) {
      const next = doc.line(k).text.trim();
      if (next === '---' || next === '...') {
        return k === line.number;
      }
    }
  }
  return false;
}

const activeSyntaxPlugin = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.compute(view); }
  update(update) { updateDecorations(this, update); }

  compute(view) {
    const tree = viewportTree(view);
    const doc = view.state.doc;
    const decos = [];
    const quotedLines = new Set();
    const codeBlocks = new Set();

    // Footnote references: `[^1]` renders as a superscript marker, and the raw
    // syntax comes back on the active line like other block-ish constructs.
    const footnoteRanges = [];
    const insideFence = (pos) => {
      let node = tree.resolveInner(pos, 1);
      while (node) {
        if (node.name === 'FencedCode') return true;
        node = node.parent;
      }
      return false;
    };
    {
      const ranges = view.visibleRanges.length
        ? view.visibleRanges
        : [{ from: 0, to: doc.length }];
      for (const range of ranges) {
        let line = doc.lineAt(range.from);
        const lastLine = doc.lineAt(Math.min(range.to, doc.length));
        while (true) {
          if (!lineIsActive(view, line.from)) {
            FOOTNOTE_REF_RE.lastIndex = 0;
            let match;
            while ((match = FOOTNOTE_REF_RE.exec(line.text)) !== null) {
              const start = line.from + match.index;
              const end = start + match[0].length;
              if (embedCovers(view.state, start)) continue;
              if (insideFence(start)) continue;
              // `[^1]` written inside an inline-code span is literal text.
              const before = line.text.slice(0, match.index).replace(/\\`/g, '');
              if (((before.match(/`/g) || []).length & 1) === 1) continue;
              footnoteRanges.push({ from: start, to: end });
              decos.push(HIDE.range(start, start + 2));
              decos.push(Decoration.mark({ class: 'cm-footnote-ref' })
                .range(start + 2, end - 1));
              decos.push(HIDE.range(end - 1, end));
            }
          }
          if (line.number >= lastLine.number) break;
          line = doc.line(line.number + 1);
        }
      }
    }

    forEachVisibleNode(view, tree, (node) => {
      const name = node.type.name;
      if (name === 'FencedCode') {
        // A block that spans two visible ranges would otherwise be visited
        // twice and emit duplicate line decorations.
        if (codeBlocks.has(node.from)) return;
        codeBlocks.add(node.from);
        // Inside a rendered callout/image the whole range is already replaced;
        // framing it again would overlap that replacement.
        if (embedCovers(view.state, node.from)) return;
        addCodeBlockDecorations(view, node.node, decos);
        return;
      }
      if (name === 'HorizontalRule') {
        if (embedCovers(view.state, node.from)) return;
        if (isFrontmatterDelimiter(view.state, node.from)) return;
        if (!lineIsActive(view, node.from)) {
          const line = doc.lineAt(node.from);
          // Line decoration + concealed marks: the line keeps its metrics and
          // the rule itself is drawn by CSS at the line's vertical centre.
          decos.push(Decoration.line({ class: 'cm-hr-line' }).range(line.from));
          decos.push(HIDE.range(line.from, line.to));
        }
        return;
      }

      if (name === 'InlineCode') {
        if (embedCovers(view.state, node.from)) return;
        let openLen = 0;
        while (node.from + openLen < node.to && doc.sliceString(node.from + openLen, node.from + openLen + 1) === '`') {
          openLen++;
        }
        const closeLen = openLen;
        const contentFrom = node.from + openLen;
        const contentTo = node.to - closeLen;
        if (contentTo > contentFrom && !inlineIsActive(view, node.from, node.to)) {
          decos.push(Decoration.mark({ class: 'cm-inline-code' })
            .range(contentFrom, contentTo));
        }
        return;
      }

      // Footnote references are owned by the pass above; without this the
      // generic LinkMark handling would hide the brackets a second time.
      if (footnoteRanges.some((r) => node.from >= r.from && node.to <= r.to)) return;

      if (!INLINE_MARKS.has(name)) return;
      // Inside a rendered callout the block widget owns the whole range: no
      // quote-line chrome and no marker concealment may be layered on top.
      if (embedCovers(view.state, node.from)) return;

      const parent = node.node.parent;
      const parentName = parent ? parent.name : '';

      // Fenced code fences must stay visible: they are the block's boundary,
      // not inline punctuation.
      if (name === 'CodeMark' && parentName === 'FencedCode') return;
      // An autolink's URL *is* its visible label; concealing it blanks the line.
      if (name === 'URL' && parentName === 'Autolink') return;

      if (name === 'HeaderMark') {
        const line = doc.lineAt(node.from);
        const marker = doc.sliceString(node.from, node.to).trim();
        // Never conceal the only content on the line. An empty heading must
        // keep the same height whether its `#` is shown or hidden.
        if (line.text.trim() === marker || lineIsActive(view, node.from)) {
          decos.push(Decoration.mark({ class: 'cm-header-mark' }).range(node.from, node.to));
          return;
        }
        // Hide `#` *and* the space after it, otherwise a stray leading space
        // survives concealment ("  Title" instead of "Title").
        decos.push(HIDE.range(node.from, skipSpaces(doc, node.to)));
        return;
      }

      if (name === 'QuoteMark') {
        const line = doc.lineAt(node.from);
        if (!quotedLines.has(line.from)) {
          quotedLines.add(line.from);
          const lead = line.text.match(/^\s*(?:>\s*)+/);
          const depth = lead ? Math.min(3, (lead[0].match(/>/g) || []).length) : 1;
          // Line decoration carries the quote chrome (border + padding), so
          // concealing `>` never changes the line's width or metrics.
          decos.push(Decoration.line({ class: `cm-quote-line cm-quote-depth-${depth}` })
            .range(line.from));
        }
        // `>` is concealed together with the spaces after it, so the quote body
        // starts flush against the border padding instead of after a stray gap.
        if (!lineIsActive(view, node.from)) {
          decos.push(HIDE.range(node.from, skipSpaces(doc, node.to)));
        }
        return;
      }

      // Inline marks: reveal the whole enclosing construct, not just the mark.
      const scopeFrom = parent ? parent.from : node.from;
      const scopeTo = parent ? parent.to : node.to;
      if (!inlineIsActive(view, scopeFrom, scopeTo)) {
        decos.push(HIDE.range(node.from, node.to));
      } else if (name === 'StrikethroughMark') {
        decos.push(Decoration.mark({ class: 'cm-strikethrough-mark' }).range(node.from, node.to));
      }
    });

    return Decoration.set(decos, true);
  }
}, { decorations: v => v.decorations });

// ── Visual theme ──────────────────────────────────────────────────────────────
const themeCompartment = new Compartment();

function makeTheme(accentColor) {
  const sel = accentColor + '30'; // 30 = ~19% opacity in hex
  return EditorView.theme({
    '&': {
      height: '100%',
      background: 'var(--bg)',
      color: '#d4d4d4',
      fontSize: '17px',
      fontFamily: "'Merriweather', 'Georgia', 'Cambria', serif",
    },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': {
      fontFamily: "'Merriweather', 'Georgia', 'Cambria', serif",
      lineHeight: 'var(--fm-line-height, 1.9)',
      // CM6 scrolls `view.scrollDOM` for caret movement and `scrollIntoView`.
      // This element must therefore be the scroll container.
      overflowY: 'auto',
      overflowX: 'hidden',
      // Horizontal padding centres the 720px reading column deterministically,
      // without relying on auto margins surviving the theme cascade. The CSS
      // `max-width` on `.cm-content` stays as a second line of defence.
      padding: '48px max(40px, calc((100% - 720px) / 2)) 120px',
    },
    '.cm-content': {
      padding: '0',
      caretColor: accentColor,
      wordBreak: 'break-word',
    },
    // Line metrics belong to the line, never to a concealing element.
    '.cm-line': { padding: '0', lineHeight: 'var(--fm-line-height, 1.9)' },
    '.cm-gutters': { display: 'none' },
    '.cm-selectionBackground': { background: `${accentColor}38 !important` },
    '&.cm-focused .cm-selectionBackground': { background: `${accentColor}55 !important` },
    '.cm-cursor': { borderLeftColor: accentColor, borderLeftWidth: '2px' },
    '.cm-syntax-show': { color: accentColor, opacity: '0.6' },
  }, { dark: true });
}

// ── Theme & Accent ───────────────────────────────────────────────────────────
const THEMES = ['theme-dark', 'theme-light', 'theme-sepia'];
let currentTheme = localStorage.getItem('fm-theme') || 'theme-dark';

const PALETTES = {
  pastel: {
    label: 'Pastel',
    accents: {
      blue:       { label: 'Blue', dark: '#7cb8f0', light: '#2970c8' },
      steel:      { label: 'Steel', dark: '#90aac8', light: '#3a5878' },
      sky:        { label: 'Sky', dark: '#80d0e8', light: '#1888a8' },
      sage:       { label: 'Sage', dark: '#90c8a0', light: '#2a7a48' },
      mint:       { label: 'Mint', dark: '#80e0c0', light: '#0a8060' },
      olive:      { label: 'Olive', dark: '#b0c880', light: '#506820' },
      rose:       { label: 'Rose', dark: '#f0a0b0', light: '#b83050' },
      coral:      { label: 'Coral', dark: '#f0907a', light: '#c04030' },
      blush:      { label: 'Blush', dark: '#e8b0c8', light: '#a03870' },
      lavender:   { label: 'Lavender', dark: '#b8a8f0', light: '#5040b8' },
      mauve:      { label: 'Mauve', dark: '#d0a0d0', light: '#883888' },
      violet:     { label: 'Violet', dark: '#c0a0e8', light: '#6030b0' },
      peach:      { label: 'Peach', dark: '#f0b890', light: '#b05820' },
      sand:       { label: 'Sand', dark: '#d4b896', light: '#7a5030' },
      amber:      { label: 'Amber', dark: '#e8c870', light: '#987010' },
      slate:      { label: 'Slate', dark: '#a0b8c8', light: '#305068' },
    }
  },
  vibrant: {
    label: 'Vibrant',
    accents: {
      electric:   { label: 'Electric Blue', dark: '#3b82f6', light: '#1d4ed8' },
      emerald:    { label: 'Emerald', dark: '#10b981', light: '#047857' },
      crimson:    { label: 'Crimson', dark: '#ef4444', light: '#b91c1c' },
      sunset:     { label: 'Sunset Orange', dark: '#f97316', light: '#c2410c' },
      royal:      { label: 'Royal Purple', dark: '#a855f7', light: '#7e22ce' },
      cyan:       { label: 'Vibrant Cyan', dark: '#06b6d4', light: '#0e7490' },
      fuchsia:    { label: 'Fuchsia', dark: '#d946ef', light: '#a21caf' },
      gold:       { label: 'Goldenrod', dark: '#eab308', light: '#a16207' },
    }
  },
  earth: {
    label: 'Earth & Warm',
    accents: {
      terracotta: { label: 'Terracotta', dark: '#d97757', light: '#9a3412' },
      moss:       { label: 'Forest Moss', dark: '#709775', light: '#3b5a3e' },
      ochre:      { label: 'Ochre Clay', dark: '#c68b59', light: '#78350f' },
      copper:     { label: 'Rustic Copper', dark: '#b86b53', light: '#7c2d12' },
      clay:       { label: 'Warm Clay', dark: '#b4846c', light: '#6d4c41' },
      forest:     { label: 'Deep Forest', dark: '#588157', light: '#2d4a2d' },
    }
  },
  neon: {
    label: 'Cyber & Neon',
    accents: {
      neonGreen:  { label: 'Neon Green', dark: '#39ff14', light: '#15803d' },
      laserPink:  { label: 'Laser Pink', dark: '#ff007f', light: '#be123c' },
      cyberCyan:  { label: 'Cyber Cyan', dark: '#00f0ff', light: '#0369a1' },
      neonAmber:  { label: 'Neon Amber', dark: '#ffb703', light: '#b45309' },
      neonViolet: { label: 'Electric Violet', dark: '#bf00ff', light: '#6b21a8' },
    }
  },
  minimal: {
    label: 'Monochrome',
    accents: {
      graphite:   { label: 'Graphite', dark: '#888888', light: '#444444' },
      silver:     { label: 'Cool Silver', dark: '#b0b0b0', light: '#555555' },
      charcoal:   { label: 'Charcoal', dark: '#666666', light: '#222222' },
      pearl:      { label: 'Pearl White', dark: '#d0d0d0', light: '#666666' },
    }
  }
};

const ACCENTS = Object.values(PALETTES).reduce((acc, pal) => {
  return { ...acc, ...pal.accents };
}, {});

let currentAccent = localStorage.getItem('fm-accent') || 'blue';

function resolveEffectiveTheme(theme = currentTheme) {
  if (theme === 'system') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'theme-dark' : 'theme-light';
  }
  return theme;
}

function isLightTheme(theme = currentTheme) {
  const effective = resolveEffectiveTheme(theme);
  return effective === 'theme-light' || effective === 'theme-sepia';
}

function applyAccent(name) {
  const isLight = isLightTheme();
  const color = ACCENTS[name]?.[isLight ? 'light' : 'dark'] || ACCENTS.blue.dark;
  document.documentElement.style.setProperty('--accent', color);
  document.documentElement.style.setProperty('--selection', `${color}38`);
  document.documentElement.style.setProperty('--selection-active', `${color}55`);
  if (document.body) {
    document.body.style.setProperty('--accent', color);
    document.body.style.setProperty('--selection', `${color}38`);
    document.body.style.setProperty('--selection-active', `${color}55`);
  }
  currentAccent = name;
  localStorage.setItem('fm-accent', name);
  window.settingsAPI?.set?.('accent', name).catch(() => {});
  if (typeof view !== 'undefined' && view) {
    view.dispatch({ effects: [
      themeCompartment.reconfigure(makeTheme(color)),
      highlightCompartment.reconfigure(makeHighlight(!isLight, color)),
    ]});
  }
}

/** Keep the native window background in step with the theme's `--bg`. */
function syncWindowBackground() {
  const bg = getComputedStyle(document.body).getPropertyValue('--bg').trim();
  if (bg && window.windowAPI && window.windowAPI.setBackgroundColor) {
    window.windowAPI.setBackgroundColor(bg);
  }
}

function applyTheme(theme) {
  document.body.classList.remove(...THEMES, 'theme-custom');
  if (theme === 'system') {
    // System theme: detect OS preference
    document.body.classList.add(resolveEffectiveTheme('system'));
  } else if (theme === 'custom') {
    document.body.classList.add('theme-custom');
  } else if (theme !== 'theme-dark') {
    document.body.classList.add(theme);
  }
  currentTheme = theme;
  localStorage.setItem('fm-theme', theme);
  window.settingsAPI?.set?.('theme', theme).catch(() => {});
  window.themeAPI?.setTheme?.(theme).catch(() => {});
  applyAccent(currentAccent);
  syncWindowBackground();
}

// ── State & Tab Management ───────────────────────────────────────────────────
const tabManager = new TabManager();
const registeredCustomViews = new Map();

function customViewKey(pluginId, viewId) {
  return `${pluginId}:${viewId}`;
}

function findCustomViewForDocument(doc) {
  const { pluginId, viewId } = doc.viewData || {};
  if (pluginId && viewId) {
    return registeredCustomViews.get(customViewKey(pluginId, viewId)) || null;
  }
  if (viewId) {
    const matches = [...registeredCustomViews.values()].filter(view => view.id === viewId);
    if (matches.length === 1) return matches[0];
  }
  return null;
}

function openExtensionDetail(extData) {
  if (!extData?.id) return;
  const existing = tabManager.documents.find(
    d => d.viewType === 'extension' && d.viewData?.id === extData.id
  );
  if (existing) {
    existing.viewData = { ...existing.viewData, ...extData };
    if (tabManager.activeDocument?.id === existing.id) {
      renderCustomView(existing);
    } else {
      tabManager.setActive(existing.id);
    }
    return;
  }
  const doc = new Document({
    name: extData.name || extData.id,
    viewType: 'extension',
    viewData: extData,
    dirty: false,
  });
  tabManager.add(doc, true);
}

function renderCustomView(doc) {
  const container = document.getElementById('custom-view');
  container.classList.remove('hidden');
  container.replaceChildren();

  if (doc.viewType === 'extension') {
    renderExtensionDetailView(container, doc, {
      onStateChange: async () => {
        await fileTreeUI?.extensionsSidebar?.loadInstalled?.();
      },
    });
    return;
  }

  const view = findCustomViewForDocument(doc);
  if (!view?.entryUrl) {
    const placeholder = document.createElement('div');
    placeholder.className = 'custom-view-placeholder';
    placeholder.textContent = 'This custom view is unavailable. Enable its plugin to open it.';
    container.appendChild(placeholder);
    return;
  }

  const frame = document.createElement('iframe');
  frame.sandbox = 'allow-scripts';
  frame.title = doc.name;
  frame.addEventListener('load', () => {
    frame.contentWindow?.postMessage({
      type: 'flowmark:custom-view:init',
      viewId: view.id,
      state: doc.viewData?.state ?? null,
    }, '*');
  }, { once: true });
  frame.src = view.entryUrl;
  container.appendChild(frame);
}

function updateAppName() {
  const doc = tabManager.activeDocument;
  const label = doc ? (doc.name || 'untitled') : 'untitled';
  const dot = doc && doc.dirty ? ' •' : '';
  document.title = `FlowMark — ${label}${dot}`;
}

// ── Custom confirm dialog ─────────────────────────────────────────────────────
function showConfirm(message, okLabel = 'OK') {
  return new Promise(resolve => {
    const overlay = document.getElementById('confirm-overlay');
    document.getElementById('confirm-message').textContent = message;
    document.getElementById('confirm-ok').textContent = okLabel;
    overlay.classList.remove('hidden');

    const ok     = document.getElementById('confirm-ok');
    const cancel = document.getElementById('confirm-cancel');

    function finish(result) {
      overlay.classList.add('hidden');
      ok.removeEventListener('click', onOk);
      cancel.removeEventListener('click', onCancel);
      view.focus();
      resolve(result);
    }
    function onOk()     { finish(true);  }
    function onCancel() { finish(false); }

    ok.addEventListener('click', onOk);
    cancel.addEventListener('click', onCancel);
    ok.focus();
  });
}

// ── Document switching & tab actions ─────────────────────────────────────────
function switchDocument(fromDoc, toDoc) {
  if (fromDoc?.viewType === 'markdown' && typeof view !== 'undefined' && view) {
    if (view.state.field(tableSourceField, false) !== null) {
      view.dispatch({ effects: tableSourceEffect.of(null) });
    }
    fromDoc.editorState = view.state;
    fromDoc.scrollPosition = view.scrollDOM.scrollTop;
  }
  if (toDoc) {
    hideWelcome();
    if (toDoc.viewType && toDoc.viewType !== 'markdown') {
      document.getElementById('editor').classList.add('hidden');
      renderCustomView(toDoc);
    } else {
      const wasHidden = document.getElementById('editor').classList.contains('hidden');
      document.getElementById('custom-view').classList.add('hidden');
      document.getElementById('custom-view').replaceChildren();
      document.getElementById('editor').classList.remove('hidden');
      view.setState(toDoc.editorState);
      const isLight = isLightTheme();
      const color = ACCENTS[currentAccent]?.[isLight ? 'light' : 'dark'] || ACCENTS.blue.dark;
      view.dispatch({ effects: [
        themeCompartment.reconfigure(makeTheme(color)),
        highlightCompartment.reconfigure(makeHighlight(!isLight, color)),
      ]});
      updateDocumentTitleInput();
      view.requestMeasure();
      view.focus();
      const targetScrollTop = toDoc.scrollPosition || 0;
      view.scrollDOM.scrollTop = targetScrollTop;
      if (wasHidden || targetScrollTop === 0) {
        requestAnimationFrame(() => {
          if (tabManager.activeDocument === toDoc) {
            view.scrollDOM.scrollTop = targetScrollTop;
          }
        });
      }
    }
    updateAppName();
    updatePlaceholder();
    updateWordCount();
  } else {
    document.getElementById('editor').classList.add('hidden');
    document.getElementById('custom-view').classList.add('hidden');
    document.getElementById('custom-view').replaceChildren();
    updateAppName();
    updateDocumentTitleInput();
    showWelcome();
  }
}

async function closeTab(docId) {
  const doc = tabManager.get(docId);
  if (!doc) return;
  if (doc.dirty) {
    const discard = await showConfirm(`"${doc.name}" has unsaved changes. Discard them?`, 'Discard');
    if (!discard) return;
  }
  tabManager.remove(docId);
  sessionManager.scheduleSave();
}

async function closeOthers(keepId) {
  const docsToClose = tabManager.documents.filter(d => d.id !== keepId);
  for (const doc of docsToClose) {
    if (doc.dirty) {
      const discard = await showConfirm(`"${doc.name}" has unsaved changes. Discard them?`, 'Discard');
      if (!discard) continue;
    }
    tabManager.remove(doc.id);
  }
  sessionManager.scheduleSave();
}

async function closeToRight(targetId) {
  const targetIndex = tabManager.indexOf(targetId);
  if (targetIndex === -1) return;
  const docsToClose = tabManager.documents.slice(targetIndex + 1);
  for (const doc of docsToClose) {
    if (doc.dirty) {
      const discard = await showConfirm(`"${doc.name}" has unsaved changes. Discard them?`, 'Discard');
      if (!discard) continue;
    }
    tabManager.remove(doc.id);
  }
  sessionManager.scheduleSave();
}

async function closeSaved() {
  const docsToClose = tabManager.documents.filter(d => !d.dirty);
  for (const doc of docsToClose) {
    tabManager.remove(doc.id);
  }
  sessionManager.scheduleSave();
}

function newFile(initialContent = '') {
  hideWelcome();
  const doc = new Document({
    editorState: null,
    dirty: false,
  });
  doc.editorState = createEditorState(initialContent, buildTitleData(doc));
  tabManager.add(doc, true);
  sessionManager.scheduleSave();
}

async function openFile() {
  const result = await window.fileAPI.open();
  if (result.canceled || !result.filePath) return;
  openFilePath(result.filePath, result.content);
}

function openFilePath(filePath, content = '') {
  hideWelcome();
  const existing = tabManager.getByPath(filePath);
  if (existing) {
    tabManager.setActive(existing.id);
    return;
  }

  // If current active tab is an untouched, clean, empty Untitled document, replace it
  const active = tabManager.activeDocument;
  if (active && !active.path && !active.dirty && active.getText().trim() === '') {
    active.setPath(filePath);
    active.editorState = createEditorState(content, buildTitleData(active));
    active.scrollPosition = 0;
    active.markDirty(false);
    view.setState(active.editorState);
    updateAppName();
    updatePlaceholder();
    updateWordCount();
    updateDocumentTitleInput();
    view.requestMeasure();
    view.scrollDOM.scrollTop = 0;
    requestAnimationFrame(() => {
      if (tabManager.activeDocument === active) {
        view.scrollDOM.scrollTop = 0;
      }
    });
    tabBarUI.render();
    sessionManager.scheduleSave();
    return;
  }

  const doc = new Document({
    path: filePath,
    editorState: null,
    dirty: false,
  });
  doc.editorState = createEditorState(content, buildTitleData(doc));
  tabManager.add(doc, true);
  sessionManager.scheduleSave();
}

async function saveFile() {
  const doc = tabManager.activeDocument;
  if (!doc) return;
  const res = await doc.save(window.fileAPI);
  if (res.noPath) return saveAsFile();
  updateAppName();
  updateDocumentTitleInput();
  tabBarUI.render();
  fileTreeUI?.setActivePath(doc.path);
  sessionManager.scheduleSave();
}

async function saveAsFile() {
  const doc = tabManager.activeDocument;
  if (!doc) return;
  const content = doc.getText();
  const res = await window.fileAPI.saveAs({ defaultPath: doc.path || doc.name, content });
  if (res.canceled || !res.filePath) return;
  doc.setPath(res.filePath);
  doc.markDirty(false);
  updateAppName();
  updateDocumentTitleInput();
  tabBarUI.render();
  fileTreeUI?.setActivePath(doc.path);
  sessionManager.scheduleSave();
}

// ── Find & Replace ────────────────────────────────────────────────────────────
function toggleSearchPanel() {
  if (searchPanelOpen(view.state)) closeSearchPanel(view);
  else openSearchPanel(view);
}

// ── Obsidian-style Document Title — CM6 block widget at pos 0 ──────────────
// Rendered as a block widget decoration at document position 0 so it scrolls
// naturally with the document inside the CM6 viewport, with no hacks to the
// scroller's flex layout.

const setTitleDataEffect = StateEffect.define();

const titleDataField = StateField.define({
  create: () => ({ value: '', placeholder: 'Untitled', hidden: true }),
  update(data, tr) {
    for (const e of tr.effects) {
      if (e.is(setTitleDataEffect)) return e.value;
    }
    return data;
  },
});

class TitleInputWidget extends WidgetType {
  constructor(data) {
    super();
    this._data = data;
  }
  eq(other) {
    return (
      this._data.value === other._data.value &&
      this._data.placeholder === other._data.placeholder &&
      this._data.hidden === other._data.hidden
    );
  }
  toDOM() {
    const container = document.createElement('div');
    container.className = 'fm-title-container';
    if (this._data.hidden) container.classList.add('hidden');

    const input = document.createElement('input');
    input.type = 'text';
    input.id = 'fm-title-input';
    input.className = 'fm-title-input';
    input.value = this._data.value;
    input.placeholder = this._data.placeholder || 'Untitled';
    input.spellcheck = false;
    input.autocomplete = 'off';

    input.addEventListener('input', () => {
      const activeDoc = tabManager.activeDocument;
      if (!activeDoc) return;
      const val = input.value.trim();
      const hadMd = activeDoc.name.toLowerCase().endsWith('.md');
      if (val) {
        activeDoc.name = hadMd && !val.toLowerCase().endsWith('.md') ? val + '.md' : val;
      } else {
        activeDoc.name = hadMd ? 'Untitled.md' : 'Untitled';
      }
      activeDoc.markDirty(true);
      tabBarUI.render();
      updateAppName();
      sessionManager.scheduleSave();
    });

    input.addEventListener('blur', async () => {
      const activeDoc = tabManager.activeDocument;
      if (!activeDoc) return;
      if (activeDoc.path && window.fileAPI?.rename) {
        const res = await window.fileAPI.rename(activeDoc.path, activeDoc.name);
        if (res && res.success && res.newPath) {
          activeDoc.setPath(res.newPath);
          tabBarUI.render();
          updateAppName();
          sessionManager.scheduleSave();
        }
      }
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        input.blur();
        view.focus();
        view.dispatch({ selection: { anchor: 0 }, scrollIntoView: false });
      } else if (e.key === 'ArrowDown') {
        if (input.selectionStart === input.value.length) {
          e.preventDefault();
          view.focus();
          view.dispatch({ selection: { anchor: 0 }, scrollIntoView: false });
        }
      }
    });

    container.addEventListener('click', (e) => {
      if (e.target !== input) {
        input.focus();
      }
    });

    container.appendChild(input);
    return container;
  }
  // Tell CM6 to ignore all events inside this widget so native click, focus,
  // selection, and typing on the input work without editor interference.
  ignoreEvent() { return true; }
  get estimatedHeight() { return 68; }
}

const titleDecoField = StateField.define({
  create(state) {
    return buildTitleDeco(state.field(titleDataField));
  },
  update(decos, tr) {
    // Rebuild only when the title data effect fires; ignore doc edits so the
    // widget stays stable (and focused) while the user types in the editor.
    for (const e of tr.effects) {
      if (e.is(setTitleDataEffect)) return buildTitleDeco(e.value);
    }
    return decos;
  },
  provide: (f) => EditorView.decorations.from(f),
});

function buildTitleDeco(data) {
  if (data.hidden) return Decoration.none;
  return Decoration.set([
    Decoration.widget({ widget: new TitleInputWidget(data), side: -1, block: true }).range(0),
  ]);
}

// Automatically convert leading `---` into frontmatter block `---\n---\n`
const frontmatterAutoTrigger = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged) return tr;
  const startLine = tr.startState.doc.line(1);
  const oldLineText = startLine.text.trim();
  const newDoc = tr.newDoc;
  const newLineText = newDoc.line(1).text.trim();

  // Only trigger when line 1 transitions from non-`---` to `---`
  if (oldLineText !== '---' && newLineText === '---') {
    let hasClose = false;
    for (let i = 2; i <= newDoc.lines; i++) {
      const t = newDoc.line(i).text.trim();
      if (t === '---' || t === '...') {
        hasClose = true;
        break;
      }
    }
    if (!hasClose) {
      let touchedLine1 = false;
      tr.changes.iterChanges((fromA) => {
        if (fromA <= startLine.to) touchedLine1 = true;
      });
      if (touchedLine1) {
        const rest = tr.startState.doc.sliceString(startLine.to);
        const newline = rest.startsWith('\n') ? '' : '\n';
        // Single replacement transaction spec evaluated safely against startState
        return {
          changes: { from: 0, to: startLine.to, insert: '---\n---' + newline },
          selection: { anchor: 8 },
          userEvent: 'input.frontmatter',
        };
      }
    }
  }
  return tr;
});

// ── Editor Factory & Extensions ───────────────────────────────────────────────
function getEditorExtensions() {
  const isLight = isLightTheme();
  const color = ACCENTS[currentAccent]?.[isLight ? 'light' : 'dark'] || ACCENTS.blue.dark;
  return [
    history(),
    drawSelection(),
    dropCursor(),
    closeBrackets(),
    autocompletion({
      activateOnTyping: true,
      override: [calloutCompletion, fenceLanguageCompletion, emojiCompletion],
      icons: true,
      maxRenderedOptions: 20,
    }),
    markdownLanguage.data.of({
      closeBrackets: {
        brackets: ['(', '[', '{', '"', "'", '`', '$'],
        before: ')]}:;>\n\r ',
      },
    }),
    keymap.of([
      ...closeBracketsKeymap,
      ...completionKeymap,
      ...defaultKeymap,
      ...historyKeymap,
      { key: 'Ctrl-n', run: () => { CommandRegistry.execute('file:new', view, view.state); return true; } },
      { key: 'Ctrl-o', run: () => { CommandRegistry.execute('file:open', view, view.state); return true; } },
      { key: 'Ctrl-s', run: () => { CommandRegistry.execute('file:save', view, view.state); return true; } },
      { key: 'Ctrl-Shift-s', run: () => { CommandRegistry.execute('file:saveAs', view, view.state); return true; } },
      { key: 'Ctrl-w', run: () => { CommandRegistry.execute('file:closeTab', view, view.state); return true; } },
      { key: 'Ctrl-Tab', run: () => { CommandRegistry.execute('view:nextTab', view, view.state); return true; } },
      { key: 'Ctrl-Shift-Tab', run: () => { CommandRegistry.execute('view:prevTab', view, view.state); return true; } },
      { key: 'Ctrl-p', run: () => { CommandRegistry.execute('file:quickOpen', view, view.state); return true; } },
      { key: 'Ctrl-f', run: () => { CommandRegistry.execute('edit:find', view, view.state); return true; } },
      { key: 'Ctrl-h', run: () => { CommandRegistry.execute('edit:find', view, view.state); return true; } },
      { key: 'F11', run: () => { CommandRegistry.execute('view:zen', view, view.state); return true; } },
      { key: 'Ctrl-Shift-b', run: () => CommandRegistry.execute('insert:bold', view, view.state), preventDefault: true },
      { key: 'Ctrl-i', run: () => CommandRegistry.execute('insert:italic', view, view.state), preventDefault: true },
      { key: 'Ctrl-Shift-x', run: () => CommandRegistry.execute('insert:strikethrough', view, view.state), preventDefault: true },
      { key: 'Ctrl-`', run: () => CommandRegistry.execute('insert:inlineCode', view, view.state), preventDefault: true },
      { key: 'Ctrl-Shift-c', run: () => CommandRegistry.execute('insert:codeBlock', view, view.state), preventDefault: true },
      { key: 'Ctrl-k', run: () => CommandRegistry.execute('insert:link', view, view.state), preventDefault: true },
      { key: 'Ctrl-Shift-i', run: () => CommandRegistry.execute('insert:image', view, view.state), preventDefault: true },
      { key: 'Ctrl-Shift-m', run: () => CommandRegistry.execute('insert:mathInline', view, view.state), preventDefault: true },
      { key: 'Ctrl-;', run: () => CommandRegistry.execute('insert:property', view, view.state), preventDefault: true },
      ...searchKeymap,
    ]),
    markdown({ base: markdownLanguage, codeLanguages: languages, extensions: [GFM], addKeymap: true }),
    search({ top: true }),
    highlightCompartment.of(makeHighlight(!isLight, color)),
    lineHeightProbe,
    tableMenuDismiss,
    tableSourceField,
    embedField,
    rawFrontmatterField,
    frontmatterAutoTrigger,
    titleDataField,
    titleDecoField,
    checkboxPlugin,
    bulletPlugin,
    noteLinkPlugin,
    activeSyntaxPlugin,
    themeCompartment.of(makeTheme(color)),
    EditorView.lineWrapping,
    EditorView.updateListener.of(update => {
      if (update.docChanged) {
        const activeDoc = tabManager.activeDocument;
        if (activeDoc) {
          activeDoc.editorState = update.state;
          activeDoc.markDirty(true);
          updateAppName();
          updatePlaceholder();
          updateWordCount();
          tabBarUI.render();
          sessionManager.scheduleSave();
        }
      }
    }),
  ];
}

function createEditorState(initialContent = '', titleData = null) {
  const state = EditorState.create({
    doc: initialContent,
    extensions: getEditorExtensions(),
  });
  return titleData
    ? state.update({ effects: setTitleDataEffect.of(titleData) }).state
    : state;
}

const startDoc = `# Welcome to FlowMark

Start typing — **bold**, *italic*, \`code\`, and more render as you write.

## A clean space to think

> Blockquotes feel calm and deliberate.

Write some \`inline code\` or a fenced block:

\`\`\`js
const greet = name => \`Hello, \${name}!\`;
\`\`\`

Links work too: [FlowMark](https://github.com)

---

Just start writing.
`;

let selectionNotifyTimer = null;
function debouncedNotifySelectionChange(payload) {
  if (selectionNotifyTimer) clearTimeout(selectionNotifyTimer);
  selectionNotifyTimer = setTimeout(() => {
    selectionNotifyTimer = null;
    if (window.editorAPI?.notifySelectionChange) {
      window.editorAPI.notifySelectionChange(payload);
    }
  }, 50);
}

const view = new EditorView({
  state: createEditorState(''),
  parent: document.getElementById('editor'),
  dispatchTransactions: (trs) => {
    // Apply transactions using the standard CM6 pattern
    view.update(trs);
    // Emit content/selection change events for plugins
    const docChanged = trs.some(tr => tr.docChanged);
    const selChanged = trs.some(tr => tr.selection);
    if (docChanged && window.editorAPI?.notifyContentChange) {
      window.editorAPI.notifyContentChange({
        doc: view.state.doc.toString(),
        changes: []
      });
    }
    if (selChanged && window.editorAPI?.notifySelectionChange) {
      debouncedNotifySelectionChange({
        anchor: view.state.selection.main.anchor,
        head: view.state.selection.main.head,
        empty: view.state.selection.main.empty
      });
    }
  }
});

view.dom.addEventListener('focusout', (event) => {
  if (event.relatedTarget && view.dom.contains(event.relatedTarget)) return;
  if (view.state.field(tableSourceField, false) === null) return;
  requestAnimationFrame(() => {
    if (!view.hasFocus && view.state.field(tableSourceField, false) !== null) {
      view.dispatch({ effects: tableSourceEffect.of(null) });
    }
  });
});

// Hooks used by PluginSandboxHost via executeJavaScript
window.CommandRegistry = CommandRegistry;
function hasActiveMarkdownDocument() {
  const activeDocument = tabManager.activeDocument;
  return Boolean(activeDocument && activeDocument.viewType === 'markdown');
}
function requireActiveMarkdownDocument() {
  if (!hasActiveMarkdownDocument()) {
    throw new Error('No active Markdown document');
  }
}
window.getEditorContent = () => {
  if (!hasActiveMarkdownDocument()) return '';
  return view.state.doc.toString();
};
window.setEditorContent = (text) => {
  requireActiveMarkdownDocument();
  return view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
  });
};
window.getEditorSelection = () => {
  if (!hasActiveMarkdownDocument()) return { from: 0, to: 0, empty: true, text: '' };
  const { from, to, empty } = view.state.selection.main;
  return { from, to, empty, text: view.state.sliceDoc(from, to) };
};
window.setEditorSelection = (sel) => {
  requireActiveMarkdownDocument();
  return view.dispatch({
    selection: { anchor: sel.anchor ?? sel.from, head: sel.head ?? sel.to },
  });
};
window.replaceEditorSelection = (text, from) => {
  requireActiveMarkdownDocument();
  const selection = view.state.selection.main;
  const replaceFrom = typeof from === 'number' ? from : selection.from;
  const replaceTo = selection.to;
  view.dispatch({ changes: { from: replaceFrom, to: replaceTo, insert: text }, selection: { anchor: replaceFrom + text.length } });
  view.focus();
};
window.executePluginEditorCommand = (commandId) => {
  requireActiveMarkdownDocument();
  return CommandRegistry.execute(commandId, view, view.state);
};

function buildTitleData(doc) {
  if (!doc) return { value: '', placeholder: 'Untitled', hidden: true };
  const isUntitled = !doc.path && /^Untitled(\s+\d+)?(\.md)?$/i.test(doc.name);
  const cleanName = (doc.name || 'Untitled').replace(/\.md$/i, '');
  return {
    value: isUntitled ? '' : cleanName,
    placeholder: isUntitled ? cleanName : 'Untitled',
    hidden: false,
  };
}

function updateDocumentTitleInput() {
  const activeDoc = tabManager.activeDocument;
  view.dispatch({
    effects: setTitleDataEffect.of(buildTitleData(activeDoc)),
  });
}

// ArrowUp from line 0 → move focus to title input
view.dom.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowUp' && view.state.selection.main.head === 0) {
    e.preventDefault();
    const input = document.getElementById('fm-title-input');
    if (input) { input.focus(); input.select(); }
  }
});

// ── Context Menu Integration ───────────────────────────────────────────────
window.contextMenuAPI = contextMenu;

function resolveMarkdownLinkAtPos(targetView, pos) {
  if (pos == null) return null;
  const doc = targetView.state.doc;
  const tree = syntaxTree(targetView.state);
  let url = null;
  if (tree) {
    let node = tree.resolveInner(pos, 1);
    while (node) {
      if (node.name === 'Link' || node.name === 'Autolink') {
        if (node.name === 'Autolink') {
          url = doc.sliceString(node.from, node.to).replace(/^<|>$/g, '').trim();
        } else {
          const urlNode = node.getChild('URL');
          if (urlNode) {
            url = doc.sliceString(urlNode.from, urlNode.to).trim();
          } else {
            const raw = doc.sliceString(node.from, node.to);
            const m = raw.match(/\((https?:\/\/[^\s)]+)\)/);
            if (m) url = m[1].trim();
          }
        }
        break;
      }
      node = node.parent;
    }
  }
  return url;
}

view.dom.addEventListener('contextmenu', (e) => {
  if (e.defaultPrevented) return;
  // Let specialized component menus handle their own events
  if (e.target.closest('.fm-properties-card') || e.target.closest('.fm-prop-context-menu') || e.target.closest('.fm-table-menu')) {
    return;
  }

  const clickPos = view.posAtCoords({ x: e.clientX, y: e.clientY });
  const { from, to, empty } = view.state.selection.main;

  // If clicked outside current selection, update caret position to click pos
  if (clickPos != null && (empty || clickPos < from || clickPos > to)) {
    view.dispatch({ selection: { anchor: clickPos } });
  }

  const currentSel = view.state.selection.main;
  const hasSelection = !currentSel.empty;
  const selText = hasSelection ? view.state.sliceDoc(currentSel.from, currentSel.to) : '';

  const linkUrl = clickPos != null ? resolveMarkdownLinkAtPos(view, clickPos) : null;

  const items = [];

  // Markdown link actions
  if (linkUrl) {
    items.push({
      label: 'Open Link',
      action: () => window.shellAPI?.openExternal?.(linkUrl),
    });
    items.push({
      label: 'Copy Link Address',
      action: () => navigator.clipboard.writeText(linkUrl),
    });
    items.push({ divider: true });
  }

  // Clipboard actions
  items.push({
    label: 'Cut',
    shortcut: 'Ctrl+X',
    disabled: !hasSelection,
    action: async () => {
      if (!hasSelection) return;
      await navigator.clipboard.writeText(selText);
      view.dispatch({
        changes: { from: currentSel.from, to: currentSel.to, insert: '' },
        selection: { anchor: currentSel.from }
      });
      view.focus();
    },
  });
  items.push({
    label: 'Copy',
    shortcut: 'Ctrl+C',
    disabled: !hasSelection,
    action: async () => {
      if (!hasSelection) return;
      await navigator.clipboard.writeText(selText);
    },
  });
  items.push({
    label: 'Paste',
    shortcut: 'Ctrl+V',
    action: async () => {
      try {
        const clipText = await navigator.clipboard.readText();
        if (clipText) {
          const activeSel = view.state.selection.main;
          view.dispatch({
            changes: { from: activeSel.from, to: activeSel.to, insert: clipText },
            selection: { anchor: activeSel.from + clipText.length }
          });
          view.focus();
        }
      } catch (err) {
        console.warn('Paste failed:', err);
      }
    },
  });

  items.push({ divider: true });

  // Formatting actions (when text is selected)
  if (hasSelection) {
    items.push({
      label: 'Bold',
      shortcut: 'Ctrl+B',
      action: () => wrapSelection(view, '**'),
    });
    items.push({
      label: 'Italic',
      shortcut: 'Ctrl+I',
      action: () => wrapSelection(view, '*'),
    });
    items.push({
      label: 'Strikethrough',
      shortcut: 'Alt+Shift+5',
      action: () => wrapSelection(view, '~~'),
    });
    items.push({
      label: 'Inline Code',
      shortcut: 'Ctrl+`',
      action: () => wrapSelection(view, '`'),
    });
    items.push({
      label: 'Create Link',
      shortcut: 'Ctrl+K',
      action: () => insertLink(view),
    });
    items.push({ divider: true });
  } else {
    // Insert blocks (when no text is selected)
    items.push({
      label: 'Insert Table',
      action: () => insertTable(view),
    });
    items.push({
      label: 'Insert Callout',
      action: () => insertCallout(view),
    });
    items.push({
      label: 'Insert Code Block',
      action: () => insertCodeBlock(view),
    });
    items.push({
      label: 'Insert Math Block',
      action: () => insertMathBlock(view),
    });
    items.push({
      label: 'Insert Horizontal Rule',
      action: () => insertHorizontalRule(view),
    });
    items.push({ divider: true });
  }

  // Document selection
  items.push({
    label: 'Select All',
    shortcut: 'Ctrl+A',
    action: () => {
      selectAll(view);
      view.focus();
    },
  });

  e.preventDefault();
  contextMenu.show({
    x: e.clientX,
    y: e.clientY,
    items,
    target: 'editor',
    contextData: { view, hasSelection, selText, linkUrl, pos: clickPos },
  });
});

const tabBarUI = new TabBarUI({
  container: document.getElementById('tabbar'),
  tabManager,
  onSelect: (id) => tabManager.setActive(id),
  onClose: (id) => closeTab(id),
  onCloseOthers: (id) => closeOthers(id),
  onCloseToRight: (id) => closeToRight(id),
  onCloseSaved: () => closeSaved(),
  onNewTab: () => newFile(),
  getWorkspacePath: () => workspacePath,
});

const sessionManager = new SessionManager({
  tabManager,
  createEditorState,
  getWorkspacePath: () => workspacePath,
  restoreWorkspace: restoreWorkspacePath,
});

let workspacePath = null;
let workspaceTree = [];
let fileTreeUI;

function normalizedFilePath(filePath) {
  return String(filePath || '').replace(/\\/g, '/').toLowerCase();
}

function joinWorkspacePath(rootPath, relativePath) {
  const separator = rootPath.includes('\\') ? '\\' : '/';
  const root = rootPath.endsWith('\\') || rootPath.endsWith('/') ? rootPath : rootPath + separator;
  return root + String(relativePath).replace(/[\\/]/g, separator);
}

function updateWorkspaceUI(result) {
  workspacePath = result.rootPath || null;
  workspaceTree = Array.isArray(result.tree) ? result.tree : [];
  fileTreeUI?.setWorkspace({ rootPath: workspacePath, tree: workspaceTree });
  fileTreeUI?.setActivePath(tabManager.activeDocument?.path);
}

async function restoreWorkspacePath(rootPath) {
  const result = await window.fileAPI.openWorkspacePath(rootPath);
  updateWorkspaceUI(result);
}

async function openWorkspaceFolder() {
  try {
    const result = await window.fileAPI.openWorkspace();
    if (!result || result.canceled) return;
    updateWorkspaceUI(result);
    sessionManager.scheduleSave();
  } catch (error) {
    alert(`Unable to open workspace: ${error.message}`);
  }
}

async function closeWorkspace() {
  if (!workspacePath) return;
  try {
    await window.fileAPI.closeWorkspace();
    workspacePath = null;
    workspaceTree = [];
    fileTreeUI?.setWorkspace({ rootPath: null, tree: [] });
    fileTreeUI?.setActivePath(tabManager.activeDocument?.path);
    sessionManager.scheduleSave();
  } catch (error) {
    alert(`Unable to close workspace: ${error.message}`);
  }
}

function closeWindow() {
  window.windowAPI?.close();
}

async function refreshWorkspaceTree() {
  const result = await window.fileAPI.getWorkspaceTree();
  updateWorkspaceUI(result);
}

async function createWorkspaceItem(parentPath, name, type) {
  try {
    const separator = workspacePath?.includes('\\') ? '\\' : '/';
    const relativePath = parentPath ? `${parentPath}${separator}${name}` : name;
    const result = await window.fileAPI.createWorkspaceItem(relativePath, type);
    await refreshWorkspaceTree();
    if (type === 'file') openFilePath(result.path, result.content);
    sessionManager.scheduleSave();
  } catch (error) {
    alert(`Unable to create workspace item: ${error.message}`);
  }
}

async function renameWorkspaceItem(entry, newName) {
  try {
    const result = await window.fileAPI.renameWorkspaceItem(entry.relativePath, newName);
    const oldPath = normalizedFilePath(result.oldPath);
    for (const doc of tabManager.documents) {
      const docPath = normalizedFilePath(doc.path);
      if (docPath === oldPath) {
        doc.setPath(result.newPath);
      } else if (docPath.startsWith(`${oldPath}/`)) {
        doc.setPath(result.newPath + doc.path.slice(result.oldPath.length));
      }
    }
    tabBarUI.render();
    updateAppName();
    updateDocumentTitleInput();
    await refreshWorkspaceTree();
    sessionManager.scheduleSave();
  } catch (error) {
    alert(`Unable to rename workspace item: ${error.message}`);
  }
}

async function deleteWorkspaceItem(entry) {
  try {
    const itemPath = normalizedFilePath(joinWorkspacePath(workspacePath, entry.relativePath));
    const matchingDocs = tabManager.documents.filter(doc => {
      const docPath = normalizedFilePath(doc.path);
      return docPath === itemPath || docPath.startsWith(`${itemPath}/`);
    });
    const dirtyDocs = matchingDocs.filter(doc => doc.dirty);
    if (dirtyDocs.length) {
      const names = dirtyDocs.map(doc => `"${doc.name}"`).join(', ');
      const confirmed = await showConfirm(
        `Deleting "${entry.name}" will discard unsaved changes in ${names}. Continue?`,
        'Delete',
      );
      if (!confirmed) return;
    } else {
      const confirmed = await showConfirm(`Delete "${entry.name}"?`, 'Delete');
      if (!confirmed) return;
    }

    await window.fileAPI.deleteWorkspaceItem(entry.relativePath);
    matchingDocs.forEach(doc => tabManager.remove(doc.id));
    await refreshWorkspaceTree();
    updateDocumentTitleInput();
    sessionManager.scheduleSave();
  } catch (error) {
    alert(`Unable to delete workspace item: ${error.message}`);
  }
}

async function openWorkspaceFile(relativePath) {
  try {
    const result = await window.fileAPI.openWorkspaceFile(relativePath);
    openFilePath(result.filePath, result.content);
    fileTreeUI?.setActivePath(result.filePath);
  } catch (error) {
    alert(`Unable to open workspace file: ${error.message}`);
  }
}

async function handleWorkspaceChange(change) {
  if (change?.error) {
    console.error('Workspace file watcher stopped:', change.error);
    return;
  }
  try {
    await refreshWorkspaceTree();
  } catch (error) {
    console.error('Failed to refresh workspace tree:', error);
    return;
  }

  const changedPaths = Array.isArray(change?.relativePaths)
    ? change.relativePaths
    : [change?.relativePath ?? null];
  if (!changedPaths.includes(null) && !changedPaths.some(filePath => /\.md$/i.test(filePath))) return;
  const workspacePrefix = `${normalizedFilePath(workspacePath).replace(/\/+$/, '')}/`;
  const changedMarkdownPaths = changedPaths
    .filter(filePath => filePath && /\.md$/i.test(filePath))
    .map(filePath => normalizedFilePath(joinWorkspacePath(workspacePath, filePath)));
  const reloadAll = changedPaths.includes(null);
  const candidates = tabManager.documents.filter(doc =>
    doc.path && !doc.dirty && normalizedFilePath(doc.path).startsWith(workspacePrefix) &&
    (reloadAll || changedMarkdownPaths.includes(normalizedFilePath(doc.path))));
  for (const doc of candidates) {
    try {
      const stateBeforeRead = doc.getState();
      const relativePath = doc.path.slice(workspacePath.length).replace(/^[\\/]+/, '');
      const result = await window.fileAPI.openWorkspaceFile(relativePath);
      if (result && !result.canceled && !doc.dirty && doc.getState() === stateBeforeRead) {
        const scrollTop = doc.id === tabManager.activeId ? view.scrollDOM.scrollTop : doc.scrollPosition;
        doc.setState(createEditorState(result.content, buildTitleData(doc)));
        if (doc.id === tabManager.activeId) {
          view.setState(doc.editorState);
          view.scrollDOM.scrollTop = scrollTop;
          updateWordCount();
          updatePlaceholder();
          updateDocumentTitleInput();
        }
      }
    } catch (error) {
      console.error(`Failed to refresh externally changed file "${doc.path}":`, error);
    }
  }
}

async function duplicateWorkspaceItem(entry) {
  if (entry.type !== 'file') return;
  try {
    const fileRes = await window.fileAPI.openWorkspaceFile(entry.relativePath);
    if (!fileRes || fileRes.canceled) return;
    const dir = entry.relativePath.includes('/') || entry.relativePath.includes('\\')
      ? entry.relativePath.replace(/[\\/][^\\/]+$/, '')
      : '';
    const baseName = entry.name.replace(/\.md$/i, '');
    let copyName = `${baseName} copy.md`;
    let counter = 2;
    const separator = workspacePath?.includes('\\') ? '\\' : '/';
    while (fileTreeUI?.hasEntry(dir ? `${dir}${separator}${copyName}` : copyName)) {
      copyName = `${baseName} copy ${counter}.md`;
      counter++;
    }
    const newRelPath = dir ? `${dir}${separator}${copyName}` : copyName;
    const createRes = await window.fileAPI.createWorkspaceItem(newRelPath, 'file');
    if (createRes && createRes.path) {
      await window.fileAPI.save({ filePath: createRes.path, content: fileRes.content });
      await refreshWorkspaceTree();
      openFilePath(createRes.path, fileRes.content);
    }
  } catch (error) {
    alert(`Unable to duplicate file: ${error.message}`);
  }
}

fileTreeUI = new FileTreeUI({
  container: document.getElementById('sidebar'),
  onOpenFolder: openWorkspaceFolder,
  onOpenFile: openWorkspaceFile,
  onCreate: createWorkspaceItem,
  onRename: renameWorkspaceItem,
  onDelete: deleteWorkspaceItem,
  onDuplicate: duplicateWorkspaceItem,
  onRefresh: refreshWorkspaceTree,
  onToggleSidebar: toggleSidebar,
  onOpenExtension: openExtensionDetail,
});
const utilityPane = new UtilityPane({
  pane: document.getElementById('utility-pane'),
  splitter: document.getElementById('utility-pane-splitter'),
  activityBar: document.getElementById('utility-activity-bar'),
});

const floatingWidgetManager = new FloatingWidgetManager({
  container: document.getElementById('floating-widget-layer'),
  commandRegistry: {
    registerCommand: (id, def) => CommandRegistry.registerCommand(id, def),
    unregisterCommand: (id) => CommandRegistry.unregisterCommand(id),
    execute: (id) => {
      const ok = CommandRegistry.execute(id, view, view.state);
      view.focus();
      return ok;
    },
  },
  onAction: (channel, data) => {
    window.pluginManager?.emit?.(channel, data);
  },
});
window.floatingWidgetManager = floatingWidgetManager;

// Settings Dialog
const settingsDialog = new SettingsDialog();
settingsDialog.registerTab(generalTab);
settingsDialog.registerTab(appearanceTab);
settingsDialog.registerTab(pluginsTab);
settingsDialog.registerTab(shortcutsTab);
settingsDialog.registerTab(privacyTab);
settingsDialog.registerTab(aboutTab);

// Expose settings API for opening dialog from side nav
window.settingsDialogUI = settingsDialog;
if (window.settingsAPI) {
  window.settingsAPI.open = () => settingsDialog.open();
  window.settingsAPI.close = () => settingsDialog.close();
} else {
  window.settingsAPI = {
    open: () => settingsDialog.open(),
    close: () => settingsDialog.close(),
  };
}
if (window.settingsAPI?.onOpen) {
  window.settingsAPI.onOpen(() => settingsDialog.open());
}
if (window.settingsAPI?.onClose) {
  window.settingsAPI.onClose(() => settingsDialog.close());
}

// Expose theme/accent functions for tabs (uses existing localStorage system)
window.themeControls = {
  getTheme: () => currentTheme,
  setTheme: (theme) => applyTheme(theme),
  getAccent: () => currentAccent,
  setAccent: (name) => applyAccent(name),
  getAccents: () => ACCENTS,
  getPalettes: () => PALETTES,
  getThemes: () => THEMES,
  applyCustomColor: (key, value) => document.documentElement.style.setProperty(key, value),
};

// Also expose dialog instance directly as fallback
window.settingsDialog = settingsDialog;

window.fileAPI?.onWorkspaceChange?.((change) => {
  handleWorkspaceChange(change).catch(error =>
    console.error('Failed to process workspace change:', error));
});

let sidebarWidth = 290;
function toggleSidebar() {
  document.body.classList.toggle('sidebar-collapsed');
  const collapsed = document.body.classList.contains('sidebar-collapsed');
  const navButton = document.querySelector('.sidebar-nav-button');
  if (navButton) {
    navButton.title = collapsed ? 'Expand workspace' : 'Collapse workspace';
    navButton.setAttribute('aria-label', navButton.title);
    navButton.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  }
}

const sidebarSplitter = document.getElementById('sidebar-splitter');
sidebarSplitter.addEventListener('pointerdown', (event) => {
  if (document.body.classList.contains('zen')) return;
  event.preventDefault();
  sidebarSplitter.setPointerCapture(event.pointerId);
  const layoutLeft = document.getElementById('workspace-layout').getBoundingClientRect().left;
  const move = (moveEvent) => {
    sidebarWidth = Math.max(150, Math.min(520, moveEvent.clientX - layoutLeft));
    const sidebar = document.getElementById('sidebar');
    sidebar.style.width = `${sidebarWidth}px`;
    sidebar.style.flexBasis = `${sidebarWidth}px`;
  };
  const finish = () => {
    sidebarSplitter.removeEventListener('pointermove', move);
    sidebarSplitter.removeEventListener('pointerup', finish);
    sidebarSplitter.removeEventListener('pointercancel', finish);
  };
  sidebarSplitter.addEventListener('pointermove', move);
  sidebarSplitter.addEventListener('pointerup', finish, { once: true });
  sidebarSplitter.addEventListener('pointercancel', finish, { once: true });
});

sidebarSplitter.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  sidebarWidth = Math.max(150, Math.min(520, sidebarWidth + (event.key === 'ArrowRight' ? 16 : -16)));
  const sidebar = document.getElementById('sidebar');
  sidebar.style.width = `${sidebarWidth}px`;
  sidebar.style.flexBasis = `${sidebarWidth}px`;
});

let currentActiveId = null;
tabManager.onChange(() => {
  const active = tabManager.activeDocument;
  const newId = active ? active.id : null;
  if (newId !== currentActiveId) {
    const prevDoc = tabManager.get(currentActiveId);
    currentActiveId = newId;
    switchDocument(prevDoc, active);
  }
  tabBarUI.render();
  fileTreeUI?.setActivePath(active?.path);
});

// Freeze decoration rebuilds during pointer drag-select, then
// rebuild exactly once after the drag settles. Only flag as dragging
// when the pointer actually moves, so single clicks position the cursor
// immediately without delayed decoration shifts.
let pointerDown = false;
let startX = 0;
let startY = 0;

view.scrollDOM.addEventListener('mousedown', e => {
  if (e.button === 0) {
    interaction.pointerDown = true;
    pointerDown = true;
    startX = e.clientX;
    startY = e.clientY;
  }
}, true);

window.addEventListener('mousemove', e => {
  if (!pointerDown) return;
  if (!interaction.dragging) {
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (dx * dx + dy * dy > 9) {
      interaction.dragging = true;
    }
  }
}, true);

window.addEventListener('mouseup', () => {
  interaction.pointerDown = false;
  pointerDown = false;
  if (!interaction.dragging) {
    requestAnimationFrame(() => {
      if (!view.dom.isConnected) return;
      view.dispatch({ effects: refreshEffect.of(null) });
    });
    return;
  }
  interaction.dragging = false;
  requestAnimationFrame(() => {
    if (!view.dom.isConnected) return;
    view.dispatch({ effects: refreshEffect.of(null) });
  });
}, true);

// ── Placeholder ───────────────────────────────────────────────────────────────
function updatePlaceholder() {
  const editorEl = document.getElementById('editor');
  if (!editorEl) return;
  const isEmpty = (typeof view !== 'undefined' && view) ? view.state.doc.length === 0 : true;
  editorEl.classList.toggle('empty', isEmpty);
}

// ── Window controls ───────────────────────────────────────────────────────────
document.getElementById('btn-min').addEventListener('click', () => window.windowAPI.minimize());
document.getElementById('btn-max').addEventListener('click', () => window.windowAPI.maximize());
document.getElementById('btn-close').addEventListener('click', () => window.windowAPI.close());

if (window.windowAPI?.onMaximizedChange) {
  const maxIcon = '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true"><path stroke="currentColor" stroke-width="1" d="M1.5 1.5h7v7h-7z"/></svg>';
  const restoreIcon = '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true"><path stroke="currentColor" stroke-width="1" d="M3.5 1.5h5v5h-1v-4h-4zm-2 2h5v5h-5z"/></svg>';
  window.windowAPI.onMaximizedChange((isMax) => {
    const btnMax = document.getElementById('btn-max');
    if (btnMax) {
      btnMax.innerHTML = isMax ? restoreIcon : maxIcon;
      btnMax.title = isMax ? 'Restore' : 'Maximize';
      btnMax.setAttribute('aria-label', isMax ? 'Restore' : 'Maximize');
    }
  });
}

// ── Command Registry ──────────────────────────────────────────────────────────
// File commands
CommandRegistry.registerCommand('file:new', {
  label: 'New File',
  shortcut: 'Ctrl+N',
  run: () => newFile(),
  enabled: () => true,
});

CommandRegistry.registerCommand('plugins:install', {
  label: 'Install Plugin from Folder...',
  section: 'plugins',
  run: async () => {
    try {
      const result = await window.pluginManager.installFromFolder();
      if (result?.canceled) return;
      if (!result?.success) {
        alert(`Plugin installation failed: ${result?.error || 'Unknown error'}`);
        return;
      }
      alert(`Plugin "${result.pluginId}" installed.`);
    } catch (error) {
      alert(`Plugin installation failed: ${error.message}`);
    }
  },
  enabled: () => true,
});

CommandRegistry.registerCommand('file:open', {
  label: 'Open File',
  shortcut: 'Ctrl+O',
  run: () => openFile(),
  enabled: () => true,
});

CommandRegistry.registerCommand('file:save', {
  label: 'Save',
  shortcut: 'Ctrl+S',
  run: () => saveFile(),
  enabled: () => tabManager.activeDocument?.viewType === 'markdown',
});

CommandRegistry.registerCommand('file:saveAs', {
  label: 'Save As',
  shortcut: 'Ctrl+Shift+S',
  run: () => saveAsFile(),
  enabled: () => tabManager.activeDocument?.viewType === 'markdown',
});

CommandRegistry.registerCommand('file:closeTab', {
  label: 'Close Tab',
  shortcut: 'Ctrl+W',
  run: () => {
    const active = tabManager.activeDocument;
    if (active) closeTab(active.id);
  },
  enabled: () => tabManager.count > 0,
});

CommandRegistry.registerCommand('view:nextTab', {
  label: 'Next Tab',
  shortcut: 'Ctrl+Tab',
  run: () => tabManager.next(),
  enabled: () => tabManager.count > 1,
});

CommandRegistry.registerCommand('view:prevTab', {
  label: 'Previous Tab',
  shortcut: 'Ctrl+Shift+Tab',
  run: () => tabManager.prev(),
  enabled: () => tabManager.count > 1,
});

CommandRegistry.registerCommand('file:quickOpen', {
  label: 'Quick Open',
  shortcut: 'Ctrl+P',
  run: () => showQuickOpen(),
  enabled: () => true,
});

// Edit commands
CommandRegistry.registerCommand('edit:undo', {
  label: 'Undo',
  shortcut: 'Ctrl+Z',
  run: () => {
    view.focus();
    undo(view);
  },
  enabled: () => true,
});

CommandRegistry.registerCommand('edit:redo', {
  label: 'Redo',
  shortcut: 'Ctrl+Y',
  run: () => {
    view.focus();
    redo(view);
  },
  enabled: () => true,
});

CommandRegistry.registerCommand('edit:cut', {
  label: 'Cut',
  shortcut: 'Ctrl+X',
  run: async () => {
    view.focus();
    if (!document.execCommand('cut')) {
      const { from, to } = view.state.selection.main;
      if (from !== to) {
        const text = view.state.sliceDoc(from, to);
        if (navigator.clipboard) {
          await navigator.clipboard.writeText(text);
        }
        view.dispatch({
          changes: { from, to, insert: '' },
          selection: { anchor: from },
        });
      }
    }
  },
  enabled: () => true,
});

CommandRegistry.registerCommand('edit:copy', {
  label: 'Copy',
  shortcut: 'Ctrl+C',
  run: async () => {
    view.focus();
    if (!document.execCommand('copy')) {
      const { from, to } = view.state.selection.main;
      if (from !== to) {
        const text = view.state.sliceDoc(from, to);
        if (navigator.clipboard) {
          await navigator.clipboard.writeText(text);
        }
      }
    }
  },
  enabled: () => true,
});

CommandRegistry.registerCommand('edit:paste', {
  label: 'Paste',
  shortcut: 'Ctrl+V',
  run: async () => {
    view.focus();
    if (!document.execCommand('paste')) {
      if (navigator.clipboard && navigator.clipboard.readText) {
        try {
          const text = await navigator.clipboard.readText();
          if (text) {
            const { from, to } = view.state.selection.main;
            view.dispatch({
              changes: { from, to, insert: text },
              selection: { anchor: from + text.length },
            });
          }
        } catch (err) {
          console.warn('Clipboard read failed:', err);
        }
      }
    }
  },
  enabled: () => true,
});

CommandRegistry.registerCommand('edit:selectAll', {
  label: 'Select All',
  shortcut: 'Ctrl+A',
  run: () => {
    view.focus();
    selectAll(view);
  },
  enabled: () => true,
});

CommandRegistry.registerCommand('edit:find', {
  label: 'Find & Replace',
  shortcut: 'Ctrl+F',
  run: () => {
    view.focus();
    toggleSearchPanel();
  },
  enabled: () => true,
});

// Insert commands
CommandRegistry.registerCommand('insert:bold', {
  label: 'Bold',
  shortcut: 'Ctrl+Shift+B',
  run: () => wrapSelection(view, { open: '**', close: '**', placeholder: 'bold text' }),
  enabled: () => true,
});

CommandRegistry.registerCommand('insert:italic', {
  label: 'Italic',
  shortcut: 'Ctrl+I',
  run: () => wrapSelection(view, { open: '*', close: '*', placeholder: 'italic text' }),
  enabled: () => true,
});

CommandRegistry.registerCommand('insert:strikethrough', {
  label: 'Strikethrough',
  shortcut: 'Ctrl+Shift+X',
  run: () => wrapSelection(view, { open: '~~', close: '~~', placeholder: 'strikethrough text' }),
  enabled: () => true,
});

CommandRegistry.registerCommand('insert:inlineCode', {
  label: 'Inline Code',
  shortcut: 'Ctrl+`',
  run: () => wrapSelection(view, { open: '`', close: '`', placeholder: 'code' }),
  enabled: () => true,
});

CommandRegistry.registerCommand('insert:codeBlock', {
  label: 'Code Block',
  shortcut: 'Ctrl+Shift+C',
  run: () => insertCodeBlock(view),
  enabled: () => true,
});

CommandRegistry.registerCommand('insert:link', {
  label: 'Link',
  shortcut: 'Ctrl+K',
  run: () => insertLink(view),
  enabled: () => true,
});

CommandRegistry.registerCommand('insert:image', {
  label: 'Image',
  shortcut: 'Ctrl+Shift+I',
  run: () => insertImage(view),
  enabled: () => true,
});

CommandRegistry.registerCommand('insert:table', {
  label: 'Table',
  run: () => insertTable(view),
  enabled: () => true,
});

CommandRegistry.registerCommand('insert:callout', {
  label: 'Callout',
  run: () => insertCallout(view),
  enabled: () => true,
});

function insertFrontmatterProperty(v) {
  const fullText = v.state.doc.toString();
  const extracted = extractFrontmatter(fullText);

  if (extracted.hasFrontmatter) {
    const entries = extracted.entries.slice();
    let keyName = 'property';
    let k = 1;
    while (entries.some(e => e.key === keyName)) {
      keyName = `property_${k++}`;
    }
    entries.push({ key: keyName, value: '', type: 'text' });
    const newYaml = stringifyFrontmatter(entries, true);
    const trailingNewline = (extracted.to < fullText.length && !fullText.slice(extracted.to).startsWith('\n')) ? '\n' : '';
    v.dispatch({
      changes: { from: extracted.from, to: extracted.to, insert: newYaml + trailingNewline },
      userEvent: 'input.frontmatter',
    });
  } else {
    const template = '---\ntags: []\n---\n\n';
    v.dispatch({
      changes: { from: 0, to: 0, insert: template },
      selection: { anchor: 4 },
      userEvent: 'input.frontmatter',
    });
    v.focus();
  }
}

CommandRegistry.registerCommand('insert:property', {
  label: 'Property',
  shortcut: 'Ctrl+;',
  run: () => insertFrontmatterProperty(view),
  enabled: () => true,
});

CommandRegistry.registerCommand('insert:mathInline', {
  label: 'Math (Inline)',
  shortcut: 'Ctrl+Shift+M',
  run: () => wrapSelection(view, { open: '$', close: '$', placeholder: 'x' }),
  enabled: () => true,
});

CommandRegistry.registerCommand('insert:mathBlock', {
  label: 'Math (Block)',
  run: () => insertMathBlock(view),
  enabled: () => true,
});

CommandRegistry.registerCommand('insert:footnote', {
  label: 'Footnote',
  run: () => wrapSelection(view, { open: '[^', close: ']', placeholder: '1' }),
  enabled: () => true,
});

CommandRegistry.registerCommand('insert:hr', {
  label: 'Horizontal Rule',
  run: () => insertHorizontalRule(view),
  enabled: () => true,
});

CommandRegistry.registerCommand('insert:quote', {
  label: 'Quote',
  run: () => toggleLinePrefix(view, '> '),
  enabled: () => true,
});

CommandRegistry.registerCommand('insert:taskList', {
  label: 'Task List',
  run: () => toggleLinePrefix(view, '- [ ] '),
  enabled: () => true,
});

CommandRegistry.registerCommand('insert:heading1', {
  label: 'Heading 1',
  run: () => toggleHeading(view, 1),
  enabled: () => true,
});

CommandRegistry.registerCommand('insert:heading2', {
  label: 'Heading 2',
  run: () => toggleHeading(view, 2),
  enabled: () => true,
});

CommandRegistry.registerCommand('insert:heading3', {
  label: 'Heading 3',
  run: () => toggleHeading(view, 3),
  enabled: () => true,
});

// Export commands
CommandRegistry.registerCommand('export:pdf', {
  label: 'Export PDF',
  run: async () => {
    const doc = tabManager.activeDocument;
    if (!doc) return;
    const result = await window.fileAPI.exportPDF(
      doc.getText(), document.body.className);
    if (result && result.error) alert('Export failed: ' + result.error);
  },
  enabled: () => tabManager.activeDocument?.viewType === 'markdown',
});

CommandRegistry.registerCommand('export:html', {
  label: 'Export HTML',
  run: async () => {
    const doc = tabManager.activeDocument;
    if (!doc) return;
    const result = await window.fileAPI.exportHTML(
      doc.getText(), document.body.className);
    if (result && result.error) alert('Export failed: ' + result.error);
  },
  enabled: () => tabManager.activeDocument?.viewType === 'markdown',
});

// View commands
CommandRegistry.registerCommand('view:settings', {
  label: 'Settings',
  run: () => showSettings(),
  enabled: () => true,
});

CommandRegistry.registerCommand('view:zen', {
  label: 'Distraction-free',
  shortcut: 'F11',
  run: () => {
    document.body.classList.toggle('zen');
  },
  enabled: () => true,
});

CommandRegistry.registerCommand('view:toggleSidebar', {
  label: 'Toggle Sidebar',
  shortcut: 'Ctrl+B',
  run: toggleSidebar,
  enabled: () => true,
});

CommandRegistry.registerCommand('workspace:openFolder', {
  label: 'Open Folder',
  run: openWorkspaceFolder,
  enabled: () => true,
});

CommandRegistry.registerCommand('workspace:close', {
  label: 'Close Workspace',
  run: closeWorkspace,
  enabled: () => Boolean(workspacePath),
});

CommandRegistry.registerCommand('window:close', {
  label: 'Close Window',
  run: closeWindow,
  enabled: () => true,
});

// ── Dropdown menus (File, Edit, Insert) ──────────────────────────────────────
const dropdownActionToCommand = {
  new: 'file:new',
  open: 'file:open',
  openFolder: 'workspace:openFolder',
  closeWorkspace: 'workspace:close',
  closeWindow: 'window:close',
  toggleSidebar: 'view:toggleSidebar',
  save: 'file:save',
  saveAs: 'file:saveAs',
  closeTab: 'file:closeTab',
  'file:closeTab': 'file:closeTab',
  quickOpen: 'file:quickOpen',
  find: 'edit:find',
  exportPDF: 'export:pdf',
  exportHTML: 'export:html',
  'insert:property': 'insert:property',
  zen: 'view:zen',
  'plugins:manage': 'plugins:manage',
  'plugins:install': 'plugins:install',
};

const dropdownMenus = [
  { btn: document.getElementById('file-menu-btn'), menu: document.getElementById('file-dropdown') },
  { btn: document.getElementById('edit-menu-btn'), menu: document.getElementById('edit-dropdown') },
  { btn: document.getElementById('insert-menu-btn'), menu: document.getElementById('insert-dropdown') },
];

function closeAllDropdowns() {
  dropdownMenus.forEach(({ menu }) => menu?.classList.add('hidden'));
}

dropdownMenus.forEach(({ btn, menu }) => {
  if (!btn || !menu) return;

  btn.addEventListener('click', e => {
    e.stopPropagation();
    const isHidden = menu.classList.contains('hidden');
    closeAllDropdowns();
    if (isHidden) menu.classList.remove('hidden');
  });

  // Hover switching between menus if one is already open
  btn.addEventListener('mouseenter', () => {
    const anyOpen = dropdownMenus.some(d => d.menu && !d.menu.classList.contains('hidden'));
    if (anyOpen) {
      closeAllDropdowns();
      menu.classList.remove('hidden');
    }
  });

  menu.addEventListener('click', e => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (!action) return;
    closeAllDropdowns();
    const commandId = dropdownActionToCommand[action] || action;
    CommandRegistry.execute(commandId, view, view.state);
  });
});

document.addEventListener('click', () => closeAllDropdowns());

// ── Welcome screen ────────────────────────────────────────────────────────────
const welcome = document.getElementById('welcome');

async function showWelcome() {
  const recents = await window.fileAPI.getRecents();
  const list  = document.getElementById('welcome-recents-list');
  const empty = document.getElementById('welcome-recents-empty');
  list.innerHTML = '';

  if (recents.length === 0) {
    empty.classList.remove('hidden');
  } else {
    empty.classList.add('hidden');
    recents.forEach(filePath => {
      const name = filePath.split(/[\\/]/).pop();
      const dir  = filePath.split(/[\\/]/).slice(0, -1).join('\\');
      const li = document.createElement('li');
      li.innerHTML = `<span class="wr-name">${name}</span><span class="wr-path">${dir}</span>`;
      li.addEventListener('click', () => openRecentFile(filePath));
      list.appendChild(li);
    });
  }
  if (!tabManager.activeDocument) {
    welcome.classList.remove('hidden');
  }
}

function hideWelcome() {
  welcome.classList.add('hidden');
}

document.getElementById('welcome-actions').addEventListener('click', e => {
  const action = e.target.closest('[data-action]')?.dataset.action;
  if (!action) return;
  if (action === 'new')  newFile();
  if (action === 'open') openFile();
});

// ── Quick open ────────────────────────────────────────────────────────────────
const quickOpen = document.getElementById('quick-open');
let focusedRecentIndex = -1;

async function showQuickOpen() {
  const recents = await window.fileAPI.getRecents();
  const list = document.getElementById('recents-list');
  const empty = document.getElementById('recents-empty');
  list.innerHTML = '';
  focusedRecentIndex = -1;

  if (recents.length === 0) {
    empty.classList.remove('hidden');
  } else {
    empty.classList.add('hidden');
    recents.forEach((filePath, i) => {
      const name = filePath.split(/[\\/]/).pop();
      const dir  = filePath.split(/[\\/]/).slice(0, -1).join('/');
      const li = document.createElement('li');
      li.innerHTML = `<span class="recent-name">${name}</span><span class="recent-path">${dir}</span>`;
      li.addEventListener('click', () => openRecentFile(filePath));
      list.appendChild(li);
    });
  }

  quickOpen.classList.remove('hidden');
}

function hideQuickOpen() {
  quickOpen.classList.add('hidden');
  if (tabManager.activeDocument) view.focus();
}

async function openRecentFile(filePath) {
  hideQuickOpen();
  const existing = tabManager.getByPath(filePath);
  if (existing) {
    hideWelcome();
    tabManager.setActive(existing.id);
    return;
  }
  const result = await window.fileAPI.openPath(filePath);
  if (result.canceled || !result.filePath) return;
  openFilePath(result.filePath, result.content);
}

// Action buttons inside overlay
document.getElementById('quick-open-actions').addEventListener('click', e => {
  const action = e.target.closest('[data-action]')?.dataset.action;
  if (!action) return;
  hideQuickOpen();
  if (action === 'new')  newFile();
  if (action === 'open') openFile();
});

// Dismiss on backdrop click
quickOpen.addEventListener('click', e => {
  if (e.target === quickOpen) hideQuickOpen();
});

// Keyboard nav inside overlay
quickOpen.addEventListener('keydown', e => {
  const items = [...document.querySelectorAll('#recents-list li')];
  if (e.key === 'Escape') { hideQuickOpen(); return; }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    focusedRecentIndex = Math.min(focusedRecentIndex + 1, items.length - 1);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    focusedRecentIndex = Math.max(focusedRecentIndex - 1, 0);
  } else if (e.key === 'Enter' && focusedRecentIndex >= 0) {
    items[focusedRecentIndex]?.click();
    return;
  }
  items.forEach((li, i) => li.classList.toggle('focused', i === focusedRecentIndex));
  items[focusedRecentIndex]?.scrollIntoView({ block: 'nearest' });
});

// ── Zen mode ──────────────────────────────────────────────────────────────────
document.addEventListener('keydown', e => {
  if (e.defaultPrevented) return;
  if (e.key === 'F11') { e.preventDefault(); CommandRegistry.execute('view:zen', view, view.state); }
});

// Global key shortcuts for Find, Tab navigation, and Tab closing
window.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const key = e.key.toLowerCase();
  if (key === 'p' && e.shiftKey) {
    e.preventDefault();
    e.stopPropagation();
    CommandRegistry.execute('plugins:manage', view, view.state);
  } else if (key === 'b' && !e.shiftKey) {
    e.preventDefault();
    e.stopPropagation();
    CommandRegistry.execute('view:toggleSidebar', view, view.state);
  } else if (key === 'f' || key === 'h') {
    e.preventDefault();
    e.stopPropagation();
    CommandRegistry.execute('edit:find', view, view.state);
  } else if (key === 'w') {
    e.preventDefault();
    e.stopPropagation();
    CommandRegistry.execute('file:closeTab', view, view.state);
  } else if (e.key === 'Tab') {
    e.preventDefault();
    e.stopPropagation();
    if (e.shiftKey) {
      CommandRegistry.execute('view:prevTab', view, view.state);
    } else {
      CommandRegistry.execute('view:nextTab', view, view.state);
    }
  }
}, true);

// ── Click-to-focus / links ──────────────────────────────────────────────────
document.getElementById('editor-wrap').addEventListener('click', async e => {
  if (e.ctrlKey) {
    const handledNote = await handleNoteLinkClick(e, view);
    if (handledNote) return;
    const handledMarkdown = handleMarkdownLinkClick(e, view);
    if (handledMarkdown) return;
  }
  const t = e.target;
  const cls = t && t.classList;
  // Clicking the scroller's padding (below the last line) should focus the
  // editor too; that area used to belong to the scrolling wrapper.
  if (t === e.currentTarget || t === document.getElementById('editor') ||
      (cls && (cls.contains('cm-scroller') || cls.contains('cm-content')))) {
    view.focus();
  }
});

// ── Word / reading time count ─────────────────────────────────────────────────
function updateWordCount() {
  const el = document.getElementById('word-count');
  if (!el) return;
  if (typeof view === 'undefined' || !view
    || tabManager.activeDocument?.viewType !== 'markdown') {
    el.textContent = '';
    return;
  }
  const text = view.state.doc.toString();
  const words = text.trim() === '' ? 0 : text.trim().split(/\s+/).length;
  const mins  = Math.ceil(words / 200);
  const label = words === 0 ? '' : `${words.toLocaleString()} words · ${mins} min read`;
  el.textContent = label;
}

updateAppName();
updatePlaceholder();
updateWordCount();
updateDocumentTitleInput();

// Load theme, accent, and custom colors from new APIs
async function loadAppearanceSettings() {
  try {
    let savedTheme = null;
    try { savedTheme = await window.themeAPI?.getTheme?.(); } catch (_) {}
    if (!savedTheme) {
      try { savedTheme = await window.settingsAPI?.get?.('theme'); } catch (_) {}
    }
    if (savedTheme) {
      currentTheme = savedTheme;
    } else {
      const storedTheme = localStorage.getItem('fm-theme');
      if (storedTheme) currentTheme = storedTheme;
    }

    let savedAccent = null;
    try { savedAccent = await window.settingsAPI?.get?.('accent'); } catch (_) {}
    if (savedAccent && ACCENTS[savedAccent]) {
      currentAccent = savedAccent;
    } else {
      const storedAccent = localStorage.getItem('fm-accent');
      if (storedAccent && ACCENTS[storedAccent]) currentAccent = storedAccent;
    }

    let customColors = null;
    try { customColors = await window.themeAPI?.getCustomColors?.(); } catch (_) {}
    if (!customColors) {
      try { customColors = await window.settingsAPI?.get?.('customColors'); } catch (_) {}
    }
    if (customColors && typeof customColors === 'object') {
      for (const [key, value] of Object.entries(customColors)) {
        document.documentElement.style.setProperty(key, value);
      }
    }

    applyTheme(currentTheme);
  } catch (e) {
    console.warn('Failed to load appearance settings:', e);
    const storedTheme = localStorage.getItem('fm-theme');
    if (storedTheme) currentTheme = storedTheme;
    const storedAccent = localStorage.getItem('fm-accent');
    if (storedAccent) currentAccent = storedAccent;
    applyTheme(currentTheme);
  }
}

loadAppearanceSettings();

// ── Plugin System Integration ──────────────────────────────────────────────────
const slashCommands = new Map();
async function initPlugins() {
  if (!window.pluginManager) {
    console.warn('[editor] Plugin API not available');
    return;
  }
  const registeredSidebarPanels = new Map();
  const sidebarPanelInstanceId = (pluginId, panelId) => `${pluginId}:${panelId}`;

  // Apply plugin stylesheets
  async function applyPluginStyles() {
    if (!window.pluginManager) return;
    const css = await window.pluginManager.getStylesheets();
    if (css) {
      let styleEl = document.getElementById('fm-plugin-styles');
      if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = 'fm-plugin-styles';
        document.head.appendChild(styleEl);
      }
      styleEl.textContent = css;
    }
  }

  // Build plugins menu
  function buildPluginsMenu(plugins) {
    const container = document.getElementById('plugins-menu-items');
    if (!container) return;
    container.innerHTML = '';

    if (!plugins) return;

    for (const plugin of plugins) {
      const btn = document.createElement('button');
      const state = plugin.active ? 'enabled' : plugin.enabled ? 'loading' : plugin.error ? 'error' : 'disabled';
      btn.textContent = `${plugin.name} v${plugin.version} (${state})`;
      btn.title = plugin.error || `${plugin.name} is ${state}`;
      btn.style.opacity = plugin.enabled ? '1' : '0.5';
      btn.addEventListener('click', async () => {
        if (plugin.enabled) {
          await window.pluginManager.disable(plugin.name);
        } else {
          await window.pluginManager.enable(plugin.name);
        }
      });
      container.appendChild(btn);
    }

    if (plugins.length === 0) {
      const empty = document.createElement('div');
      empty.style.cssText = 'padding: 8px 12px; color: var(--muted); font-size: 12px;';
      empty.textContent = 'No plugins installed';
      container.appendChild(empty);
    }
  }

  // Listen for plugin events
  window.pluginManager.onPluginsReady((plugins) => {
    console.log('[editor] Plugins ready:', plugins);
    // Extend pluginManager with getPlugins instead of replacing the whole object
    window.pluginManager.getPlugins = () => plugins;
    applyPluginStyles();
    buildPluginsMenu(plugins);
  });

  window.pluginManager.onPluginsChanged((plugins) => {
    console.log('[editor] Plugins changed:', plugins);
    applyPluginStyles();
    buildPluginsMenu(plugins);
    const active = tabManager.activeDocument;
    if (active?.viewType === 'extension') {
      const match = Array.isArray(plugins)
        ? plugins.find(p => p.name === active.viewData?.id)
        : null;
      active.viewData = {
        ...active.viewData,
        installed: Boolean(match),
        active: Boolean(match?.active),
        error: match?.error || null,
        version: match?.version || active.viewData?.registryVersion || active.viewData?.version,
        permissions: match?.permissions || active.viewData?.permissions || [],
      };
      renderCustomView(active);
    } else if (active?.viewType === 'markdown') {
      // Restore editor focus after plugin changes to prevent input freeze
      setTimeout(() => view.focus(), 0);
    }
  });

  window.uiAPI?.onRegisterSidebarPanel?.((panel) => {
    const instanceId = sidebarPanelInstanceId(panel.pluginId, panel.id);
    const registeredPanel = { ...panel, instanceId };
    const previous = registeredSidebarPanels.get(instanceId);
    if (previous?.location === 'left') fileTreeUI.unregisterPanel(panel.pluginId, [panel.id]);
    else if (previous) utilityPane.unregisterPanel(panel.pluginId, [panel.id]);
    registeredSidebarPanels.set(instanceId, registeredPanel);
    if (panel.location === 'left') fileTreeUI.registerPanel(registeredPanel);
    else utilityPane.registerPanel(registeredPanel);
  });
  window.uiAPI?.onRemoveSidebarPanel?.(({ panelId, pluginId }) => {
    const instanceId = sidebarPanelInstanceId(pluginId, panelId);
    const panel = registeredSidebarPanels.get(instanceId);
    registeredSidebarPanels.delete(instanceId);
    if (panel?.location === 'left') fileTreeUI.unregisterPanel(pluginId, [panelId]);
    else utilityPane.unregisterPanel(pluginId, [panelId]);
  });
  window.uiAPI?.onRegisterCustomView?.((view) => {
    registeredCustomViews.set(customViewKey(view.pluginId, view.id), view);
    const active = tabManager.activeDocument;
    if (active?.viewData?.pluginId === view.pluginId && active?.viewData?.viewId === view.id) {
      renderCustomView(active);
    }
  });
  window.uiAPI?.onRemoveCustomView?.(({ viewId, pluginId }) => {
    registeredCustomViews.delete(customViewKey(pluginId, viewId));
    const active = tabManager.activeDocument;
    if (active?.viewData?.pluginId === pluginId && active?.viewData?.viewId === viewId) {
      renderCustomView(active);
    }
  });
  window.uiAPI?.onOpenCustomView?.(({ pluginId, viewId, name, state }) => {
    const view = registeredCustomViews.get(customViewKey(pluginId, viewId));
    if (!view) {
      console.error(`Cannot open unregistered custom view "${pluginId}:${viewId}"`);
      return;
    }
    const doc = new Document({
      name: name || view.name,
      viewType: `plugin:${pluginId}:${viewId}`,
      viewData: { pluginId, viewId, state: state ?? null },
    });
    tabManager.add(doc, true);
    sessionManager.scheduleSave();
  });
  window.addEventListener('message', (event) => {
    const active = tabManager.activeDocument;
    const frame = document.getElementById('custom-view').querySelector('iframe');
    if (!active || active.viewType === 'markdown' || !frame || event.source !== frame.contentWindow) return;
    if (event.data?.type !== 'flowmark:custom-view:state'
      || event.data.viewId !== active.viewData?.viewId) return;

    let serializedState;
    try {
      serializedState = JSON.stringify(event.data.state);
    } catch (error) {
      console.warn('Ignoring non-serializable custom view state:', error);
      return;
    }
    if (typeof serializedState !== 'string'
      || new TextEncoder().encode(serializedState).length > 262144) {
      console.warn('Ignoring custom view state larger than 256 KB');
      return;
    }
    active.viewData = { ...active.viewData, state: JSON.parse(serializedState) };
    sessionManager.scheduleSave();
  });
  window.uiAPI?.onRegisterSlashCommand?.((pluginId, command) => {
    console.log(`[editor] Received slash command: ${command.id} from ${pluginId}`);
    slashCommands.set(command.id, { ...command, pluginId });
  });
  window.uiAPI?.onRemoveSlashCommand?.((_pluginId, commandId) => {
    console.log(`[editor] Removed slash command: ${commandId}`);
    slashCommands.delete(commandId);
  });
  window.uiAPI?.onRegisterFloatingWidget?.((widget) => {
    floatingWidgetManager.registerWidget(widget);
  });
  window.uiAPI?.onRegisterFloatingToolbar?.((toolbar) => {
    floatingWidgetManager.registerToolbar(toolbar);
  });
  window.uiAPI?.onRemoveFloatingWidget?.(({ widgetId }) => {
    floatingWidgetManager.removeWidget(widgetId);
  });
  window.uiAPI?.onToggleFloatingWidget?.(({ widgetId, visible }) => {
    floatingWidgetManager.toggleWidget(widgetId, visible);
  });

  // Apply markdown transforms before save
  const originalSave = window.fileAPI.save;
  window.fileAPI.save = async function(contentOrOpts, maybeContent) {
    let content, opts;
    if (typeof contentOrOpts === 'string') {
      content = contentOrOpts;
    } else if (contentOrOpts && typeof contentOrOpts === 'object') {
      content = contentOrOpts.content || '';
      opts = { ...contentOrOpts };
      delete opts.content;
    }
    if (window.pluginManager && typeof window.pluginManager.applyMarkdownTransforms === 'function' && content) {
      content = window.pluginManager.applyMarkdownTransforms(content, {
        filePath: tabManager.activeDocument?.path
      });
    }
    if (opts) {
      return originalSave({ ...opts, content });
    }
    return originalSave(content);
  };

  // Emit editor update events for plugins
  let currentViewRef = view;
  Object.defineProperty(window, 'view', {
    get: () => currentViewRef,
    set: (v) => { currentViewRef = v; }
  });

  // Emit tab change events
  const originalSetActive = tabManager.setActive.bind(tabManager);
  tabManager.setActive = function(id) {
    originalSetActive(id);
    const doc = tabManager.activeDocument;
    if (doc) {
      window.dispatchEvent(new CustomEvent('tab:changed', { detail: doc }));
      window.pluginManager.emit?.('tab:changed', doc);
    }
  };

  // Emit editor update events
  setInterval(() => {
    if (view && window.pluginManager) {
      window.pluginManager.emit?.('editor:update', view);
    }
  }, 2000);

  // Apply plugin stylesheets on theme change
  const originalApplyTheme = applyTheme;
  applyTheme = function(theme) {
    originalApplyTheme(theme);
    applyPluginStyles();
  };

  // Handle plugin UI events (from sandboxed plugins via main)
  window.uiAPI?.onAddMenuItem((section, item, pluginId) => {
    const menu = document.querySelector(`[data-menu-section="${section}"]`)
      || document.getElementById(`${section}-dropdown`);
    if (!menu || !item) return;
    if (menu.querySelector(`[data-action="${item.id}"]`)) return;   // already added
    const btn = document.createElement('button');
    btn.textContent = item.label;
    btn.dataset.action = item.id;   // the dropdown's own click handler runs it
    btn.dataset.pluginId = pluginId;
    menu.appendChild(btn);
  });

  window.uiAPI?.onRemoveMenuItem(({ itemId, pluginId }) => {
    document.querySelectorAll('button[data-plugin-id]').forEach((button) => {
      if (button.dataset.pluginId === pluginId && button.dataset.action === itemId) {
        button.remove();
      }
    });
  });

  window.uiAPI?.onRegisterCommand((pluginId, command) => {
    console.log('[editor] Plugin registering command:', pluginId, command);
    if (command && command.id) {
      CommandRegistry.registerCommand(command.id, {
        label: command.label || command.id,
        shortcut: command.shortcut,
        section: command.section,
        run: () => window.pluginManager.invokeCommand(pluginId, command.id),
        enabled: () => true,
      });
    }
  });

  window.uiAPI?.onSetStatusBar((text, options = {}) => {
    const statusEl = document.getElementById('status-bar-text');
    if (statusEl) {
      // If pluginId provided, prefix with plugin name
      const prefix = options.pluginId ? `[${options.pluginId}] ` : '';
      statusEl.textContent = prefix + text;
    }
  });

  window.uiAPI?.onShowNotification((title, body, options = {}) => {
    console.log('[editor] Plugin notification:', title, body, options);
    // Could use native notification API or custom toast
    if (Notification.permission === 'granted') {
      new Notification(title, { body });
    } else if (Notification.permission !== 'denied') {
      Notification.requestPermission().then(perm => {
        if (perm === 'granted') new Notification(title, { body });
      });
    }
  });

  window.uiAPI?.onPluginDisabled?.(({
    pluginId, commands, sidebarPanels, customViews, slashCommands: pluginSlashCommands,
    floatingWidgets,
  }) => {
    // Clear status bar if this plugin set it
    const statusEl = document.getElementById('status-bar-text');
    if (statusEl && statusEl.textContent.startsWith(`[${pluginId}]`)) {
      statusEl.textContent = '';
    }
    // Remove menu items
    document.querySelectorAll('button[data-plugin-id]').forEach((button) => {
      if (button.dataset.pluginId === pluginId) button.remove();
    });
    // Unregister commands
    if (Array.isArray(commands)) {
      for (const id of commands) {
        CommandRegistry.unregisterCommand(id);
      }
    }
    for (const [id, panel] of registeredSidebarPanels) {
      if (panel.pluginId === pluginId) registeredSidebarPanels.delete(id);
    }
    fileTreeUI.unregisterPanel(pluginId, Array.isArray(sidebarPanels) ? sidebarPanels : []);
    utilityPane.unregisterPanel(pluginId, Array.isArray(sidebarPanels) ? sidebarPanels : []);
    for (const viewId of Array.isArray(customViews) ? customViews : []) {
      registeredCustomViews.delete(customViewKey(pluginId, viewId));
    }
    const active = tabManager.activeDocument;
    if (active?.viewData?.pluginId === pluginId) renderCustomView(active);
    for (const [commandId, command] of slashCommands) {
      if (command.pluginId === pluginId) slashCommands.delete(commandId);
    }
    if (Array.isArray(pluginSlashCommands) && pluginSlashCommands.length) hideSlashMenu();

    // Clean up floating widgets
    if (Array.isArray(floatingWidgets)) {
      for (const id of floatingWidgets) {
        floatingWidgetManager.removeWidget(id);
      }
    }
    for (const [id, record] of floatingWidgetManager.widgets) {
      if (record.config?.pluginId === pluginId) {
        floatingWidgetManager.removeWidget(id);
      }
    }
  });

  window.settingsAPI?.onChange((key, value, options = {}) => {
    console.log('[editor] Plugin setting changed:', key, value, options);
    // Emit to pluginManager for any listeners
    window.pluginManager?.emit?.('setting:changed', { key, value, pluginId: options.pluginId });
  });

  const pluginsPanelEl = document.getElementById('plugins-panel');
  const pluginManagerPanel = new PluginManagerPanel({
    container: pluginsPanelEl,
    pluginManager: window.pluginManager,
    showConfirm,
    onClose: () => {
      view.focus();
    },
  });

  // Add Manage Plugins command
  CommandRegistry.registerCommand('plugins:manage', {
    label: 'Manage Plugins',
    shortcut: 'Ctrl+Shift+P',
    section: 'plugins',
    run: () => {
      settingsDialog.open('plugins');
    },
    enabled: () => true,
  });

  // Provide app API to plugin manager (for renderer-side plugins)
  if (window.pluginManager) {
    window.pluginManager._appAPI = {
      registerCommand: (id, def) => CommandRegistry.registerCommand(id, def),
      unregisterCommand: (id) => CommandRegistry.unregisterCommand(id),
      getCommand: (id) => CommandRegistry.getCommand(id),
      getAllCommands: () => CommandRegistry.getAllCommands(),
      executeCommand: (id, view, state) => CommandRegistry.execute(id, view, state),
      hasCommand: (id) => CommandRegistry.hasCommand(id),
      registerMarkdownTransform: (fn) => window.pluginManager.registerMarkdownTransform(fn),
      registerStylesheet: (css) => window.pluginManager.registerStylesheet(css),
      registerSetting: (key, defaultValue, metadata) => window.pluginManager.settings.register(key, defaultValue, metadata),
      getSetting: (key) => window.pluginManager.settings.get(key),
      setSetting: (key, value) => window.pluginManager.settings.set(key, value),
      getAllSettings: () => window.pluginManager.settings.getAll(),
      getSettingMetadata: (key) => window.pluginManager.settings.getMetadata(key),
      on: (event, handler) => window.pluginManager.on(event, handler),
      off: (event, handler) => window.pluginManager.off(event, handler),
      emit: (event, ...args) => window.pluginManager.emit(event, ...args),
      getPlugins: () => window.pluginManager.getPlugins(),
      getPath: () => window.pluginManager.settings.getPath?.() || '',
    };
  }
}

// ── Slash command & smart paste extension hooks ──────────────────────────────
let slashMenu = null;
let slashTriggerPos = null; // Position of the '/' trigger character
let dismissSlashListener = null;

function hideSlashMenu() {
  if (dismissSlashListener) {
    document.removeEventListener('mousedown', dismissSlashListener, true);
    dismissSlashListener = null;
  }
  slashMenu?.remove();
  slashMenu = null;
  slashTriggerPos = null;
}

function renderSlashItems(query = '') {
  if (!slashMenu) return;
  const q = query.trim().toLowerCase();
  const matches = Array.from(slashCommands.values()).filter(command => {
    if (!q) return true;
    const label = (command.label || '').toLowerCase();
    const id = (command.id || '').toLowerCase();
    return label.includes(q) || id.includes(q);
  });

  slashMenu.innerHTML = '';
  if (matches.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'fm-slash-empty';
    empty.textContent = 'No matching commands';
    slashMenu.appendChild(empty);
    return;
  }

  matches.forEach((command, idx) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = `fm-slash-item ${idx === 0 ? 'active' : ''}`;
    item.textContent = command.label;
    item.setAttribute('role', 'option');
    item.dataset.commandId = command.id;
    item.dataset.pluginId = command.pluginId;
    item.addEventListener('mousedown', (event) => {
      event.preventDefault();
      const triggerPos = slashTriggerPos;
      hideSlashMenu();
      // Pass the trigger position so the command can replace the '/' character
      window.pluginManager?.invokeSlashCommand?.(command.pluginId, command.id, triggerPos);
    });
    slashMenu.appendChild(item);
  });
}

function updateSlashPosition() {
  if (!slashMenu) return;
  const head = view.state.selection.main.head;
  const coords = view.coordsAtPos(head);
  if (coords) {
    slashMenu.style.left = `${coords.left}px`;
    slashMenu.style.top = `${coords.bottom + 4}px`;
  }
}

function updateSlashFilter() {
  if (!slashMenu || slashTriggerPos === null) return;
  const head = view.state.selection.main.head;
  if (head <= slashTriggerPos) {
    hideSlashMenu();
    return;
  }
  const triggerChar = view.state.doc.sliceString(slashTriggerPos, slashTriggerPos + 1);
  if (triggerChar !== '/') {
    hideSlashMenu();
    return;
  }
  const query = view.state.doc.sliceString(slashTriggerPos + 1, head);
  if (query.includes('\n') || query.includes(' ')) {
    hideSlashMenu();
    return;
  }
  renderSlashItems(query);
  updateSlashPosition();
}

function showSlashMenu() {
  hideSlashMenu();
  if (!slashCommands.size) return;
  // Capture the position of the '/' character (cursor is right after it)
  slashTriggerPos = view.state.selection.main.head - 1;
  slashMenu = document.createElement('div');
  slashMenu.className = 'fm-slash-menu';
  slashMenu.setAttribute('role', 'listbox');

  renderSlashItems('');

  document.body.appendChild(slashMenu);
  updateSlashPosition();

  dismissSlashListener = (e) => {
    if (slashMenu && !slashMenu.contains(e.target)) {
      hideSlashMenu();
    }
  };
  document.addEventListener('mousedown', dismissSlashListener, true);
}

view.contentDOM.addEventListener('keydown', (event) => {
  if (event.key === '/') {
    setTimeout(showSlashMenu, 0);
  } else if (slashMenu) {
    if (event.key === 'Escape') {
      event.preventDefault();
      hideSlashMenu();
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      const items = slashMenu.querySelectorAll('.fm-slash-item');
      if (items.length) {
        event.preventDefault();
        const active = slashMenu.querySelector('.fm-slash-item.active') || slashMenu.querySelector('.fm-slash-item');
        let idx = Array.from(items).indexOf(active);
        if (event.key === 'ArrowDown') idx = (idx + 1) % items.length;
        else idx = (idx - 1 + items.length) % items.length;
        items.forEach((it, i) => it.classList.toggle('active', i === idx));
        items[idx]?.scrollIntoView({ block: 'nearest' });
      }
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      const active = slashMenu.querySelector('.fm-slash-item.active') || slashMenu.querySelector('.fm-slash-item');
      if (active) {
        event.preventDefault();
        active.dispatchEvent(new MouseEvent('mousedown', { cancelable: true }));
      } else {
        hideSlashMenu();
      }
    } else {
      setTimeout(updateSlashFilter, 0);
    }
  }
});

view.contentDOM.addEventListener('paste', async (event) => {
  if (!window.pluginManager?.applySmartPaste) return;
  const data = event.clipboardData;
  const textPlain = data?.getData('text/plain') || '';
  const textHtml = data?.getData('text/html') || '';
  if (!textPlain && !textHtml) return;

  const result = await window.pluginManager.applySmartPaste({
    text: textPlain,
    html: textHtml,
  });
  const text = typeof result?.text === 'string'
    ? result.text
    : (typeof result === 'string' ? result : '');
  if (text && text !== textPlain) {
    event.preventDefault();
    const { from, to } = view.state.selection.main;
    view.dispatch({
      changes: { from, to, insert: text },
      selection: { anchor: from + text.length },
    });
    view.focus();
  }
});

async function openExternalFile(filePath) {
  if (!filePath) return false;
  hideQuickOpen();
  const existing = tabManager.getByPath(filePath);
  if (existing) {
    hideWelcome();
    tabManager.setActive(existing.id);
    view.focus();
    return true;
  }
  const result = await window.fileAPI.openPath(filePath);
  if (result.canceled || !result.filePath) return false;
  openFilePath(result.filePath, result.content);
  view.focus();
  return true;
}

async function initSession() {
  await initPlugins();
  const restored = await sessionManager.restore();

  let openedLaunchFile = false;
  if (window.fileAPI?.consumeLaunchFiles) {
    const launchFiles = await window.fileAPI.consumeLaunchFiles();
    for (const filePath of launchFiles || []) {
      const opened = await openExternalFile(filePath);
      if (opened) openedLaunchFile = true;
    }
  }

  if (!restored && !openedLaunchFile) {
    const initialDoc = new Document({
      name: 'Welcome.md',
      editorState: createEditorState(startDoc),
      dirty: false,
    });
    tabManager.add(initialDoc, true);
  }

  if (window.fileAPI?.onOpenExternalFile) {
    window.fileAPI.onOpenExternalFile((filePath) => {
      openExternalFile(filePath);
    });
  }

  updateDocumentTitleInput();
  view.focus();
}

initSession();
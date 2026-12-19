/*
 * Folding by brackets, for code whose language gives no fold ranges of its own:
 * a line that leaves a `{`, `[` or `(` open folds to just before the bracket
 * that closes it, and a block comment that starts on a line folds to its end.
 * Strings, template literals, character literals and comments are skipped, so
 * a brace inside them neither opens nor closes anything.
 */

const OPEN: Record<string, string> = { '{': '}', '[': ']', '(': ')' };
const CLOSE = new Set(['}', ']', ')']);

/** Past this many characters from the line, a match is not looked for: the gutter asks for every visible line. */
const REACH = 300_000;

/** Skip a quoted run starting at `at` (the quote itself); the index after it. */
function skipQuote(text: string, at: number, quote: string): number {
  let i = at + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') i += 2;
    else if (ch === quote) return i + 1;
    // A plain string ends at the line; a template literal does not.
    else if (ch === '\n' && quote !== '`') return i;
    else i += 1;
  }
  return i;
}

/**
 * What a line opens and where it closes: `{ from, to }` — from just after the
 * opener to just before its closer — when the closer is on a later line.
 */
export function bracketFoldAt(
  text: string,
  lineStart: number,
  lineEnd: number,
  /**
   * Closers already found in this same text, by opener: one scan from an outer
   * bracket finds every bracket inside it, so the gutter asking line after line
   * of a large block reads the block once rather than once per line.
   */
  closers?: Map<number, number>,
): { from: number; to: number } | null {
  // The opener: the last bracket this line leaves open, or a block comment starting here.
  const stack: number[] = [];
  let comment = -1;
  for (let i = lineStart; i < lineEnd; ) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0 || end > lineEnd) {
        comment = i;
        break;
      }
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipQuote(text, i, ch);
      continue;
    }
    if (OPEN[ch]) stack.push(i);
    else if (CLOSE.has(ch) && stack.length) stack.pop();
    i += 1;
  }
  if (comment >= 0) {
    const end = text.indexOf('*/', comment + 2);
    return end > lineEnd ? { from: comment + 2, to: end } : null;
  }
  const opener = stack[stack.length - 1];
  if (opener === undefined) return null;
  const known = closers?.get(opener);
  if (known !== undefined) return known > lineEnd ? { from: opener + 1, to: known } : null;
  // Its closer: brackets counted from there on, past strings and comments.
  const open: number[] = [];
  const limit = Math.min(text.length, opener + REACH);
  for (let i = opener; i < limit; ) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '/' && next === '/') {
      const end = text.indexOf('\n', i);
      i = end < 0 ? limit : end;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? limit : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipQuote(text, i, ch);
      continue;
    }
    if (OPEN[ch]) open.push(i);
    else if (CLOSE.has(ch)) {
      const at = open.pop();
      if (at !== undefined) closers?.set(at, i);
      if (open.length === 0) return i > lineEnd ? { from: opener + 1, to: i } : null;
    }
    i += 1;
  }
  return null;
}

/** The fold gutter's arrow: a chevron drawn, larger than a text glyph, pointing down when open and right when folded. */
export function foldMarker(open: boolean): HTMLElement {
  const el = document.createElement('span');
  el.className = `cm-fold-chevron${open ? ' is-open' : ''}`;
  el.title = open ? 'Fold' : 'Unfold';
  el.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5 6 7.5 9 4.5"/></svg>';
  return el;
}

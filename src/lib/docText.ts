/**
 * A CodeMirror document's text, made once per version.
 *
 * A keystroke in a large file used to copy the whole document three times
 * over: once for the store, once for the language worker's spare copy and once
 * for the fold gutter. A document version is immutable, so one copy serves
 * every reader of that version.
 */
const texts = new WeakMap<object, string>();

export function docText(doc: { toString(): string }): string {
  let text = texts.get(doc);
  if (text === undefined) texts.set(doc, (text = doc.toString()));
  return text;
}

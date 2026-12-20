const test = require('node:test');
const assert = require('node:assert/strict');
const { bracketFoldAt } = require('../.test-build/lib/bracketFold.js');

const at = (text, line) => {
  const lines = text.split('\n');
  const start = lines.slice(0, line).reduce((sum, one) => sum + one.length + 1, 0);
  const found = bracketFoldAt(text, start, start + lines[line].length);
  return found && text.slice(found.from, found.to);
};

test('a block folds from its opening brace to its closing one', () => {
  const java = 'class A {\n  void run() {\n    go("}");\n  }\n}\n';
  assert.equal(at(java, 0), '\n  void run() {\n    go("}");\n  }\n');
  assert.equal(at(java, 1), '\n    go("}");\n  ');
  assert.equal(at(java, 2), null);
});

test('strings, template literals and comments do not count', () => {
  const ts = "describe('x', () => {\n  const s = `a { b`;\n  // }\n  /* } */\n  it('y');\n});\n";
  assert.equal(at(ts, 0).trim().split('\n').length, 4);
});

test('a block comment folds, and a bracket closed on its own line does not', () => {
  const ts = '/**\n * docs\n */\nconst a = [1, 2];\nconst b = [\n  1,\n];\n';
  assert.equal(at(ts, 0), '*\n * docs\n ');
  assert.equal(at(ts, 3), null);
  assert.equal(at(ts, 4), '\n  1,\n');
});

test('closers found from an outer block answer the lines inside it the same', () => {
  const lines = ['class A {'];
  for (let i = 0; i < 200; i += 1) lines.push(`  void m${i}() {`, `    go(${i}, "}");`, '  }');
  lines.push('}', '');
  const text = lines.join('\n');
  const closers = new Map();
  let start = 0;
  for (const line of lines.slice(0, -1)) {
    const end = start + line.length;
    const fresh = bracketFoldAt(text, start, end);
    const cached = bracketFoldAt(text, start, end, closers);
    assert.deepEqual(cached, fresh, line);
    start = end + 1;
  }
  // The outer scan recorded every method's braces.
  assert.ok(closers.size > 200);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once, span } from './transform.mjs';

test('temporary fixture transformation rejects missing, duplicate and reversed anchors', () => {
  assert.equal(once('a bc d', 'bc', 'x'), 'a x d');
  assert.throws(() => once('abc', 'missing', ''), /not unique/);
  assert.throws(() => once('a:a', 'a', 'x'), /not unique/);
  assert.equal(span('a * b / c', '*', '/', 'x '), 'a x / c');
  for (const source of ['a a b', 'a b b', 'a', 'b a']) {
    assert.throws(() => span(source, 'a', 'b', ''), /not unique/);
  }
});

// Focused checks for the composer keyboard contract the Chat view has to keep: Ctrl/Command+Enter sends, Enter alone is a
// newline, and an Enter belonging to an IME composition never sends. The production browser test exercises the same three
// cases through a real keydown; this keeps them cheap to check.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isSendShortcut } from './keyboard.ts';

test('Ctrl or Command with Enter sends; a plain Enter is a newline', () => {
  assert.equal(isSendShortcut({ key: 'Enter', ctrlKey: true }), true);
  assert.equal(isSendShortcut({ key: 'Enter', metaKey: true }), true);
  // Shift is not part of the legacy shortcut, so it neither enables nor blocks a send.
  assert.equal(isSendShortcut({ key: 'Enter', ctrlKey: true, shiftKey: true }), true);
  assert.equal(isSendShortcut({ key: 'Enter', metaKey: true, shiftKey: true }), true);
  assert.equal(isSendShortcut({ key: 'Enter' }), false);
  assert.equal(isSendShortcut({ key: 'Enter', shiftKey: true }), false);
  assert.equal(isSendShortcut({ key: 'a', ctrlKey: true }), false);
  assert.equal(isSendShortcut({ key: 'Escape', metaKey: true }), false);
});

test('an Enter that commits an IME candidate never sends', () => {
  assert.equal(isSendShortcut({ key: 'Enter', ctrlKey: true, isComposing: true }), false);
  assert.equal(isSendShortcut({ key: 'Enter', metaKey: true, isComposing: true }), false);
  // Safari reports the composition-ending keydown as keyCode 229 with `isComposing` already false.
  assert.equal(isSendShortcut({ key: 'Enter', ctrlKey: true, keyCode: 229 }), false);
  assert.equal(isSendShortcut({ key: 'Enter', metaKey: true, keyCode: 229 }), false);
  assert.equal(isSendShortcut({ key: 'Enter', keyCode: 229 }), false);
});

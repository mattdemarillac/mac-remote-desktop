import test from 'node:test';
import assert from 'node:assert/strict';
import { typeInto } from './prompt.mjs';

test('typed characters are collected until Enter', () => {
  assert.deepEqual(typeInto('', 'abc'), { text: 'abc', done: false, cancelled: false });
  assert.deepEqual(typeInto('abc', 'def\r'), { text: 'abcdef', done: true, cancelled: false });
  assert.deepEqual(typeInto('', 'x\n'), { text: 'x', done: true, cancelled: false });
});

test('backspace and delete remove the last character; on an empty line they do nothing', () => {
  assert.equal(typeInto('abc', '\u007f').text, 'ab');
  assert.equal(typeInto('abc', '\b\b').text, 'a');
  assert.equal(typeInto('', '\u007f\u007f').text, '');
  assert.equal(typeInto('', 'ab\u007fc\r').text, 'ac');
});

test('Ctrl-C cancels', () => assert.deepEqual(typeInto('abc', '\u0003'), { text: 'abc', done: false, cancelled: true }));

test('characters after Enter are not consumed; passwords may contain spaces and symbols', () => {
  assert.equal(typeInto('', 'pa ss\r junk').text, 'pa ss');
  assert.equal(typeInto('', 'p@$$ w0rd ✓\r').text, 'p@$$ w0rd ✓');
});

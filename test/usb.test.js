import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refusal } from '../app/tools/usb.js';

test('PoGm is never copied to a FAT32, Windows, unknown or full drive', () => {
  const ventoy = { letter: 'E', label: 'Ventoy', fs: 'exFAT', free: 30e9 };
  assert.equal(refusal(ventoy, 'C'), null);
  assert.equal(refusal({ ...ventoy, fs: 'NTFS' }, 'C'), null);
  for (const bad of [undefined, { ...ventoy, letter: 'c' }, { ...ventoy, fs: 'FAT32' }, { ...ventoy, fs: 'FAT' }, { ...ventoy, fs: '' }, { ...ventoy, fs: null }, { ...ventoy, free: 3e9 }]) {
    assert.ok(refusal(bad, 'C'), JSON.stringify(bad));
  }
});

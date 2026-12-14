import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refusal } from '../app/tools/usb.js';

test('PoGm is never copied to a FAT32, Windows, unknown or full drive', () => {
  const ventoy = { letter: 'E', label: 'Ventoy', fs: 'exFAT', free: 30e9 };
  assert.equal(refusal(ventoy, 'C'), null);
  assert.equal(refusal({ ...ventoy, fs: 'NTFS' }, 'C'), null);
  const nearlyFull = { ...ventoy, free: 1.6e9 };
  assert.equal(refusal(nearlyFull, 'C', true), null, 'an update is small');
  assert.ok(refusal({ ...nearlyFull, fs: 'FAT32' }, 'C', true) && refusal({ ...nearlyFull, free: 1e8 }, 'C', true));
  for (const bad of [undefined, { ...ventoy, letter: 'c' }, { ...ventoy, fs: 'FAT32' }, { ...ventoy, fs: 'FAT' }, { ...ventoy, fs: '' }, { ...ventoy, fs: null }, { ...ventoy, free: 3e9 }]) {
    assert.ok(refusal(bad, 'C'), JSON.stringify(bad));
  }
});

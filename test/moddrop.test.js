const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { comparablePlan, installArgs, latestUndo, supportsPreview } = require('../lib/moddrop');

test('ModDrop receives an explicit dry-run flag and keeps paths with spaces as individual arguments', () => {
  const game = path.resolve('Enhanced game');
  const archive = path.resolve('Downloaded archives', 'A vehicle.7z');
  const expected = ['install', game, archive, '--edition', 'enhanced', '--kind', 'vehicle'];
  assert.deepEqual(installArgs(game, archive, 'enhanced', 'vehicle', true), [...expected, '--dry-run']);
  assert.deepEqual(installArgs(game, archive, 'enhanced', 'vehicle', false), expected);
});

test('preview support requires the dry-run option on the install command itself', () => {
  const supported = [
    '  install <game_dir> <path> [<path> ...] [--kind oiv|script]',
    '          [--edition legacy|enhanced|auto]',
    '          [--dry-run]',
    '  undo <game_dir> [list | <n>]'
  ].join('\r\n');
  assert.equal(supportsPreview(supported), true);
  assert.equal(supportsPreview(supported.replace('          [--dry-run]', '  inspect [--dry-run]')), false);
});

test('plan comparison accepts free-space fluctuations and detects a change in the install actions', () => {
  const plan = 'Installing a vehicle:\n  1. Copy the DLC pack\n  needs about 28 MB on the game\'s drive (10.9 GB free)';
  assert.equal(comparablePlan(plan), comparablePlan(plan.replace('10.9 GB', '10.8 GB')));
  assert.notEqual(comparablePlan(plan), comparablePlan(plan.replace('Copy the DLC pack', 'Replace handling data')));
});

test('undo identifies the latest recorded ModDrop change instead of guessing from the install list', () => {
  assert.equal(latestUndo('GTA V: the last 0 change(s), newest first'), null);
  const history = 'GTA V: the last 2 change(s), newest first\r\n    1. 2026-12-05 20:33  Installing «Camera»\r\n    2. 2026-12-05 20:31  Installing «Map»';
  assert.equal(latestUndo(history), '2026-12-05 20:33  Installing «Camera»');
});

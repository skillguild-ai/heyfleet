// Tests for withoutCheckoutPath (checkout-path.js). Advice quotes full paths
// under the checkout, so in a checkout whose own path holds one of the words
// that the "tells nobody to delete anything" check looks for, that check failed
// for the path and not for the wording. Only the checkout root is taken out of a
// text before the check; everything else is still read (2027-01-01). The roots
// are made up, of POSIX and Windows shape, so the cases hold wherever the real
// checkout is.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { withoutCheckoutPath } from './checkout-path.js';
import { repoRoot } from './procs.js';

// The check of the test files that use the helper.
const DELETES = /delet|remov|\brm\b|erase/i;
const WORDS = ['rm', 'remove', 'delete', 'erase'];

// A made-up root that holds the word, and a file under it, in each shape.
const posix = (word) => [`/home/someone/${word}/heyfleet`, `/home/someone/${word}/heyfleet/.tmp/x/identity.json`];
const windows = (word) => [`C:\\work\\${word}\\heyfleet`, `C:\\work\\${word}\\heyfleet\\.tmp\\x\\identity.json`];

describe('withoutCheckoutPath', () => {
  for (const word of WORDS) {
    test(`a checkout root that holds "${word}" is replaced in both slash forms, so the path alone does not trip the check`, () => {
      const cases = [
        [...posix(word), '<PATH>/.tmp/x/identity.json'],
        [posix(word)[0], `\\home\\someone\\${word}\\heyfleet\\.tmp\\x\\identity.json`, '<PATH>\\.tmp\\x\\identity.json'],
        [...windows(word), '<PATH>\\.tmp\\x\\identity.json'],
        [windows(word)[0], `C:/work/${word}/heyfleet/.tmp/x/identity.json`, '<PATH>/.tmp/x/identity.json'],
      ];
      for (const [root, file, stripped] of cases) {
        const out = withoutCheckoutPath(`Only you may read ${file}: set its mode to 600.`, root);
        assert.equal(out, `Only you may read ${stripped}: set its mode to 600.`, `root ${root}`);
        assert.doesNotMatch(out, DELETES, `root ${root}`);
      }
    });

    test(`advice that itself says "${word}" still fails the check, also when it quotes a checkout root that holds the word`, () => {
      for (const [root, file] of [posix(word), windows(word)]) {
        for (const advice of [`Then ${word} the file.`, `Then ${word} ${file} and set up again.`, `Check ${file}, then ${word} it.`]) {
          assert.throws(
            () => assert.doesNotMatch(withoutCheckoutPath(advice, root), DELETES),
            { code: 'ERR_ASSERTION' },
            advice,
          );
        }
      }
    });
  }

  test('a path below the root keeps everything behind the root, so a word there still fails the check', () => {
    const out = withoutCheckoutPath(
      'Look at /home/someone/erase/heyfleet/remove/rm/delete.txt.',
      '/home/someone/erase/heyfleet',
    );
    assert.equal(out, 'Look at <PATH>/remove/rm/delete.txt.');
    assert.match(out, DELETES);
  });

  test('a text that does not quote the root is returned as it is, also paths that share its parent folders', () => {
    const root = '/home/someone/rm-remove-delete-erase/heyfleet';
    for (const text of [
      'Set the mode of identity.json to 600.',
      'Remove /home/someone/rm-remove-delete-erase/notes and erase C:\\work\\delete\\rm.txt.',
      'delet remov rm erase heyfleet',
    ]) {
      assert.equal(withoutCheckoutPath(text, root), text);
    }
  });

  test('every quoted occurrence is replaced, and of a root given with a trailing separator the separator stays in the text', () => {
    for (const [root, text, stripped] of [
      [
        '/home/someone/erase/heyfleet/',
        'Folder /home/someone/erase/heyfleet is locked; see /home/someone/erase/heyfleet/.tmp.',
        'Folder <PATH> is locked; see <PATH>/.tmp.',
      ],
      [
        'C:\\work\\erase\\heyfleet\\',
        'Folder C:\\work\\erase\\heyfleet is locked; see C:/work/erase/heyfleet/.tmp.',
        'Folder <PATH> is locked; see <PATH>/.tmp.',
      ],
    ]) {
      assert.equal(withoutCheckoutPath(text, root), stripped, `root ${root}`);
    }
  });

  test('characters of a root that mean something in a pattern are taken as they are', () => {
    assert.equal(
      withoutCheckoutPath('Read /home/someone/erase (old)+[1]/heyfleet/x.', '/home/someone/erase (old)+[1]/heyfleet'),
      'Read <PATH>/x.',
    );
  });

  test('without a root argument the checkout root is replaced', () => {
    const file = path.join(repoRoot, '.tmp', 'rm', 'identity.json');
    const slashed = file.replaceAll('\\', '/');
    assert.equal(
      withoutCheckoutPath(`See ${file} and ${slashed}.`),
      `See <PATH>${path.sep}.tmp${path.sep}rm${path.sep}identity.json and <PATH>/.tmp/rm/identity.json.`,
    );
  });
});

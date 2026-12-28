// Single Heyfleet version grammar and manifest capture (core/version.js).
// Spec: identity-and-friends "A card says what its side takes";
//   message-delivery "Every message shows the Heyfleet version of the other side".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  MAX_VERSION_LENGTH,
  parseVersion,
  isValidVersion,
  readPackageVersion,
  captureProcessVersion,
} from '../../core/version.js';
import { scratch, repoRoot } from './helpers/procs.js';

const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
}

// ------------------------------------------------------------ grammar & bounds

test('MAX_VERSION_LENGTH is 24 ASCII characters', () => {
  assert.equal(MAX_VERSION_LENGTH, 24);
});

test('parseVersion and isValidVersion accept valid release and prerelease versions up to 24 characters', () => {
  const valid = [
    '0.0.1',
    '0.1.0',
    '0.6.0',
    '0.7.0',
    '1.0.0',
    '12.3.45',
    '9999.9999.9999',
    '0.7.0-test.1',
    '1.0.0-rc.2',
    '0.8.0-alpha.1',
    '0.8.0-beta.12',
    '1234.5678.9012-rc.9999', // 22 chars
    '9999.9999.9999-test.9999', // 24 chars
    '9999.9999.9999-beta.9999', // 24 chars
    '9999.9999.9999-alpha.999', // exact 24-char boundary
  ];
  for (const input of valid) {
    assert.ok(input.length <= MAX_VERSION_LENGTH, `fixture ${input} length`);
    assert.equal(parseVersion(input), input, `parseVersion(${JSON.stringify(input)})`);
    assert.equal(isValidVersion(input), true, `isValidVersion(${JSON.stringify(input)})`);
  }
});

test('parseVersion and isValidVersion reject 0.0.0, 25-character strings, leading zeros, unknown tags, build metadata, control characters, and non-strings', () => {
  const invalid = [
    '0.0.0',
    '9999.9999.9999-alpha.9999', // 25 chars: matches numeric pattern, fails separate <= 24 check
    '01.2.3',
    '1.02.3',
    '1.2.03',
    '00.1.0',
    '1.2.3-test.0',
    '1.2.3-alpha.0',
    '1.2.3-beta.0',
    '1.2.3-rc.0',
    '1.2.3-test.01',
    '123456.2.3',
    '10000.0.0',
    '1.10000.0',
    '1.0.10000',
    '1.2.3-rc.10000',
    '1.2.3-a..b',
    '1.2.3-verified',
    '1.2.3-verified.1',
    '1.2.3-dev.1',
    '1.2.3-TEST.1',
    '1.2.3-alpha',
    '1.2.3-',
    '1.2.3+build.1',
    '1.2.3-rc.1+build.1',
    'v0.7.0',
    ' 0.7.0',
    '0.7.0 ',
    '0.7.0\n',
    '0.7.0\r\n',
    '0.7.0\t',
    '0.7.0\x00',
    '0.7.0]',
    '[0.7.0]',
    '0.7.0 (verified)',
    '0.7',
    '0.7.0.1',
    '1',
    '',
    '   ',
    null,
    undefined,
    0,
    7,
    0.7,
    true,
    {},
    [],
  ];
  for (const input of invalid) {
    assert.equal(parseVersion(input), null, `parseVersion(${JSON.stringify(input)})`);
    assert.equal(isValidVersion(input), false, `isValidVersion(${JSON.stringify(input)})`);
  }
});

// ------------------------------------------------------------ manifest reading & startup capture

test('readPackageVersion reads the repo manifest by default and supports each plugin manifest location', (t) => {
  assert.equal(readPackageVersion(), PKG_VERSION, 'default baseUrl reads repo package.json');

  const s = scratch(t, 'version-read-');
  const manifests = [
    ['plugin.json', '0.7.0'],
    ['.claude-plugin/plugin.json', '0.7.1-beta.2'],
    ['orca-plugin.json', '1.2.3-rc.4'],
    ['package.json', '9999.9999.9999-alpha.999'],
  ];
  for (const [rel, expected] of manifests) {
    const root = path.join(s.dir, rel.replace(/[^a-z0-9]/gi, '_'));
    writeJson(path.join(root, rel), { name: 'heyfleet', version: expected });
    const baseUrl = pathToFileURL(path.join(root, 'core', 'version.js')).href;
    assert.equal(readPackageVersion(baseUrl), expected, `reads ../${rel}`);
  }
});

test('readPackageVersion returns null when manifests are missing, unreadable, malformed JSON, 0.0.0, or invalid under the grammar', (t) => {
  const s = scratch(t, 'version-invalid-');
  const cases = [
    ['missing', null],
    ['broken-json', '{ not json'],
    ['zero', { version: '0.0.0' }],
    ['verified-tag', { version: '1.2.3-verified' }],
    ['build-meta', { version: '1.2.3+build.1' }],
    ['leading-zero', { version: '01.2.3' }],
    ['too-long-25', { version: '9999.9999.9999-alpha.9999' }],
    ['empty-string', { version: '' }],
    ['non-string', { version: 70 }],
  ];
  for (const [label, content] of cases) {
    const root = path.join(s.dir, label);
    fs.mkdirSync(path.join(root, 'core'), { recursive: true });
    if (content !== null) writeJson(path.join(root, 'package.json'), content);
    const baseUrl = pathToFileURL(path.join(root, 'core', 'version.js')).href;
    assert.equal(readPackageVersion(baseUrl), null, label);
  }
});

test('captureProcessVersion captures a valid manifest version once at call time and returns null for invalid or missing manifests', (t) => {
  const s = scratch(t, 'version-capture-');
  const root = path.join(s.dir, 'app');
  const manifest = path.join(root, 'package.json');
  const baseUrl = pathToFileURL(path.join(root, 'core', 'version.js')).href;
  writeJson(manifest, { name: 'heyfleet', version: '0.7.0-test.1' });

  const captured = captureProcessVersion(baseUrl);
  assert.equal(captured, '0.7.0-test.1');

  // Modifying the manifest afterward does not alter the captured value.
  writeJson(manifest, { name: 'heyfleet', version: '0.8.0' });
  assert.equal(captured, '0.7.0-test.1');
  assert.equal(readPackageVersion(baseUrl), '0.8.0', 'disk now holds the new version');

  const badRoot = path.join(s.dir, 'bad');
  writeJson(path.join(badRoot, 'package.json'), { name: 'heyfleet', version: '1.2.3-verified' });
  assert.equal(captureProcessVersion(pathToFileURL(path.join(badRoot, 'core', 'version.js')).href), null);
});

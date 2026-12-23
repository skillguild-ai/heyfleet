// The pictures on the page of the plugin in Orca's directory: an icon, a cover
// and screenshots, named in the manifest. They must keep the rules that Orca had
// for them on 2026-12-23.
// Orca also takes WEBP, and JPEG for all but the icon. This test reads only PNG.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { packedFiles } from '../../core/helpers/npm-pack.js';
import { repoRoot, scratch } from '../../core/helpers/procs.js';

const PLUGIN_FOLDER = 'plugins/orca';
const KB = 1024;
const LIMITS = {
  icon: { width: 128, height: 128, kb: 256, square: true },
  cover: { width: 800, height: 500, kb: 1024 },
  screenshot: { width: 1280, height: 800, kb: 1536 },
};
const MAX_SCREENSHOTS = 6;
const MAX_TOTAL_KB = 8 * 1024;
const MAX_ALT = 160;

const readManifest = () => JSON.parse(fs.readFileSync(path.join(repoRoot, PLUGIN_FOLDER, 'orca-plugin.json'), 'utf8'));

// ============================================================ The check

const show = (value) => JSON.stringify(value) ?? 'nothing';
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const listOf = (value) => (Array.isArray(value) ? value : []);

// The path of each picture that a manifest names; undefined where it names none.
const picturePaths = (manifest) => [manifest.icon, manifest.cover?.path, ...listOf(manifest.screenshots).map((shot) => shot?.path)];

// Every file below a folder by its path from there. The names come from the
// folder itself, because opening a file by a name with a wrong capital letter
// works on a Mac and fails on Linux.
function filesIn(folder) {
  const files = fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return new Map(files.map((entry) => {
    const full = path.join(entry.parentPath, entry.name);
    return [path.relative(folder, full).split(path.sep).join('/'), fs.readFileSync(full)];
  }));
}

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

// The size of a PNG and whether it is animated (it has an acTL chunk), or a problem.
function readPng(bytes) {
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { problem: 'is not a PNG, the only format that this test can read: use a PNG, or first teach the test the other format' };
  }
  const chunks = new Map();
  for (let at = 8; !chunks.has('IEND');) {
    const end = at + 12 <= bytes.length ? at + 12 + bytes.readUInt32BE(at) : Infinity;
    if (end > bytes.length) return { problem: 'is a PNG that is cut off' };
    chunks.set(bytes.toString('latin1', at + 4, at + 8), bytes.subarray(at + 8, end - 4));
    at = end;
  }
  const header = chunks.get('IHDR');
  if (header?.length !== 13) return { problem: 'is a PNG without a header' };
  return { width: header.readUInt32BE(0), height: header.readUInt32BE(4), animated: chunks.has('acTL') };
}

// Everything that is wrong with the pictures of a manifest, as a list of texts.
// `files` holds the content of each file in the plugin folder by its path.
function pictureProblems(manifest, files) {
  const problems = [];
  const must = (ok, problem) => { if (!ok) problems.push(problem); };
  let total = 0;

  const checkFile = (what, file, limits) => {
    if (!isText(file)) return problems.push(`${what}: the path is ${show(file)}`);
    if (file.includes('\\') || file.split('/').some((part) => ['', '.', '..'].includes(part))) {
      return problems.push(`${what}: ${show(file)} is not a plain path from the plugin folder with "/" between its parts`);
    }
    const bytes = files.get(file);
    if (!bytes) return problems.push(`${what}: ${show(file)} is no file in the plugin folder (capital letters count)`);
    total += bytes.length;
    must(bytes.length <= limits.kb * KB, `${what}: ${file} has ${bytes.length} bytes, more than ${limits.kb} KB`);
    const { problem, width, height, animated } = readPng(bytes);
    if (problem) return problems.push(`${what}: ${file} ${problem}`);
    must(width >= limits.width && height >= limits.height, `${what}: ${file} is ${width}x${height}, smaller than ${limits.width}x${limits.height}`);
    must(!limits.square || width === height, `${what}: ${file} is ${width}x${height}, not square`);
    must(!animated, `${what}: ${file} is animated`);
  };
  const checkPicture = (what, picture, limits) => {
    checkFile(what, picture?.path, limits);
    const alt = picture?.alt;
    must(isText(alt), `${what}: alt is ${show(alt)}, not a text`);
    must(!isText(alt) || alt.length <= MAX_ALT, `${what}: alt has ${alt?.length} characters, more than ${MAX_ALT}`);
  };

  checkFile('icon', manifest.icon, LIMITS.icon);
  checkPicture('cover', manifest.cover, LIMITS.cover);
  const shots = listOf(manifest.screenshots);
  must(shots.length >= 1 && shots.length <= MAX_SCREENSHOTS, `there are ${shots.length} screenshots, not 1 to ${MAX_SCREENSHOTS}`);
  shots.forEach((shot, i) => {
    checkPicture(`screenshots[${i}]`, shot, LIMITS.screenshot);
    must(shot?.caption === undefined || isText(shot.caption), `screenshots[${i}]: caption is ${show(shot?.caption)}, not a text`);
  });
  must(total <= MAX_TOTAL_KB * KB, `all pictures together have ${total} bytes, more than ${MAX_TOTAL_KB / 1024} MB`);
  return problems;
}

// ============================================================ The check itself

describe('the check of the pictures finds what is broken', () => {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    return Buffer.concat([length, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]); // the checksum is not read
  };
  // A PNG with no real pixels, filled up to `size` bytes.
  const png = (width, height, { size = 200, extra = [] } = {}) => {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    const start = Buffer.concat([PNG_SIGNATURE, chunk('IHDR', header), ...extra]);
    const end = chunk('IEND', Buffer.alloc(0));
    return Buffer.concat([start, chunk('IDAT', Buffer.alloc(size - start.length - end.length - 12)), end]);
  };
  const animation = { extra: [chunk('acTL', Buffer.alloc(8))] };

  // Each picture of the sample is as small as Orca allows.
  const sample = () => ({
    manifest: {
      icon: 'images/icon.png',
      cover: { path: 'images/cover.png', alt: 'A cover' },
      screenshots: [{ path: 'images/a.png', alt: 'One' }, { path: 'images/b.png', alt: 'Two', caption: 'The second' }],
    },
    files: new Map([
      ['images/icon.png', png(128, 128)],
      ['images/cover.png', png(800, 500)],
      ['images/a.png', png(1280, 800)],
      ['images/b.png', png(1280, 800)],
    ]),
  });
  // `change` breaks a copy of the sample; put() replaces the file of a picture.
  const problemsAfter = (change) => {
    const { manifest, files } = sample();
    change({ manifest, files, shots: manifest.screenshots, put: (name, bytes) => files.set(`images/${name}.png`, bytes) });
    return pictureProblems(manifest, files);
  };
  const shotsOf = (...sizes) => ({ manifest, put }) => {
    manifest.screenshots = sizes.map((size, i) => {
      put(`shot${i}`, png(1280, 800, { size }));
      return { path: `images/shot${i}.png`, alt: 'A shot' };
    });
  };
  // Every picture as big as allowed, and a last screenshot that fills what is left of 8 MB.
  const fullPage = (more) => (parts) => {
    shotsOf(1536 * KB, 1536 * KB, 1536 * KB, 1536 * KB, 768 * KB + more)(parts);
    parts.put('icon', png(128, 128, { size: 256 * KB }));
    parts.put('cover', png(800, 500, { size: 1024 * KB }));
  };

  for (const [name, change] of [
    ['pictures of the smallest size', () => {}],
    ['bigger pictures', ({ put }) => { put('icon', png(512, 512)); put('cover', png(1600, 1000)); put('a', png(1600, 1000)); }],
    ['pictures of the most bytes, 8 MB together', fullPage(0)],
    ['one screenshot', ({ shots }) => { shots.length = 1; }],
    ['6 screenshots', shotsOf(200, 200, 200, 200, 200, 200)],
    ['an alt of 160 characters', ({ manifest }) => { manifest.cover.alt = 'x'.repeat(160); }],
    ['the letters acTL in the pixels', ({ put }) => { put('a', png(1280, 800, { extra: [chunk('IDAT', Buffer.from('acTL'))] })); }],
  ]) {
    test(`accepts: ${name}`, () => assert.deepEqual(problemsAfter(change), []));
  }

  // Each copy has one fault, and the check must name that one and no other.
  for (const [name, change, problem] of [
    ['no icon', ({ manifest }) => { delete manifest.icon; }, 'icon: the path is nothing'],
    ['an icon that is no path', ({ manifest }) => { manifest.icon = { path: manifest.icon }; }, 'icon: the path is {'],
    ['a cover without a path', ({ manifest }) => { delete manifest.cover.path; }, 'cover: the path is nothing'],
    ['no screenshots', ({ manifest }) => { delete manifest.screenshots; }, '0 screenshots'],
    ['an empty list of screenshots', ({ shots }) => { shots.length = 0; }, '0 screenshots'],
    ['7 screenshots', shotsOf(200, 200, 200, 200, 200, 200, 200), '7 screenshots'],

    ['a file that is not there', ({ files }) => { files.delete('images/b.png'); }, 'screenshots[1]: "images/b.png" is no file'],
    ['a path with a wrong capital letter', ({ manifest }) => { manifest.icon = 'images/Icon.png'; }, 'icon: "images/Icon.png" is no file'],
    ['a path with ..', ({ manifest }) => { manifest.cover.path = 'images/../images/cover.png'; }, 'cover: "images/../images/cover.png" is not a plain path'],
    ['a path from the root of the disk', ({ manifest }) => { manifest.icon = '/images/icon.png'; }, 'not a plain path'],
    ['a path with backslashes', ({ manifest }) => { manifest.icon = 'images\\icon.png'; }, 'not a plain path'],

    ['a JPEG', ({ put }) => { put('cover', Buffer.from('ffd8ffe000104a464946', 'hex')); }, 'cover: images/cover.png is not a PNG, the only format that this test can read'],
    ['a WEBP', ({ put }) => { put('icon', Buffer.from('RIFF\0\0\0\0WEBPVP8 ')); }, 'icon: images/icon.png is not a PNG, the only format that this test can read'],
    ['an empty file', ({ put }) => { put('a', Buffer.alloc(0)); }, 'is not a PNG'],
    ['a PNG that is cut off', ({ put }) => { put('a', png(1280, 800).subarray(0, 150)); }, 'cut off'],
    ['a PNG without a header', ({ put }) => { put('a', Buffer.concat([PNG_SIGNATURE, chunk('IEND', Buffer.alloc(0))])); }, 'without a header'],

    ['an icon of 127x127', ({ put }) => { put('icon', png(127, 127)); }, 'icon: images/icon.png is 127x127, smaller than 128x128'],
    ['an icon that is wider than high', ({ put }) => { put('icon', png(129, 128)); }, '129x128, not square'],
    ['an icon that is higher than wide', ({ put }) => { put('icon', png(128, 129)); }, '128x129, not square'],
    ['a cover 799 wide', ({ put }) => { put('cover', png(799, 500)); }, 'smaller than 800x500'],
    ['a cover 499 high', ({ put }) => { put('cover', png(800, 499)); }, 'smaller than 800x500'],
    ['a screenshot 1279 wide', ({ put }) => { put('b', png(1279, 800)); }, 'screenshots[1]: images/b.png is 1279x800, smaller than 1280x800'],
    ['a screenshot 799 high', ({ put }) => { put('b', png(1280, 799)); }, 'smaller than 1280x800'],

    ['an icon of 256 KB and a byte', ({ put }) => { put('icon', png(128, 128, { size: 256 * KB + 1 })); }, 'icon: images/icon.png has 262145 bytes, more than 256 KB'],
    ['a cover of 1024 KB and a byte', ({ put }) => { put('cover', png(800, 500, { size: 1024 * KB + 1 })); }, 'more than 1024 KB'],
    ['a screenshot of 1536 KB and a byte', ({ put }) => { put('a', png(1280, 800, { size: 1536 * KB + 1 })); }, 'more than 1536 KB'],
    ['8 MB and a byte together', fullPage(1), 'all pictures together have 8388609 bytes, more than 8 MB'],

    ['an animated icon', ({ put }) => { put('icon', png(128, 128, animation)); }, 'icon: images/icon.png is animated'],
    ['an animated cover', ({ put }) => { put('cover', png(800, 500, animation)); }, 'cover: images/cover.png is animated'],
    ['an animated screenshot', ({ put }) => { put('b', png(1280, 800, animation)); }, 'screenshots[1]: images/b.png is animated'],

    ['a cover without an alt', ({ manifest }) => { delete manifest.cover.alt; }, 'cover: alt is nothing'],
    ['a blank alt', ({ shots }) => { shots[0].alt = ' \n'; }, 'screenshots[0]: alt is " \\n"'],
    ['an alt of 161 characters', ({ shots }) => { shots[1].alt = 'x'.repeat(161); }, 'screenshots[1]: alt has 161 characters'],
    ['a blank caption', ({ shots }) => { shots[1].caption = ''; }, 'screenshots[1]: caption is ""'],
  ]) {
    test(`finds: ${name}`, () => {
      const problems = problemsAfter(change);
      assert.equal(problems.length, 1, show(problems));
      assert.ok(problems[0].includes(problem), problems[0]);
    });
  }

  test('finds: no cover', () => {
    assert.deepEqual(problemsAfter(({ manifest }) => { delete manifest.cover; }), ['cover: the path is nothing', 'cover: alt is nothing, not a text']);
  });

  test('a file on the disk counts by its exact name', (t) => {
    const { dir } = scratch(t, 'pictures-');
    fs.mkdirSync(path.join(dir, 'images'));
    fs.writeFileSync(path.join(dir, 'images', 'Icon.png'), 'x');
    assert.deepEqual([...filesIn(dir)], [['images/Icon.png', Buffer.from('x')]]);
  });
});

// ============================================================ Our pictures

describe('the pictures of the Orca plugin', () => {
  test('the manifest names an icon, a cover and two screenshots', () => {
    assert.deepEqual(picturePaths(readManifest()), ['images/icon.png', 'images/cover.png', 'images/how.png', 'images/private.png']);
  });

  test('they keep the rules of Orca', () => {
    assert.deepEqual(pictureProblems(readManifest(), filesIn(path.join(repoRoot, PLUGIN_FOLDER))), []);
  });

  test('the npm package holds each of them', (t) => {
    const paths = picturePaths(readManifest());
    assert.ok(paths.length >= 3 && paths.every(isText), `the manifest does not name an icon, a cover and screenshots: ${show(paths)}`);
    const packed = packedFiles(t);
    assert.deepEqual(paths.map((file) => `${PLUGIN_FOLDER}/${file}`).filter((file) => !packed.includes(file)), [], 'the pictures that are missing');
  });
});

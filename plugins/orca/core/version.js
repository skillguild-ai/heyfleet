// Single Heyfleet version grammar and startup manifest capture
// (docs/design.md "Wire format v1"; spec identity-and-friends "A card says
// what its side takes" and message-delivery "Every message shows the Heyfleet
// version of the other side").
//
// One release-and-test grammar governs cards, messages, packageVersion() and
// scripts/build.js:
//   X.Y.Z or X.Y.Z-(test|alpha|beta|rc).N
// with no leading zeros, up to 4 digits per number, N >= 1, a separate length
// check of at most 24 ASCII characters, and never 0.0.0.
// The regex alone admits the 25-character string 9999.9999.9999-alpha.9999, so
// the separate length check is mandatory.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MAX_VERSION_LENGTH = 24;
export const VERSION_ATTR = 'heyfleet';

const VERSION_PATTERN =
  /^(?:0|[1-9][0-9]{0,3})\.(?:0|[1-9][0-9]{0,3})\.(?:0|[1-9][0-9]{0,3})(?:-(?:test|alpha|beta|rc)\.[1-9][0-9]{0,3})?$/;

const MANIFESTS = ['../plugin.json', '../.claude-plugin/plugin.json', '../orca-plugin.json', '../package.json'];

export function parseVersion(value) {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > MAX_VERSION_LENGTH) return null;
  if (value === '0.0.0') return null;
  return VERSION_PATTERN.test(value) ? value : null;
}

export function isValidVersion(value) {
  return parseVersion(value) !== null;
}

export function readPackageVersion(baseUrl = import.meta.url) {
  for (const rel of MANIFESTS) {
    try {
      const file = fileURLToPath(new URL(rel, baseUrl));
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')).version;
      const parsed = parseVersion(raw);
      if (parsed !== null) return parsed;
    } catch {
      // try the next manifest location
    }
  }
  return null;
}

let capturedDefault = undefined;

export function captureProcessVersion(baseUrl) {
  if (baseUrl === undefined || baseUrl === import.meta.url) {
    if (capturedDefault === undefined) capturedDefault = readPackageVersion(import.meta.url);
    return capturedDefault;
  }
  return readPackageVersion(baseUrl);
}

export function resolveOwnVersion({ version, versionBaseUrl } = {}) {
  if (version !== undefined) return parseVersion(version);
  if (versionBaseUrl !== undefined) return readPackageVersion(versionBaseUrl);
  return captureProcessVersion();
}

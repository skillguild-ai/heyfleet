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

// Classifies a stored sender_version column value (string | '' | null | undefined)
// into the three display states. Any malformed non-empty string is treated as
// 'none' so rejected attributes never leak into UI or logs.
export function classifySenderVersion(raw) {
  if (raw === null || raw === undefined) {
    return { senderVersion: null, senderVersionState: 'unrecorded' };
  }
  const parsed = parseVersion(raw);
  if (parsed !== null) {
    return { senderVersion: parsed, senderVersionState: 'known' };
  }
  return { senderVersion: null, senderVersionState: 'none' };
}

// Sender version label for inbox, Orca mail and job choice surfaces.
export function formatSenderVersionLabel(raw) {
  const { senderVersion, senderVersionState } = classifySenderVersion(raw);
  if (senderVersionState === 'known') return `Heyfleet ${senderVersion} (unverified)`;
  if (senderVersionState === 'none') return 'Heyfleet: no valid version received';
  return 'Heyfleet version not recorded';
}

// Received-entry version strings for log summary and detail views.
export function formatLogSenderVersion(raw) {
  const { senderVersion, senderVersionState } = classifySenderVersion(raw);
  if (senderVersionState === 'known') {
    return {
      summary: `sender Heyfleet ${senderVersion} (unverified)`,
      detail: `sender version: Heyfleet ${senderVersion} (unverified)`,
    };
  }
  if (senderVersionState === 'none') {
    return {
      summary: 'sender: no valid version received',
      detail: 'sender version: no valid version received',
    };
  }
  return {
    summary: 'sender version not recorded',
    detail: 'sender version: not recorded',
  };
}

const SOURCE_LABELS = Object.freeze({
  end: 'from job end',
  read: 'from read report',
  send: 'at send',
});

// Receiver version line for send answers (live observation or historical fallback).
export function formatReceiverVersion(info) {
  if (!info || typeof info !== 'object') return 'receiver version: not recorded';
  const parsed = info.state === 'known' ? parseVersion(info.version) : null;
  if (info.live) {
    if (parsed !== null) return `receiver version: Heyfleet ${parsed} (unverified, as far as Heyfleet knows)`;
    if (info.state === 'unknown' || info.state === 'known') return 'receiver version: no valid version received';
    return 'receiver version: no observation recorded';
  }
  const label = SOURCE_LABELS[info.source];
  if (!label) return 'receiver version: not recorded';
  if (parsed !== null) return `receiver version: Heyfleet ${parsed} (unverified, ${label})`;
  if (info.state === 'unseen') return `receiver version: no observation recorded (${label})`;
  return `receiver version: no valid version received (${label})`;
}

// Sent-entry version strings for log summary and detail views.
export function formatLogReceiverVersion(info) {
  const label = info && typeof info === 'object' ? SOURCE_LABELS[info.source] : undefined;
  if (!label) {
    return {
      summary: 'receiver version not recorded',
      detail: 'receiver version: not recorded',
    };
  }
  const parsed = info.state === 'known' ? parseVersion(info.version) : null;
  if (parsed !== null) {
    return {
      summary: `receiver Heyfleet ${parsed} (unverified, ${label})`,
      detail: `receiver version: Heyfleet ${parsed} (unverified, ${label})`,
    };
  }
  if (info.state === 'unseen') {
    return {
      summary: `receiver: no observation recorded (${label})`,
      detail: `receiver version: no observation recorded (${label})`,
    };
  }
  return {
    summary: `receiver: no valid version received (${label})`,
    detail: `receiver version: no valid version received (${label})`,
  };
}

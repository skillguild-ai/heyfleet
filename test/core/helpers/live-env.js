// Reads the Google Cloud project and robot account for `npm run test:live`.
// Never falls back to a hard-coded personal project or service account.

export function requireLiveEnv(env = process.env) {
  const project = typeof env?.HEYFLEET_LIVE_PROJECT === 'string' ? env.HEYFLEET_LIVE_PROJECT.trim() : '';
  const robot = typeof env?.HEYFLEET_LIVE_ROBOT === 'string' ? env.HEYFLEET_LIVE_ROBOT.trim() : '';
  const missing = [];
  if (!project) missing.push('HEYFLEET_LIVE_PROJECT');
  if (!robot) missing.push('HEYFLEET_LIVE_ROBOT');
  if (missing.length > 0) {
    throw new Error(`live tests need ${missing.join(' and ')} set in the environment`);
  }
  return { project, robot };
}

// Shared by the Copilot plugin's command hooks: read the hook's JSON from
// stdin, print one answer line, always exit 0. Unparsable input or an error
// prints {} (Copilot's "no opinion"), so a failing hook never breaks a chat.

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function runHook(name, answer) {
  const main = async () => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) raw += chunk;
    let input;
    try {
      input = JSON.parse(raw);
    } catch {
      return '{}';
    }
    return answer(input);
  };
  // No process.exit, so stdout is not cut short on a pipe.
  main().then(
    (out) => {
      process.stdout.write(`${out}\n`);
      process.exitCode = 0;
    },
    (error) => {
      process.stderr.write(`agent-msg ${name}: ${error?.message ?? error}\n`);
      process.stdout.write('{}\n');
      process.exitCode = 0;
    },
  );
}

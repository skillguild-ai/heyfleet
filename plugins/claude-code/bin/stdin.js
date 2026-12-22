// Reads a hook's JSON input from stdin; {} when there is none or it is not JSON.
export async function readInput() {
  if (process.stdin.isTTY) return {};
  // A piece of the input can end inside a character: decode the whole stream.
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

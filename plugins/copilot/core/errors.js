// Every refusal in core/ is an Error with one of these codes, so a caller can
// tell a malformed message from a lifetime or a text refusal.
//   AGENT_MSG_FORMAT    malformed bytes or an invalid value
//   AGENT_MSG_UTF8      invalid UTF-8, or an ill-formed JS string
//   AGENT_MSG_LIFETIME  expires - created out of bounds
//   AGENT_MSG_TEXT      a notice body that is not clean, or too long
//   AGENT_MSG_SIGNATURE a card whose signatures do not verify (directory.js)

export function refusal(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Splits a stream of newline-delimited messages into complete lines, keeping the unfinished
// tail until the rest of it arrives. A message larger than one socket chunk would otherwise
// be parsed as two broken halves and dropped.
export function createLineBuffer(maxPendingChars) {
  let pending = '';

  return {
    push(chunk) {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      if (pending.length > maxPendingChars) {
        pending = '';
        throw new RangeError(`Unterminated message exceeds ${maxPendingChars} characters`);
      }
      return lines.filter(line => line.trim());
    },
  };
}

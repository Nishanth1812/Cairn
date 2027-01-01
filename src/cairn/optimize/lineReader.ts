// Streams a UTF-8 text file one line at a time, in bounded memory and linear time. Only each new
// chunk is scanned for a newline; the unterminated tail of the current line is kept as chunk
// pieces and joined once when the line completes. (Re-scanning the whole pending line per chunk
// made a 16 MB line cost ~1 s; base64 images and large tool outputs produce such lines.)
//
// Line rules: "\n" ends a line, a trailing "\r" is removed, and a final line without "\n" is
// still delivered. A line longer than `maxChars` is delivered as null and its contents are never
// retained. Read errors propagate to the caller, so a failed read is never mistaken for an
// empty file.
import { createReadStream } from 'node:fs';

// Bytes per read. Larger than the stream default: on large transcripts the per-chunk overhead
// dominated (257 chunks for a 16 MB file versus 17 at 1 MiB).
export const LINE_READ_CHUNK_BYTES = 1024 * 1024;
// The longest transcript line a reader parses; longer ones are counted as malformed, never held in memory.
export const MAX_LINE_CHARS = 64 * 1024 * 1024;

export async function forEachLine(file: string, maxChars: number, onLine: (line: string | null) => void): Promise<void> {
  const stream = createReadStream(file, { encoding: 'utf8', highWaterMark: LINE_READ_CHUNK_BYTES });
  try {
    await splitLines(stream, maxChars, onLine);
  } finally {
    stream.destroy();
  }
}

// The splitter itself, over any async source of string chunks. Separated from file I/O so its
// cost can be measured on its own (file reads are dominated by the disk and antivirus scanning).
export async function splitLines(
  source: AsyncIterable<string>,
  maxChars: number,
  onLine: (line: string | null) => void,
): Promise<void> {
  let pieces: string[] = [];
  let pendingChars = 0;
  let oversized = false;
  // `tail` is the final segment of the line (the text after its last chunk piece, without "\n").
  const complete = (tail: string): void => {
    const body = pieces.length ? pieces.join('') + tail : tail;
    const wasOversized = oversized;
    pieces = [];
    pendingChars = 0;
    oversized = false;
    const line = body.endsWith('\r') ? body.slice(0, -1) : body;
    onLine(wasOversized || line.length > maxChars ? null : line);
  };
  for await (const chunk of source) {
    let start = 0;
    let end: number;
    while ((end = chunk.indexOf('\n', start)) >= 0) {
      if (oversized) {
        // Avoid slicing or allocating the discarded oversized tail when its terminator arrives.
        pieces = [];
        pendingChars = 0;
        oversized = false;
        onLine(null);
      } else {
        complete(chunk.slice(start, end));
      }
      start = end + 1;
    }
    if (oversized) continue;
    const tail = chunk.slice(start);
    pendingChars += tail.length;
    if (pendingChars > maxChars) { oversized = true; pieces = []; }
    else if (tail) pieces.push(tail);
  }
  if (oversized) { pieces = []; pendingChars = 0; oversized = false; onLine(null); }
  else if (pendingChars > 0) complete('');
}

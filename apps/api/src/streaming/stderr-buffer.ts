import { redactSensitiveText, type RedactContext } from "./ffmpeg-command.js";

export const DEFAULT_MAX_STDERR_BYTES = 16 * 1024;

export class BoundedStderrBuffer {
  private readonly maxBytes: number;
  private readonly redactContext: RedactContext;
  private content = "";

  constructor(maxBytes: number = DEFAULT_MAX_STDERR_BYTES, redactContext: RedactContext = {}) {
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError("maxBytes must be a positive integer.");
    }
    this.maxBytes = maxBytes;
    this.redactContext = redactContext;
  }

  append(chunk: string | Buffer): void {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (text.length === 0) {
      return;
    }

    const combined = redactSensitiveText(this.content + text, this.redactContext);
    this.content = trimTailToMaxBytes(combined, this.maxBytes);
  }

  toString(): string {
    return this.content;
  }
}

function trimTailToMaxBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const buf = Buffer.from(text, "utf8");
  let start = buf.length - maxBytes;
  // Advance past any UTF-8 continuation bytes (10xxxxxx) so we never split a multibyte char.
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString("utf8");
}

import { StringDecoder } from "node:string_decoder";
import {
  FULL_BARE_HOST_PROSE_WS_RE,
  FULL_REDACTABLE_HOST_FIELD_RE,
  FULL_REDACTABLE_URL_RE,
  NO_COMMITTED_HOST_LABEL_STATE,
  REDACTABLE_HOST_DELIMITER_RE,
  REDACTABLE_URL_DELIMITER_RE,
  REDACTABLE_URL_SCHEMES,
  TRAILING_BARE_HOST_PROSE_WS_RE,
  TRAILING_PARTIAL_HOST_FIELD_LABEL_RE,
  TRAILING_REDACTABLE_HOST_FIELD_RE,
  TRAILING_REDACTABLE_URL_RE,
  advanceCommittedHostLabelState,
  isConservativeProseToken,
  isFullPendingHostLabelContinuation,
  isHostFieldPrefixChar,
  isOffsetAfterFieldPrefix,
  isOffsetAtLineStart,
  matchPendingHostLabelContinuation,
  redactSensitiveText,
  type CommittedHostLabelState,
  type RedactContext,
  type RedactOptions,
} from "./ffmpeg-command.js";

export const DEFAULT_MAX_STDERR_BYTES = 16 * 1024;

const DEFAULT_MAX_PENDING_FIELD_CHARS = 256;

interface PrefixTarget {
  value: string;
  caseInsensitive: boolean;
}

export class BoundedStderrBuffer {
  private readonly maxBytes: number;
  private readonly redactContext: RedactContext;
  private readonly maxPendingFieldChars: number;
  private readonly prefixTargets: readonly PrefixTarget[];
  private readonly sensitiveLiterals: readonly string[];
  private readonly decoder = new StringDecoder("utf8");
  private content = "";
  private pending = "";
  private atLineStart = true;
  private afterFieldPrefix = false;
  private endedInWordChar = false;
  private labelState: CommittedHostLabelState = NO_COMMITTED_HOST_LABEL_STATE;
  private discardingRemainderDelimiter: RegExp | null = null;

  constructor(maxBytes: number = DEFAULT_MAX_STDERR_BYTES, redactContext: RedactContext = {}) {
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError("maxBytes must be a positive integer.");
    }
    this.maxBytes = maxBytes;
    this.redactContext = redactContext;
    this.maxPendingFieldChars = Math.max(
      DEFAULT_MAX_PENDING_FIELD_CHARS,
      redactContext.streamUrl?.length ?? 0,
    );
    this.prefixTargets = buildPrefixTargets(redactContext);
    this.sensitiveLiterals = buildSensitiveLiterals(redactContext);
  }

  append(chunk: string | Buffer): void {
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    if (text.length === 0) {
      return;
    }

    let combined = this.pending + text;
    this.pending = "";

    if (this.discardingRemainderDelimiter !== null) {
      const delimiterIdx = combined.search(this.discardingRemainderDelimiter);
      if (delimiterIdx === -1) {
        return;
      }
      this.discardingRemainderDelimiter = null;
      combined = combined.slice(delimiterIdx);
    }

    const trailingUrlMatch = TRAILING_REDACTABLE_URL_RE.exec(combined);
    if (trailingUrlMatch) {
      const beforeUrl = combined.slice(0, trailingUrlMatch.index);
      const urlTail = trailingUrlMatch[0];
      if (beforeUrl.length > 0) {
        this.commitRedacted(
          redactSensitiveText(beforeUrl, this.redactContext, this.redactOptions()),
        );
      }
      if (urlTail.length > this.maxPendingFieldChars) {
        this.commitRedacted("<REDACTED_URL>");
        this.discardingRemainderDelimiter = REDACTABLE_URL_DELIMITER_RE;
      } else {
        this.pending = urlTail;
      }
      return;
    }

    if (this.labelState.kind !== "none") {
      const continuation = matchPendingHostLabelContinuation(combined, this.labelState);
      if (continuation) {
        if (continuation.kind === "whitespace") {
          this.commitRedacted(combined);
          return;
        }
        if (continuation.kind === "value") {
          const { labelPart, openQuote, value } = continuation;
          const valuePart = `${openQuote}${value}`;
          if (
            labelPart.length > this.maxPendingFieldChars ||
            (labelPart.length > 0 && valuePart.length === 0)
          ) {
            this.commitRedacted(labelPart);
            if (valuePart.length > this.maxPendingFieldChars) {
              this.commitRedacted(`${openQuote}<REDACTED_HOST>`);
              this.discardingRemainderDelimiter = REDACTABLE_HOST_DELIMITER_RE;
            } else {
              this.pending = valuePart;
            }
          } else if (combined.length > this.maxPendingFieldChars) {
            this.commitRedacted(`${labelPart}${openQuote}<REDACTED_HOST>`);
            this.discardingRemainderDelimiter = REDACTABLE_HOST_DELIMITER_RE;
          } else {
            this.pending = combined;
          }
          return;
        }
        if (continuation.kind === "bare_host_prose_ws") {
          if (combined.length <= this.maxPendingFieldChars) {
            this.pending = combined;
            return;
          }
        }
        if (continuation.kind === "partial_label") {
          if (combined.length > this.maxPendingFieldChars) {
            if (continuation.splitBeforePartial > 0) {
              this.commitRedacted(combined.slice(0, continuation.splitBeforePartial));
            }
            this.pending = combined.slice(continuation.splitBeforePartial);
          } else {
            this.pending = combined;
          }
          return;
        }
      }
    }

    const trailingHostMatch = TRAILING_REDACTABLE_HOST_FIELD_RE.exec(combined);
    if (
      trailingHostMatch &&
      adjustSplitForSensitiveLiterals(
        combined,
        trailingHostMatch.index,
        this.sensitiveLiterals,
      ) === trailingHostMatch.index
    ) {
      const beforeHost = combined.slice(0, trailingHostMatch.index);
      const hostTail = trailingHostMatch[0];
      const label = trailingHostMatch[1] ?? "";
      const openQuote = trailingHostMatch[2] ?? "";
      const value = trailingHostMatch[3] ?? "";
      if (beforeHost.length > 0) {
        this.commitRedacted(
          redactSensitiveText(beforeHost, this.redactContext, this.redactOptions()),
        );
      }
      if (label.length > this.maxPendingFieldChars) {
        this.commitRedacted(label);
        const valuePart = `${openQuote}${value}`;
        if (valuePart.length > this.maxPendingFieldChars) {
          this.commitRedacted(`${openQuote}<REDACTED_HOST>`);
          this.discardingRemainderDelimiter = REDACTABLE_HOST_DELIMITER_RE;
        } else {
          this.pending = valuePart;
        }
      } else if (hostTail.length > this.maxPendingFieldChars) {
        this.commitRedacted(`${label}${openQuote}<REDACTED_HOST>`);
        this.discardingRemainderDelimiter = REDACTABLE_HOST_DELIMITER_RE;
      } else {
        this.pending = hostTail;
      }
      return;
    }

    const trailingBareHostWsMatch = TRAILING_BARE_HOST_PROSE_WS_RE.exec(combined);
    if (
      trailingBareHostWsMatch &&
      trailingBareHostWsMatch[0].length <= this.maxPendingFieldChars &&
      isConservativeProseToken(trailingBareHostWsMatch[2] ?? "") &&
      !isOffsetAtLineStart(combined, trailingBareHostWsMatch.index, this.atLineStart) &&
      isOffsetAfterFieldPrefix(combined, trailingBareHostWsMatch.index, this.afterFieldPrefix) &&
      adjustSplitForSensitiveLiterals(
        combined,
        trailingBareHostWsMatch.index,
        this.sensitiveLiterals,
      ) === trailingBareHostWsMatch.index
    ) {
      const beforeBareHost = combined.slice(0, trailingBareHostWsMatch.index);
      if (beforeBareHost.length > 0) {
        this.commitRedacted(
          redactSensitiveText(beforeBareHost, this.redactContext, this.redactOptions()),
        );
      }
      this.pending = trailingBareHostWsMatch[0];
      return;
    }

    const holdLen = Math.max(
      findTrailingPrefixLength(combined, this.prefixTargets),
      findTrailingPartialHostLabelLength(combined, this.maxPendingFieldChars),
      this.findStatefulTrailingPartialHostLabelLength(combined),
    );
    if (holdLen > 0) {
      const splitIdx = adjustSplitForSensitiveLiterals(
        combined,
        combined.length - holdLen,
        this.sensitiveLiterals,
      );
      const committable = combined.slice(0, splitIdx);
      if (committable.length > 0) {
        this.commitRedacted(
          redactSensitiveText(committable, this.redactContext, this.redactOptions()),
        );
      }
      this.pending = combined.slice(splitIdx);
    } else {
      this.commitRedacted(
        redactSensitiveText(combined, this.redactContext, this.redactOptions()),
      );
    }
  }

  toString(): string {
    if (this.pending.length === 0) {
      return this.content;
    }
    if (FULL_REDACTABLE_URL_RE.test(this.pending)) {
      const pendingRedacted = redactSensitiveText(
        this.pending,
        this.redactContext,
        this.redactOptions(),
      );
      return trimTailToMaxBytes(this.content + pendingRedacted, this.maxBytes);
    }
    if (
      FULL_REDACTABLE_HOST_FIELD_RE.test(this.pending) ||
      FULL_BARE_HOST_PROSE_WS_RE.test(this.pending) ||
      isFullPendingHostLabelContinuation(this.pending, this.labelState)
    ) {
      const pendingRedacted = redactSensitiveText(
        this.pending,
        this.redactContext,
        this.redactOptions(),
      );
      if (pendingRedacted.includes("<REDACTED_HOST>")) {
        return trimTailToMaxBytes(this.content + pendingRedacted, this.maxBytes);
      }
    }
    return this.content;
  }

  private redactOptions(): RedactOptions {
    return {
      atLineStart: this.atLineStart,
      afterFieldPrefix: this.afterFieldPrefix,
      committedLabelState: this.labelState,
    };
  }

  private findStatefulTrailingPartialHostLabelLength(text: string): number {
    let suffixStart = text.length;
    while (suffixStart > 0 && /\w/.test(text[suffixStart - 1])) {
      suffixStart -= 1;
    }
    if (suffixStart === 0 || suffixStart === text.length) {
      return 0;
    }
    const suffix = text.slice(suffixStart);
    if (suffix.length > this.maxPendingFieldChars) {
      return 0;
    }
    const prefix = text.slice(0, suffixStart);
    const prospectiveState = advanceCommittedHostLabelState(
      this.labelState,
      prefix,
      this.atLineStart,
      this.afterFieldPrefix,
      this.endedInWordChar,
    );
    const continuation = matchPendingHostLabelContinuation(suffix, prospectiveState);
    return continuation?.kind === "partial_label" ? suffix.length : 0;
  }

  private commitRedacted(text: string): void {
    if (text.length === 0) {
      return;
    }
    this.labelState = advanceCommittedHostLabelState(
      this.labelState,
      text,
      this.atLineStart,
      this.afterFieldPrefix,
      this.endedInWordChar,
    );
    this.atLineStart = computeAtLineStart(this.atLineStart, text);
    this.afterFieldPrefix = computeAfterFieldPrefix(this.afterFieldPrefix, text);
    this.endedInWordChar = /\w/.test(text[text.length - 1]);
    this.content = trimTailToMaxBytes(this.content + text, this.maxBytes);
  }
}

function computeAtLineStart(prevAtLineStart: boolean, text: string): boolean {
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === "\n" || ch === "\r") {
      return true;
    }
    if (ch !== " " && ch !== "\t") {
      return false;
    }
  }
  return prevAtLineStart;
}

function computeAfterFieldPrefix(prevAfterFieldPrefix: boolean, text: string): boolean {
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === "\n" || ch === "\r") {
      return false;
    }
    if (ch !== " " && ch !== "\t") {
      return isHostFieldPrefixChar(ch);
    }
  }
  return prevAfterFieldPrefix;
}

function buildPrefixTargets(context: RedactContext): PrefixTarget[] {
  const targets: PrefixTarget[] = REDACTABLE_URL_SCHEMES.map((value) => ({
    value,
    caseInsensitive: true,
  }));
  if (context.streamUrl && context.streamUrl.length > 1) {
    targets.push({ value: context.streamUrl, caseInsensitive: false });
  }
  if (context.tunerHost && context.tunerHost.length > 1) {
    targets.push({ value: context.tunerHost, caseInsensitive: false });
    if (context.tunerHost.includes(":")) {
      targets.push({ value: `[${context.tunerHost}]`, caseInsensitive: false });
    }
  }
  return targets;
}

function buildSensitiveLiterals(context: RedactContext): string[] {
  const literals: string[] = [];
  if (context.streamUrl && context.streamUrl.length > 0) {
    literals.push(context.streamUrl);
  }
  if (context.tunerHost && context.tunerHost.length > 0) {
    if (context.tunerHost.includes(":")) {
      literals.push(`[${context.tunerHost}]`);
    }
    literals.push(context.tunerHost);
  }
  return literals;
}

function adjustSplitForSensitiveLiterals(
  text: string,
  initialSplitIdx: number,
  literals: readonly string[],
): number {
  let splitIdx = initialSplitIdx;
  for (const literal of literals) {
    let pos = 0;
    while (pos < splitIdx) {
      const matchIdx = text.indexOf(literal, pos);
      if (matchIdx === -1 || matchIdx >= splitIdx) {
        break;
      }
      const matchEnd = matchIdx + literal.length;
      if (matchEnd > splitIdx) {
        splitIdx = matchIdx;
        break;
      }
      pos = matchEnd;
    }
  }
  return splitIdx;
}

function findTrailingPrefixLength(text: string, targets: readonly PrefixTarget[]): number {
  let maxHold = 0;
  for (const target of targets) {
    const maxLen = Math.min(text.length, target.value.length - 1);
    for (let len = maxLen; len > maxHold; len -= 1) {
      const suffix = text.slice(text.length - len);
      const prefix = target.value.slice(0, len);
      const matched = target.caseInsensitive
        ? suffix.toLowerCase() === prefix
        : suffix === prefix;
      if (matched) {
        maxHold = len;
        break;
      }
    }
  }
  return maxHold;
}

function findTrailingPartialHostLabelLength(text: string, maxLen: number): number {
  let searchOffset = Math.max(0, text.length - maxLen);
  while (searchOffset < text.length) {
    const slice = searchOffset === 0 ? text : text.slice(searchOffset);
    const match = TRAILING_PARTIAL_HOST_FIELD_LABEL_RE.exec(slice);
    if (!match) {
      return 0;
    }
    const matchStart = searchOffset + match.index;
    // When searching a tail slice, verify the word boundary holds in the full string.
    if (matchStart > 0 && /\w/.test(text[matchStart - 1])) {
      searchOffset = matchStart + 1;
      continue;
    }
    return match[0].length;
  }
  return 0;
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

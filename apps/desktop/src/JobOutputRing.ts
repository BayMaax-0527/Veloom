import { stripAnsiAndControls } from "@veloom/shared/OutputWindowing.js";
import type { BackgroundJobOutputChannel, BackgroundJobOutputChunk } from "@veloom/shared/Types.js";

export const LIVE_RING_CAP_BYTES = 256 * 1024;
export const SETTLED_TAIL_CAP_BYTES = 16 * 1024;
export const MAX_WAKEUP_TAIL_BYTES = 2048;
export const DEFAULT_MAX_CONSECUTIVE_WAKES = 5;
export const DEFAULT_READ_MAX_BYTES = 32 * 1024;

interface RingChunk {
  at: number;
  text: string;
  bytes: number;
  channel?: BackgroundJobOutputChannel;
  gapBefore?: boolean;
}

function utf8Tail(text: string, maxBytes: number): { text: string; bytes: number } {
  const raw = Buffer.from(text, "utf8");
  if (raw.length <= maxBytes) return { text, bytes: raw.length };
  let start = raw.length - Math.max(1, maxBytes);
  while (start < raw.length && ((raw[start] ?? 0) & 0xc0) === 0x80) start += 1;
  const sliced = raw.subarray(start);
  return { text: sliced.toString("utf8"), bytes: sliced.length };
}

function utf8Head(text: string, maxBytes: number): { text: string; bytes: number } {
  const raw = Buffer.from(text, "utf8");
  if (raw.length <= maxBytes) return { text, bytes: raw.length };
  let end = Math.max(0, maxBytes);
  while (end > 0 && ((raw[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  const sliced = raw.subarray(0, end);
  return { text: sliced.toString("utf8"), bytes: sliced.length };
}

function sliceChunkFromByteOffset(text: string, skipBytes: number): { text: string; skipped: number } {
  if (skipBytes <= 0) return { text, skipped: 0 };
  const raw = Buffer.from(text, "utf8");
  if (skipBytes >= raw.length) return { text: "", skipped: raw.length };
  let start = skipBytes;
  while (start < raw.length && ((raw[start] ?? 0) & 0xc0) === 0x80) start += 1;
  return { text: raw.subarray(start).toString("utf8"), skipped: start };
}

/**
 * Bounded UTF-8 output ring buffer with monotonic absolute byte offsets.
 * Evicting old head chunks advances `earliest` without shifting any assigned offsets.
 */
export class OutputRing {
  private readonly chunks: RingChunk[] = [];
  retainedBytes = 0;
  total = 0;
  earliest = 0;

  append(text: string, channel: BackgroundJobOutputChannel | undefined, capBytes: number): boolean {
    if (!text) return false;
    const bytes = Buffer.byteLength(text, "utf8");
    this.chunks.push({
      at: this.total,
      text,
      bytes,
      ...(channel ? { channel } : {}),
    });
    this.total += bytes;
    this.retainedBytes += bytes;
    this.trim(capBytes);
    return true;
  }

  trim(capBytes: number): void {
    const cap = Math.max(64, capBytes);
    while (this.retainedBytes > cap && this.chunks.length > 1) {
      const dropped = this.chunks.shift();
      if (!dropped) break;
      this.retainedBytes -= dropped.bytes;
    }
    const single = this.chunks.length === 1 ? this.chunks[0] : undefined;
    if (single && single.bytes > cap) {
      const tail = utf8Tail(single.text, cap);
      single.at += single.bytes - tail.bytes;
      single.text = tail.text;
      single.bytes = tail.bytes;
      single.gapBefore = true;
      this.retainedBytes = tail.bytes;
    }
    this.earliest = this.chunks[0]?.at ?? this.total;
  }

  readFrom(
    fromOffset: number,
    maxBytes = DEFAULT_READ_MAX_BYTES
  ): { chunks: BackgroundJobOutputChunk[]; text: string; nextOffset: number; lossy: boolean } {
    const startOffset = Math.max(0, Math.floor(fromOffset));
    const budget = Math.max(64, Math.floor(maxBytes));
    const lossy = startOffset < this.earliest;
    const out: BackgroundJobOutputChunk[] = [];
    let collected = 0;
    let cursor = Math.max(startOffset, this.earliest);

    for (const chunk of this.chunks) {
      const chunkEnd = chunk.at + chunk.bytes;
      if (chunkEnd <= cursor) continue;

      let pieceText = chunk.text;
      let pieceAt = chunk.at;
      if (cursor > chunk.at) {
        const sliced = sliceChunkFromByteOffset(chunk.text, cursor - chunk.at);
        pieceText = sliced.text;
        pieceAt = chunk.at + sliced.skipped;
      }
      if (!pieceText) {
        cursor = chunkEnd;
        continue;
      }

      const pieceBytes = Buffer.byteLength(pieceText, "utf8");
      if (collected + pieceBytes > budget) {
        const remaining = budget - collected;
        if (remaining <= 0) break;
        const head = utf8Head(pieceText, remaining);
        if (head.bytes > 0) {
          out.push({
            at: pieceAt,
            text: head.text,
            ...(chunk.channel ? { channel: chunk.channel } : {}),
            ...(chunk.gapBefore ? { gapBefore: true } : {}),
          });
          cursor = pieceAt + head.bytes;
          collected += head.bytes;
        }
        break;
      }

      out.push({
        at: pieceAt,
        text: pieceText,
        ...(chunk.channel ? { channel: chunk.channel } : {}),
        ...(chunk.gapBefore ? { gapBefore: true } : {}),
      });
      cursor = pieceAt + pieceBytes;
      collected += pieceBytes;
    }

    const nextOffset = out.length > 0 ? cursor : Math.max(startOffset, this.total);
    return {
      chunks: out,
      text: stripAnsiAndControls(out.map((c) => c.text).join("")),
      nextOffset,
      lossy,
    };
  }

  tailText(maxBytes = MAX_WAKEUP_TAIL_BYTES): string {
    const from = Math.max(0, this.total - maxBytes);
    const read = this.readFrom(from, maxBytes);
    return stripAnsiAndControls(utf8Tail(read.text, maxBytes).text);
  }
}

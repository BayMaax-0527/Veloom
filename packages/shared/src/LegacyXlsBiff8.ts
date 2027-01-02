const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;
const MAX_OLE2_STREAM_BYTES = 32 * 1024 * 1024;
export const MAX_LEGACY_SHEETS = 128;
export const MAX_LEGACY_ROWS = 200_000;
export const MAX_LEGACY_COLS = 1_024;
export const MAX_LEGACY_CELLS = 500_000;
const FREESECT = 0xffffffff;
const ENDOFCHAIN = 0xfffffffe;
const FATSECT = 0xfffffffd;
const DIFSECT = 0xfffffffc;

export interface LegacyXlsCell {
  col: number;
  text: string;
  numeric?: number;
  formula?: string;
}

export interface LegacyXlsSheet {
  name: string;
  /** 1-based row number -> cells in that row (sorted by 1-based col). */
  rows: Map<number, LegacyXlsCell[]>;
  totalRows: number;
  totalCols: number;
}

export class LegacyXlsNeedsSofficeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LegacyXlsNeedsSofficeError";
  }
}

export function isOle2CompoundBuffer(buf: Uint8Array): boolean {
  if (buf.length < 8) return false;
  for (let i = 0; i < OLE2_MAGIC.length; i++) {
    if (buf[i] !== OLE2_MAGIC[i]) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Pure-TS OLE2 Compound File Binary Format (CFBF) reader
// ---------------------------------------------------------------------------

function readSector(buf: Buffer, sectorId: number, sectorSize: number): Buffer {
  const offset = (sectorId + 1) * sectorSize;
  if (offset < 0 || offset + sectorSize > buf.length) {
    throw new LegacyXlsNeedsSofficeError("OLE2 扇区偏移越界");
  }
  return buf.subarray(offset, offset + sectorSize);
}

function readChain(
  buf: Buffer,
  startSector: number,
  fat: Uint32Array,
  sectorSize: number,
  maxBytes: number,
  stopAtBytes?: number
): Buffer {
  const chunks: Buffer[] = [];
  const visited = new Set<number>();
  let total = 0;
  let cur = startSector;
  while (cur !== ENDOFCHAIN && cur !== FREESECT && cur < fat.length) {
    if (stopAtBytes !== undefined && total >= stopAtBytes) break;
    if (visited.has(cur)) throw new LegacyXlsNeedsSofficeError("OLE2 扇区链存在循环");
    visited.add(cur);
    const sec = readSector(buf, cur, sectorSize);
    chunks.push(sec);
    total += sec.length;
    if (total > maxBytes) throw new LegacyXlsNeedsSofficeError("OLE2 流体积超出安全上限");
    cur = fat[cur]!;
  }
  return Buffer.concat(chunks, total);
}

function readMiniChain(
  miniStream: Buffer,
  startMiniSector: number,
  miniFat: Uint32Array,
  miniSectorSize: number,
  streamSize: number
): Buffer {
  if (miniSectorSize <= 0 || streamSize < 0 || streamSize > MAX_OLE2_STREAM_BYTES) {
    throw new LegacyXlsNeedsSofficeError("OLE2 MiniStream 参数无效");
  }
  const out = Buffer.alloc(streamSize);
  const visited = new Set<number>();
  let written = 0;
  let cur = startMiniSector;
  while (written < streamSize && cur !== ENDOFCHAIN && cur !== FREESECT && cur < miniFat.length) {
    if (visited.has(cur)) throw new LegacyXlsNeedsSofficeError("OLE2 MiniFAT 存在循环");
    visited.add(cur);
    const offset = cur * miniSectorSize;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset + miniSectorSize > miniStream.length) break;
    const toCopy = Math.min(miniSectorSize, streamSize - written);
    miniStream.copy(out, written, offset, offset + toCopy);
    written += toCopy;
    cur = miniFat[cur]!;
  }
  return out.subarray(0, written);
}

export function extractOle2WorkbookStream(buf: Buffer): Buffer {
  if (buf.length < 512 || !isOle2CompoundBuffer(buf)) {
    throw new LegacyXlsNeedsSofficeError("文件不是有效的 OLE2 复合文档");
  }
  const sectorShift = buf.readUInt16LE(30);
  const miniSectorShift = buf.readUInt16LE(32);
  if (sectorShift !== 9 && sectorShift !== 12) {
    throw new LegacyXlsNeedsSofficeError(`不支持的 OLE2 扇区大小（2^${sectorShift}）`);
  }
  if (miniSectorShift < 4 || miniSectorShift >= sectorShift) {
    throw new LegacyXlsNeedsSofficeError(`无效的 OLE2 Mini 扇区大小（2^${miniSectorShift}）`);
  }
  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << miniSectorShift;
  const firstDirSector = buf.readUInt32LE(48);
  const miniStreamCutoff = buf.readUInt32LE(56);
  const firstMiniFatSector = buf.readUInt32LE(60);
  const numMiniFatSectors = buf.readUInt32LE(64);
  const firstDifatSector = buf.readUInt32LE(68);
  const numDifatSectors = buf.readUInt32LE(72);

  const maxSectors = Math.max(
    1,
    Math.min(Math.ceil(buf.length / sectorSize), Math.floor(MAX_OLE2_STREAM_BYTES / sectorSize))
  );
  const entriesPerFatSector = sectorSize / 4;
  const maxFatSectors = Math.max(
    1,
    Math.min(maxSectors, Math.floor(MAX_OLE2_STREAM_BYTES / (entriesPerFatSector * 4)))
  );
  const maxDifatSteps = Math.min(numDifatSectors, maxSectors);

  // Collect unique, bounded FAT sector IDs from inline 109 DIFAT slots + external DIFAT chain.
  const fatSectorIds: number[] = [];
  const seenFatSectorIds = new Set<number>();
  const pushFatSectorId = (id: number) => {
    if (id === FREESECT || id === ENDOFCHAIN || id === FATSECT || id === DIFSECT) return;
    if (seenFatSectorIds.has(id)) return;
    if (fatSectorIds.length >= maxFatSectors) {
      throw new LegacyXlsNeedsSofficeError("OLE2 FAT 扇区数量超出安全上限");
    }
    seenFatSectorIds.add(id);
    fatSectorIds.push(id);
  };
  for (let i = 0; i < 109; i++) {
    pushFatSectorId(buf.readUInt32LE(76 + i * 4));
  }
  let difatSec = firstDifatSector;
  const visitedDifat = new Set<number>();
  for (let step = 0; step < maxDifatSteps && difatSec !== ENDOFCHAIN && difatSec !== FREESECT; step++) {
    if (visitedDifat.has(difatSec)) break;
    visitedDifat.add(difatSec);
    const sec = readSector(buf, difatSec, sectorSize);
    const entriesPerSec = sectorSize / 4 - 1;
    for (let i = 0; i < entriesPerSec; i++) {
      pushFatSectorId(sec.readUInt32LE(i * 4));
    }
    difatSec = sec.readUInt32LE(entriesPerSec * 4);
  }

  const fat = new Uint32Array(fatSectorIds.length * entriesPerFatSector);
  for (let s = 0; s < fatSectorIds.length; s++) {
    const sec = readSector(buf, fatSectorIds[s]!, sectorSize);
    for (let i = 0; i < entriesPerFatSector; i++) {
      fat[s * entriesPerFatSector + i] = sec.readUInt32LE(i * 4);
    }
  }

  const dirStream = readChain(buf, firstDirSector, fat, sectorSize, 8 * 1024 * 1024);
  let rootStartSector = ENDOFCHAIN;
  let rootSize = 0;
  let workbookEntry: { startSector: number; size: number } | null = null;

  for (let off = 0; off + 128 <= dirStream.length; off += 128) {
    const nameLenBytes = dirStream.readUInt16LE(off + 64);
    const objType = dirStream[off + 66]!;
    if (objType === 0 || nameLenBytes < 2 || nameLenBytes > 64) continue;
    const rawName = dirStream.subarray(off, off + nameLenBytes - 2).toString("utf16le");
    const lower = rawName.toLowerCase();
    const startSector = dirStream.readUInt32LE(off + 116);
    const sizeLow = dirStream.readUInt32LE(off + 120);
    const sizeHigh = sectorSize === 4096 ? dirStream.readUInt32LE(off + 124) : 0;
    const streamSize = sizeHigh > 0 ? sizeHigh * 0x100000000 + sizeLow : sizeLow;

    if (objType === 5) {
      rootStartSector = startSector;
      rootSize = streamSize;
    } else if (objType === 2 && (lower === "workbook" || lower === "book")) {
      workbookEntry = { startSector, size: streamSize };
    }
  }

  if (!workbookEntry) {
    throw new LegacyXlsNeedsSofficeError("OLE2 文档中未找到 Excel Workbook 工作簿流");
  }
  if (workbookEntry.size > MAX_OLE2_STREAM_BYTES) {
    throw new Error("旧版 .xls 工作簿流体积超过安全上限（32 MB）");
  }

  if (workbookEntry.size < miniStreamCutoff && rootStartSector !== ENDOFCHAIN && numMiniFatSectors > 0) {
    if (rootSize > MAX_OLE2_STREAM_BYTES) {
      throw new LegacyXlsNeedsSofficeError("OLE2 MiniStream 体积超出安全上限");
    }
    const miniFatBytes = readChain(buf, firstMiniFatSector, fat, sectorSize, 4 * 1024 * 1024);
    const miniFat = new Uint32Array(Math.floor(miniFatBytes.length / 4));
    for (let i = 0; i < miniFat.length; i++) {
      miniFat[i] = miniFatBytes.readUInt32LE(i * 4);
    }
    const miniStream = readChain(
      buf,
      rootStartSector,
      fat,
      sectorSize,
      Math.min(MAX_OLE2_STREAM_BYTES, Math.max(rootSize, miniSectorSize))
    );
    return readMiniChain(miniStream, workbookEntry.startSector, miniFat, miniSectorSize, workbookEntry.size);
  }

  const raw = readChain(
    buf,
    workbookEntry.startSector,
    fat,
    sectorSize,
    MAX_OLE2_STREAM_BYTES + sectorSize,
    workbookEntry.size
  );
  return raw.subarray(0, Math.min(workbookEntry.size, raw.length));
}

// ---------------------------------------------------------------------------
// Pure-TS BIFF8 Workbook parser
// ---------------------------------------------------------------------------

const BIFF_ERRORS: Readonly<Record<number, string>> = {
  0: "#NULL!",
  7: "#DIV/0!",
  15: "#VALUE!",
  23: "#REF!",
  29: "#NAME?",
  36: "#NUM!",
  42: "#N/A",
};

function decodeRkValue(rk: number): number {
  const div100 = (rk & 0x01) !== 0;
  const isInt = (rk & 0x02) !== 0;
  let value: number;
  if (isInt) {
    value = rk >> 2;
  } else {
    const ieee = Buffer.alloc(8);
    ieee.writeUInt32LE(0, 0);
    ieee.writeUInt32LE(rk & 0xfffffffc, 4);
    value = ieee.readDoubleLE(0);
  }
  return div100 ? value / 100 : value;
}

function formatNumberCompact(value: number): string {
  if (!Number.isFinite(value)) return "";
  if (Object.is(value, -0)) return "0";
  return String(value);
}

function codepageToCharset(cp: number): string {
  if (cp === 936) return "gb18030";
  if (cp === 950) return "big5";
  if (cp === 932) return "shift_jis";
  if (cp === 949) return "euc-kr";
  if (cp === 65001) return "utf-8";
  return "windows-1252";
}

function decodeCompressedBiffBytes(bytes: Uint8Array, isBiff8: boolean, codepage: number): string {
  if (isBiff8) {
    let out = "";
    for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]!);
    return out;
  }
  try {
    return new TextDecoder(codepageToCharset(codepage), { fatal: false }).decode(bytes);
  } catch {
    return Buffer.from(bytes).toString("latin1");
  }
}

function readBiff8InlineString(
  data: Buffer,
  offset: number,
  oneByteLen: boolean,
  isBiff8: boolean,
  codepage: number
): string {
  if (offset + (oneByteLen ? 1 : 2) > data.length) return "";
  const charCount = oneByteLen ? data[offset]! : data.readUInt16LE(offset);
  let pos = offset + (oneByteLen ? 1 : 2);
  if (!isBiff8) {
    const end = Math.min(data.length, pos + charCount);
    return decodeCompressedBiffBytes(data.subarray(pos, end), false, codepage);
  }
  if (pos >= data.length) return "";
  const flags = data[pos]!;
  pos += 1;
  const isHighByte = (flags & 0x01) !== 0;
  const hasExtended = (flags & 0x04) !== 0;
  const hasRich = (flags & 0x08) !== 0;
  if (hasRich) pos += 2;
  if (hasExtended) pos += 4;
  if (isHighByte) {
    const byteLen = Math.min(charCount * 2, Math.max(0, data.length - pos));
    return data.subarray(pos, pos + byteLen).toString("utf16le");
  }
  const byteLen = Math.min(charCount, Math.max(0, data.length - pos));
  return decodeCompressedBiffBytes(data.subarray(pos, pos + byteLen), true, codepage);
}

interface BiffRecord {
  type: number;
  data: Buffer;
  offset: number;
}

function parseSstWithContinuations(
  records: BiffRecord[],
  startIdx: number
): { strings: string[]; nextIdx: number } {
  const chunks: Buffer[] = [records[startIdx]!.data];
  let nextIdx = startIdx + 1;
  while (nextIdx < records.length && records[nextIdx]!.type === 0x003c) {
    chunks.push(records[nextIdx]!.data);
    nextIdx += 1;
  }
  if (chunks[0]!.length < 8) return { strings: [], nextIdx };
  const uniqueCount = Math.min(chunks[0]!.readUInt32LE(4), MAX_LEGACY_CELLS);
  let chunkIdx = 0;
  let pos = 8;

  const canReadAcross = (needed: number): boolean => {
    let total = 0;
    for (let idx = chunkIdx; idx < chunks.length; idx += 1) {
      const start = idx === chunkIdx ? pos : 0;
      const avail = chunks[idx]!.length - start;
      if (avail > 0) {
        total += avail;
        if (total >= needed) return true;
      }
    }
    return false;
  };
  const readU8Across = (): number => {
    while (chunkIdx < chunks.length && pos >= chunks[chunkIdx]!.length) {
      chunkIdx += 1;
      pos = 0;
    }
    const v = chunks[chunkIdx]![pos]!;
    pos += 1;
    return v;
  };
  const readU16Across = (): number => {
    const b0 = readU8Across();
    const b1 = readU8Across();
    return b0 | (b1 << 8);
  };
  const readU32Across = (): number => {
    const b0 = readU8Across();
    const b1 = readU8Across();
    const b2 = readU8Across();
    const b3 = readU8Across();
    return (b0 | (b1 << 8) | (b2 << 16) | (b3 * 0x1000000)) >>> 0;
  };
  const skipBytes = (count: number) => {
    let rem = count;
    while (rem > 0 && chunkIdx < chunks.length) {
      const avail = chunks[chunkIdx]!.length - pos;
      if (avail <= 0) {
        chunkIdx += 1;
        pos = 0;
        continue;
      }
      const take = Math.min(rem, avail);
      pos += take;
      rem -= take;
    }
  };

  const strings: string[] = [];
  for (let s = 0; s < uniqueCount; s++) {
    if (!canReadAcross(3)) break;
    let remainingChars = readU16Across();
    const flags = readU8Across();
    let isHighByte = (flags & 0x01) !== 0;
    const hasExtended = (flags & 0x04) !== 0;
    const hasRich = (flags & 0x08) !== 0;
    const richRuns = hasRich ? (canReadAcross(2) ? readU16Across() : 0) : 0;
    const extLen = hasExtended ? (canReadAcross(4) ? readU32Across() : 0) : 0;

    const advanceCharContinueChunk = (): boolean => {
      chunkIdx += 1;
      pos = 0;
      while (chunkIdx < chunks.length && chunks[chunkIdx]!.length === 0) {
        chunkIdx += 1;
      }
      if (chunkIdx >= chunks.length) return false;
      const contFlags = chunks[chunkIdx]![pos]!;
      pos += 1;
      isHighByte = (contFlags & 0x01) !== 0;
      return true;
    };

    let text = "";
    while (remainingChars > 0 && chunkIdx < chunks.length) {
      if (pos >= chunks[chunkIdx]!.length) {
        if (!advanceCharContinueChunk()) break;
      }
      const availBytes = chunks[chunkIdx]!.length - pos;
      const charSize = isHighByte ? 2 : 1;
      const charsHere = Math.min(remainingChars, Math.floor(availBytes / charSize));
      if (charsHere <= 0) {
        if (isHighByte && availBytes === 1) {
          // Split 2-byte UTF-16LE unit or odd chunk tail: advance into CONTINUE and read its option flag byte
          if (!advanceCharContinueChunk()) break;
          continue;
        }
        if (!advanceCharContinueChunk()) break;
        continue;
      }
      const slice = chunks[chunkIdx]!.subarray(pos, pos + charsHere * charSize);
      text += isHighByte ? slice.toString("utf16le") : decodeCompressedBiffBytes(slice, true, 1252);
      pos += charsHere * charSize;
      remainingChars -= charsHere;
    }

    if (richRuns > 0) skipBytes(richRuns * 4);
    if (extLen > 0) skipBytes(extLen);
    strings.push(text);
  }
  return { strings, nextIdx };
}

function isBiffDateNumFmt(numFmtId: number, code?: string): boolean {
  if (
    (numFmtId >= 14 && numFmtId <= 22) ||
    (numFmtId >= 27 && numFmtId <= 36) ||
    (numFmtId >= 45 && numFmtId <= 47) ||
    (numFmtId >= 50 && numFmtId <= 58)
  ) {
    return true;
  }
  if (!code) return false;
  const cleaned = code
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/\[[^\]]*\]/g, "")
    .toLowerCase();
  return /[ymd]/.test(cleaned) && !/[#0?]/.test(cleaned.replace(/[ymdhsa/\-:.\s,]/g, ""));
}

function formatBiffSerialDate(serial: number, date1904: boolean): string | null {
  if (!Number.isFinite(serial) || serial < (date1904 ? 0 : 1) || serial > 2958465) return null;
  const wholeDays = Math.floor(serial);
  const dayMs = 86_400_000;
  const baseUtc = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31);
  const adjustedDays = !date1904 && wholeDays >= 60 ? wholeDays - 1 : wholeDays;
  const fracMs = Math.round((serial - wholeDays) * dayMs);
  const dt = new Date(baseUtc + adjustedDays * dayMs + fracMs);
  if (!Number.isFinite(dt.getTime())) return null;
  const iso = dt.toISOString();
  return fracMs === 0 ? iso.slice(0, 10) : iso;
}

export function parseBiff8WorkbookStream(stream: Buffer): LegacyXlsSheet[] {
  const records: BiffRecord[] = [];
  let cursor = 0;
  while (cursor + 4 <= stream.length) {
    const type = stream.readUInt16LE(cursor);
    const len = stream.readUInt16LE(cursor + 2);
    const dataStart = cursor + 4;
    if (dataStart + len > stream.length) break;
    records.push({ type, data: stream.subarray(dataStart, dataStart + len), offset: cursor });
    cursor = dataStart + len;
  }

  let isBiff8 = true;
  let codepage = 1252;
  let date1904 = false;
  let sst: string[] = [];
  const formatCodes = new Map<number, string>();
  const xfFormatIds: number[] = [];
  const boundSheets: Array<{ name: string; offset: number; sheetType: number }> = [];

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    if (rec.type === 0x002f) {
      throw new Error("该旧版 .xls 文件受密码保护/已加密，暂不支持直接读取");
    }
    if (rec.type === 0x0809 && rec.data.length >= 4 && i === 0) {
      const version = rec.data.readUInt16LE(0);
      isBiff8 = version >= 0x0600;
    } else if (rec.type === 0x0042 && rec.data.length >= 2) {
      codepage = rec.data.readUInt16LE(0);
    } else if (rec.type === 0x0022 && rec.data.length >= 2) {
      date1904 = rec.data.readUInt16LE(0) === 1;
    } else if (rec.type === 0x041e && rec.data.length >= 3) {
      const fmtId = rec.data.readUInt16LE(0);
      const fmtCode = readBiff8InlineString(rec.data, 2, !isBiff8, isBiff8, codepage);
      formatCodes.set(fmtId, fmtCode);
    } else if (rec.type === 0x00e0 && rec.data.length >= 4) {
      xfFormatIds.push(rec.data.readUInt16LE(2));
    } else if (rec.type === 0x0085 && rec.data.length >= 8) {
      const sheetOffset = rec.data.readUInt32LE(0);
      const sheetType = rec.data[5]!;
      const name =
        readBiff8InlineString(rec.data, 6, true, isBiff8, codepage) || `Sheet${boundSheets.length + 1}`;
      if (sheetType === 0x00 && boundSheets.length < MAX_LEGACY_SHEETS) {
        boundSheets.push({ name, offset: sheetOffset, sheetType });
      }
    } else if (rec.type === 0x00fc) {
      const parsed = parseSstWithContinuations(records, i);
      sst = parsed.strings;
      i = parsed.nextIdx - 1;
    } else if (rec.type === 0x000a) {
      break;
    }
  }

  const dateXfIndices = new Set<number>();
  for (let idx = 0; idx < xfFormatIds.length; idx++) {
    const fmtId = xfFormatIds[idx]!;
    if (isBiffDateNumFmt(fmtId, formatCodes.get(fmtId))) {
      dateXfIndices.add(idx);
    }
  }

  if (boundSheets.length === 0) {
    throw new LegacyXlsNeedsSofficeError("旧版 .xls 未包含可识别的 BIFF8 工作表记录");
  }

  const offsetToRecordIndex = new Map<number, number>();
  for (let i = 0; i < records.length; i++) {
    offsetToRecordIndex.set(records[i]!.offset, i);
  }

  const sheets: LegacyXlsSheet[] = [];
  let totalCells = 0;

  for (const bs of boundSheets) {
    const startIdx = offsetToRecordIndex.get(bs.offset);
    if (startIdx === undefined) continue;
    const cellMap = new Map<number, Map<number, LegacyXlsCell>>();
    let maxRow = 0;
    let maxCol = 0;
    let pendingFormulaPos: { row: number; col: number } | null = null;

    const putCell = (row0: number, col0: number, text: string, numeric?: number) => {
      const r = row0 + 1;
      const c = col0 + 1;
      if (r < 1 || r > MAX_LEGACY_ROWS || c < 1 || c > MAX_LEGACY_COLS) return;
      let rowObj = cellMap.get(r);
      if (!rowObj) {
        rowObj = new Map();
        cellMap.set(r, rowObj);
      }
      if (!rowObj.has(c)) {
        totalCells += 1;
        if (totalCells > MAX_LEGACY_CELLS) {
          throw new Error("旧版 .xls 单元格总数超出安全读取上限");
        }
      }
      rowObj.set(c, { col: c, text, ...(numeric !== undefined ? { numeric } : {}) });
      if (r > maxRow) maxRow = r;
      if (c > maxCol) maxCol = c;
    };

    const putNumericCell = (row0: number, col0: number, ixfe: number, val: number) => {
      if (dateXfIndices.has(ixfe)) {
        const formattedDate = formatBiffSerialDate(val, date1904);
        if (formattedDate !== null) {
          putCell(row0, col0, formattedDate);
          return;
        }
      }
      putCell(row0, col0, formatNumberCompact(val), Number.isFinite(val) ? val : undefined);
    };

    for (let i = startIdx + 1; i < records.length; i++) {
      const rec = records[i]!;
      const d = rec.data;
      if (rec.type === 0x000a) break;

      if (rec.type === 0x0207 && pendingFormulaPos) {
        const str = readBiff8InlineString(d, 0, false, isBiff8, codepage);
        putCell(pendingFormulaPos.row, pendingFormulaPos.col, str);
        pendingFormulaPos = null;
        continue;
      }
      if (rec.type !== 0x04bc && rec.type !== 0x0221) {
        pendingFormulaPos = null;
      }

      if (rec.type === 0x00fd && d.length >= 10) {
        const row = d.readUInt16LE(0);
        const col = d.readUInt16LE(2);
        const sstIdx = d.readUInt32LE(6);
        putCell(row, col, sst[sstIdx] ?? "");
      } else if ((rec.type === 0x0204 || rec.type === 0x00d6) && d.length >= 8) {
        const row = d.readUInt16LE(0);
        const col = d.readUInt16LE(2);
        putCell(row, col, readBiff8InlineString(d, 6, false, isBiff8, codepage));
      } else if (rec.type === 0x0203 && d.length >= 14) {
        const row = d.readUInt16LE(0);
        const col = d.readUInt16LE(2);
        const ixfe = d.readUInt16LE(4);
        const val = d.readDoubleLE(6);
        putNumericCell(row, col, ixfe, val);
      } else if (rec.type === 0x027e && d.length >= 10) {
        const row = d.readUInt16LE(0);
        const col = d.readUInt16LE(2);
        const ixfe = d.readUInt16LE(4);
        const val = decodeRkValue(d.readUInt32LE(6));
        putNumericCell(row, col, ixfe, val);
      } else if (rec.type === 0x00bd && d.length >= 12) {
        const row = d.readUInt16LE(0);
        const firstCol = d.readUInt16LE(2);
        const lastCol = d.readUInt16LE(d.length - 2);
        let pos = 4;
        for (let col = firstCol; col <= lastCol && pos + 6 <= d.length - 2; col++) {
          const ixfe = d.readUInt16LE(pos);
          const val = decodeRkValue(d.readUInt32LE(pos + 2));
          putNumericCell(row, col, ixfe, val);
          pos += 6;
        }
      } else if (rec.type === 0x0205 && d.length >= 8) {
        const row = d.readUInt16LE(0);
        const col = d.readUInt16LE(2);
        const val = d[6]!;
        const isErr = d[7]! !== 0;
        putCell(row, col, isErr ? (BIFF_ERRORS[val] ?? "#ERROR!") : val ? "TRUE" : "FALSE");
      } else if (rec.type === 0x0006 && d.length >= 14) {
        const row = d.readUInt16LE(0);
        const col = d.readUInt16LE(2);
        const ixfe = d.readUInt16LE(4);
        if (d[12] === 0xff && d[13] === 0xff) {
          const tag = d[6]!;
          if (tag === 0x00) {
            pendingFormulaPos = { row, col };
          } else if (tag === 0x01) {
            putCell(row, col, d[8] ? "TRUE" : "FALSE");
          } else if (tag === 0x02) {
            putCell(row, col, BIFF_ERRORS[d[8]!] ?? "#ERROR!");
          } else if (tag === 0x03) {
            putCell(row, col, "");
          }
        } else {
          const val = d.readDoubleLE(6);
          putNumericCell(row, col, ixfe, val);
        }
      }
    }

    const rows = new Map<number, LegacyXlsCell[]>();
    const sortedRowNums = [...cellMap.keys()].sort((a, b) => a - b);
    for (const rNum of sortedRowNums) {
      const cells = [...cellMap.get(rNum)!.values()].sort((a, b) => a.col - b.col);
      if (cells.length > 0) rows.set(rNum, cells);
    }
    sheets.push({ name: bs.name, rows, totalRows: maxRow, totalCols: maxCol });
  }

  return sheets;
}

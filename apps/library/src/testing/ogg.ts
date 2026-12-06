const CAPTURE = "OggS";
const FIXED_HEADER = 27;
const CRC_OFFSET = 22;

export interface OggPage {
  offset: number;
  serial: number;
  sequence: number;
  segments: number[];
  data: Uint8Array;
  crcValid: boolean;
}

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let bit = 0; bit < 8; bit++) r = r & 0x8000_0000 ? (r << 1) ^ 0x04c1_1db7 : r << 1;
    table[i] = r >>> 0;
  }
  return table;
})();

function oggCrc(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) crc = ((crc << 8) ^ (crcTable[((crc >>> 24) ^ byte) & 0xff] ?? 0)) >>> 0;
  return crc;
}

export function parseOggPages(bytes: Uint8Array): OggPage[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pages: OggPage[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const capture = String.fromCharCode(...bytes.subarray(offset, offset + 4));
    if (capture !== CAPTURE) throw new Error(`No Ogg capture pattern at offset ${offset}`);
    const segmentCount = view.getUint8(offset + 26);
    const segments = Array.from(bytes.subarray(offset + FIXED_HEADER, offset + FIXED_HEADER + segmentCount));
    const size = FIXED_HEADER + segmentCount + segments.reduce((sum, s) => sum + s, 0);
    const page = bytes.slice(offset, offset + size);
    const stored = view.getUint32(offset + CRC_OFFSET, true);
    page.fill(0, CRC_OFFSET, CRC_OFFSET + 4);
    pages.push({
      offset,
      serial: view.getUint32(offset + 14, true),
      sequence: view.getUint32(offset + 18, true),
      segments,
      data: bytes.subarray(offset + FIXED_HEADER + segmentCount, offset + size),
      crcValid: oggCrc(page) === stored,
    });
    offset += size;
  }
  return pages;
}

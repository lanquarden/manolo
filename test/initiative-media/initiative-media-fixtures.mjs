// Deterministic synthetic media and fake clock for the offline #303 fixtures.
import { deflateSync } from 'node:zlib';

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([name, data])), 0);
  return Buffer.concat([length, name, data, checksum]);
}

// Minimal valid 2x2 RGB PNG used as a synthetic screenshot.
export function syntheticPng({ red = 40, green = 120, blue = 220 } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(2, 4);
  header[8] = 8;
  header[9] = 2;
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  const row = Buffer.from([0, red, green, blue, red, green, blue]);
  const pixels = Buffer.concat([row, row]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// Ogg uses CRC-32 with polynomial 0x04c11db7, initial 0, no reflection and no
// final inversion (unlike the reflected PNG/zlib CRC used for PNG chunks).
const oggCrcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = (i << 24) >>> 0;
    for (let j = 0; j < 8; j++) {
      r = ((r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1)) >>> 0;
    }
    table[i] = r;
  }
  return table;
})();

function oggCrc32(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc = (((crc << 8) & 0xffffffff) ^ oggCrcTable[((crc >>> 24) & 0xff) ^ byte]) >>> 0;
  }
  return crc >>> 0;
}

function oggPage({ headerType, granule, serial, sequence, payload }) {
  const segmentTable = [];
  let remaining = payload.length;
  while (remaining >= 255) {
    segmentTable.push(255);
    remaining -= 255;
  }
  segmentTable.push(remaining);
  const header = Buffer.alloc(27 + segmentTable.length);
  header.write('OggS', 0, 4, 'ascii');
  header[4] = 0;
  header[5] = headerType;
  header.writeBigUInt64LE(BigInt(granule), 6);
  header.writeUInt32LE(serial >>> 0, 14);
  header.writeUInt32LE(sequence >>> 0, 18);
  header.writeUInt32LE(0, 22);
  header[26] = segmentTable.length;
  for (let i = 0; i < segmentTable.length; i++) header[27 + i] = segmentTable[i];
  const page = Buffer.concat([header, payload]);
  page.writeUInt32LE(oggCrc32(page), 22);
  return page;
}

// Minimal structurally valid Ogg Opus stream (silence packet). The actual
// decode/encode path is still exercised separately through bridge/media.mjs
// when FFmpeg is available in the offline check environment.
export function syntheticOggOpus({ serial = 0x303, preSkip = 312, sampleRate = 48000 } = {}) {
  const opusHead = Buffer.alloc(19);
  opusHead.write('OpusHead', 0, 8, 'ascii');
  opusHead[8] = 1;
  opusHead[9] = 1;
  opusHead.writeUInt16LE(preSkip, 10);
  opusHead.writeUInt32LE(sampleRate, 12);
  opusHead.writeInt16LE(0, 16);
  opusHead[18] = 0;
  const vendor = Buffer.from('manolo-initiative-synthetic', 'ascii');
  const tagsHeader = Buffer.alloc(8 + 4 + vendor.length + 4);
  tagsHeader.write('OpusTags', 0, 8, 'ascii');
  tagsHeader.writeUInt32LE(vendor.length, 8);
  vendor.copy(tagsHeader, 12);
  tagsHeader.writeUInt32LE(0, 12 + vendor.length);
  return Buffer.concat([
    oggPage({ headerType: 0x02, granule: 0, serial, sequence: 0, payload: opusHead }),
    oggPage({ headerType: 0x00, granule: 0, serial, sequence: 1, payload: tagsHeader }),
    // One 20 ms CELT silence packet: 0xf8 0xff 0xfe (TOC 0xf8, 3-byte frame).
    oggPage({ headerType: 0x04, granule: preSkip + 960, serial, sequence: 2, payload: Buffer.from([0xf8, 0xff, 0xfe]) }),
  ]);
}

export function createFakeClock(start = 0) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  function orderedDue(target) {
    return [...timers.entries()]
      .filter(([, timer]) => timer.at <= target)
      .sort((left, right) => left[1].at - right[1].at || left[0] - right[0]);
  }
  return {
    now: () => now,
    setTimeout(fn, delay) {
      if (typeof fn !== 'function' || !Number.isFinite(delay) || delay < 0) throw Error('Invalid fake timer');
      const id = nextId++;
      timers.set(id, { at: now + delay, fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      if (!Number.isFinite(ms) || ms < 0) throw Error('Invalid advance');
      const target = now + ms;
      for (;;) {
        const next = orderedDue(target)[0];
        if (!next) break;
        const [id, timer] = next;
        timers.delete(id);
        now = timer.at;
        timer.fn();
      }
      now = target;
    },
    // Jump without running intermediate due times; used to test a stale lease.
    jump(ms) {
      if (!Number.isFinite(ms) || ms < 0) throw Error('Invalid jump');
      now += ms;
      for (const [id, timer] of orderedDue(now)) {
        timers.delete(id);
        timer.fn();
      }
    },
    pending: () => [...timers.values()].map(timer => timer.at).sort((a, b) => a - b),
  };
}

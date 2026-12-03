// A minimal ZIP writer and reader, so the review package is one downloadable file with no dependency on a `zip` binary
// and the packaging step can read its own archive back instead of trusting the write.
//
// Only what this fixture writes is supported: deflate or stored entries, no ZIP64, no encryption, no data descriptors,
// no archive comment. An entry this reader does not understand is an error, not a silent skip.

import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const FLAG_UTF8 = 0x0800;
const VERSION = 20;

function dosDateTime(date) {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function fromDosDateTime(time, date) {
  return new Date(1980 + (date >> 9), ((date >> 5) & 0x0f) - 1, date & 0x1f, time >> 11, (time >> 5) & 0x3f, (time & 0x1f) * 2);
}

// Entries are `{ name, data }` in the order they should appear; each name is a forward-slash path inside the archive.
export function writeZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    if (name.includes(0) || entry.name.startsWith("/") || entry.name.split("/").includes("..")) {
      throw new Error(`refusing an unsafe archive path: ${entry.name}`);
    }
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const compressed = deflateRawSync(data);
    const used = compressed.length < data.length ? compressed : data;
    const method = used === compressed ? 8 : 0;
    const checksum = crc32(data);
    const { time, date } = dosDateTime(entry.mtime instanceof Date ? entry.mtime : new Date());

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL, 0);
    local.writeUInt16LE(VERSION, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(used.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, used);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(CENTRAL, 0);
    header.writeUInt16LE(VERSION, 4);
    header.writeUInt16LE(VERSION, 6);
    header.writeUInt16LE(FLAG_UTF8, 8);
    header.writeUInt16LE(method, 10);
    header.writeUInt16LE(time, 12);
    header.writeUInt16LE(date, 14);
    header.writeUInt32LE(checksum, 16);
    header.writeUInt32LE(used.length, 20);
    header.writeUInt32LE(data.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt16LE(0, 30); // extra
    header.writeUInt16LE(0, 32); // comment
    header.writeUInt16LE(0, 34); // disk
    header.writeUInt16LE(0, 36); // internal attributes
    header.writeUInt32LE(0, 38); // external attributes
    header.writeUInt32LE(offset, 42);
    central.push(header, name);

    offset += local.length + name.length + used.length;
  }

  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, directory, end]);
}

// The archive as `{ name, data, mtime }`, with every checksum checked against the bytes it describes.
export function readZip(buffer) {
  const find = (signature) => {
    for (let at = buffer.length - 22; at >= 0; at--) {
      if (buffer.readUInt32LE(at) === signature) return at;
    }
    throw new Error(`no ZIP ${signature === END ? "end-of-central-directory" : "central-directory"} record in the archive`);
  };
  const end = find(END);
  const count = buffer.readUInt16LE(end + 10);
  if (count === 0xffff) throw new Error("ZIP64 archives are not supported");
  let at = buffer.readUInt32LE(end + 16);
  const entries = [];
  for (let index = 0; index < count; index++) {
    if (buffer.readUInt32LE(at) !== CENTRAL) throw new Error(`central directory entry ${index} has no header`);
    const method = buffer.readUInt16LE(at + 10);
    const time = buffer.readUInt16LE(at + 12);
    const date = buffer.readUInt16LE(at + 14);
    const checksum = buffer.readUInt32LE(at + 16);
    const compressed = buffer.readUInt32LE(at + 20);
    const size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const name = buffer.toString("utf8", at + 46, at + 46 + nameLength);
    const start = buffer.readUInt32LE(at + 42);
    if (buffer.readUInt32LE(start) !== LOCAL) throw new Error(`entry ${name} has no local header`);
    const dataStart = start + 30 + buffer.readUInt16LE(start + 26) + buffer.readUInt16LE(start + 28);
    const stored = buffer.subarray(dataStart, dataStart + compressed);
    const data = method === 0 ? Buffer.from(stored) : method === 8 ? inflateRawSync(stored) : null;
    if (!data) throw new Error(`entry ${name} uses an unsupported compression method (${method})`);
    if (data.length !== size) throw new Error(`entry ${name} holds ${data.length} bytes, its header says ${size}`);
    if (crc32(data) !== checksum) throw new Error(`entry ${name} does not match its checksum`);
    entries.push({ name, data, mtime: fromDosDateTime(time, date) });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

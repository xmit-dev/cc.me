// Store files uncompressed so the ZIP Blob can reference the original disk
// files. Only the headers and one block for CRC-32 need to be in memory.
const max16 = 0xffff, max32 = 0xffffffff;
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

async function checksum(file, progress) {
  const block = 1024 * 1024;
  let crc = -1;
  for (let start = 0; start < file.size; start += block) {
    const bytes = new Uint8Array(await file.slice(start, start + block).arrayBuffer());
    for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
    progress(bytes.length);
  }
  return ~crc;
}

function header({ name, size, crc, offset, modified }, central) {
  // Only saturated fields get a replacement in the ZIP64 extra field.
  const extra = size >= max32 ? [size, size] : [];
  if (central && offset >= max32) extra.push(offset);
  const extraSize = extra.length ? 4 + 8 * extra.length : 0;
  const fixed = central ? 46 : 30;
  const view = new DataView(new ArrayBuffer(fixed + name.length + extraSize));
  const version = size >= max32 || offset >= max32 ? 45 : 20;
  view.setUint32(0, central ? 0x02014b50 : 0x04034b50, true);
  if (central) {
    view.setUint16(4, version, true);
    view.setUint32(42, Math.min(offset, max32), true);
  }
  // Local and central headers share the fields from version through extra length.
  const base = central ? 6 : 4;
  view.setUint16(base, version, true);
  view.setUint16(base + 2, 0x0800, true); // UTF-8
  const year = Math.max(1980, Math.min(2107, modified.getFullYear()));
  view.setUint16(base + 6, modified.getHours() << 11 | modified.getMinutes() << 5 | modified.getSeconds() >> 1, true);
  view.setUint16(base + 8, (year - 1980) << 9 | (modified.getMonth() + 1) << 5 | modified.getDate(), true);
  view.setUint32(base + 10, crc, true);
  view.setUint32(base + 14, Math.min(size, max32), true);
  view.setUint32(base + 18, Math.min(size, max32), true);
  view.setUint16(base + 22, name.length, true);
  view.setUint16(base + 24, extraSize, true);
  new Uint8Array(view.buffer, fixed).set(name);
  if (extraSize) {
    const at = fixed + name.length;
    view.setUint16(at, 1, true);
    view.setUint16(at + 2, extraSize - 4, true);
    extra.forEach((value, i) => view.setBigUint64(at + 4 + 8 * i, BigInt(value), true));
  }
  return view.buffer;
}

function endOfDirectory(count, size, offset) {
  const wide = count >= max16 || size >= max32 || offset >= max32;
  const at = wide ? 76 : 0;
  const view = new DataView(new ArrayBuffer(at + 22));
  if (wide) {
    view.setUint32(0, 0x06064b50, true); // ZIP64 end of central directory
    view.setBigUint64(4, 44n, true);
    view.setUint16(12, 45, true);
    view.setUint16(14, 45, true);
    view.setBigUint64(24, BigInt(count), true);
    view.setBigUint64(32, BigInt(count), true);
    view.setBigUint64(40, BigInt(size), true);
    view.setBigUint64(48, BigInt(offset), true);
    view.setUint32(56, 0x07064b50, true); // ZIP64 locator
    view.setBigUint64(64, BigInt(offset + size), true);
    view.setUint32(72, 1, true);
  }
  view.setUint32(at, 0x06054b50, true);
  view.setUint16(at + 8, Math.min(count, max16), true);
  view.setUint16(at + 10, Math.min(count, max16), true);
  view.setUint32(at + 12, Math.min(size, max32), true);
  view.setUint32(at + 16, Math.min(offset, max32), true);
  return view.buffer;
}

export async function zipFiles(entries, onProgress) {
  const encoder = new TextEncoder();
  const parts = [], directory = [];
  let offset = 0, directorySize = 0, scanned = 0;
  const progress = bytes => { scanned += bytes; onProgress?.(scanned); };
  for (const { path, file } of entries) {
    const name = encoder.encode(path);
    if (name.length > max16) throw new Error("A file path is too long to save in a ZIP.");
    const crc = await checksum(file, progress);
    const entry = { name, size: file.size, crc, offset, modified: new Date(file.lastModified ?? Date.now()) };
    const local = header(entry, false), central = header(entry, true);
    parts.push(local, file);
    directory.push(central);
    offset += local.byteLength + file.size;
    directorySize += central.byteLength;
    if (!Number.isSafeInteger(offset + directorySize)) throw new Error("These files are too large to save in one ZIP.");
  }
  const end = endOfDirectory(directory.length, directorySize, offset);
  return new Blob(parts.concat(directory, end), { type: "application/zip" });
}

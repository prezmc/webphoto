// Minimal read-only zip reader for File/Blob objects (incl. Zip64, so multi-GB
// Takeout parts work). Reads only the central directory up front; each entry is a
// Blob slice of the file (stored) or decompressed on demand (deflate), so large
// videos never have to fit in memory.

const SIG_EOCD = 0x06054b50, SIG_Z64_LOC = 0x07064b50, SIG_Z64_EOCD = 0x06064b50, SIG_CEN = 0x02014b50, SIG_LOC = 0x04034b50;
const utf8 = new TextDecoder('utf-8');
const buf = async (blob, start, end) => new DataView(await blob.slice(start, end).arrayBuffer());
const u64 = (dv, o) => Number(dv.getBigUint64(o, true));

export async function openZip(file) {
  // End of central directory: in the last 64 KiB + 22 bytes.
  const tailLen = Math.min(file.size, 65557 + 20);
  const tailStart = file.size - tailLen;
  const tail = await buf(file, tailStart, file.size);
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === SIG_EOCD) { eocd = i; break; }
  if (eocd < 0) throw new Error(`${file.name} is not a zip file (or it is incomplete)`);
  let count = tail.getUint16(eocd + 10, true);
  let cdSize = tail.getUint32(eocd + 12, true);
  let cdOffset = tail.getUint32(eocd + 16, true);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20;
    if (loc < 0 || tail.getUint32(loc, true) !== SIG_Z64_LOC) throw new Error(`${file.name}: unsupported zip`);
    const z64At = u64(tail, loc + 8);
    const z = await buf(file, z64At, z64At + 56);
    if (z.getUint32(0, true) !== SIG_Z64_EOCD) throw new Error(`${file.name}: damaged Zip64 header`);
    count = u64(z, 32); cdSize = u64(z, 40); cdOffset = u64(z, 48);
  }
  const cd = await buf(file, cdOffset, cdOffset + cdSize);
  const entries = [];
  for (let p = 0, n = 0; n < count && p + 46 <= cd.byteLength; n++) {
    if (cd.getUint32(p, true) !== SIG_CEN) throw new Error(`${file.name}: damaged file list`);
    const flags = cd.getUint16(p + 8, true);
    const method = cd.getUint16(p + 10, true);
    let compSize = cd.getUint32(p + 20, true);
    let size = cd.getUint32(p + 24, true);
    const nameLen = cd.getUint16(p + 28, true), extraLen = cd.getUint16(p + 30, true), commentLen = cd.getUint16(p + 32, true);
    let offset = cd.getUint32(p + 42, true);
    const name = utf8.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLen));
    // Zip64 extra field: real sizes/offset for values that didn't fit in 32 bits.
    for (let e = p + 46 + nameLen; e + 4 <= p + 46 + nameLen + extraLen;) {
      const id = cd.getUint16(e, true), len = cd.getUint16(e + 2, true);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === 0xffffffff) { size = u64(cd, q); q += 8; }
        if (compSize === 0xffffffff) { compSize = u64(cd, q); q += 8; }
        if (offset === 0xffffffff) { offset = u64(cd, q); }
      }
      e += 4 + len;
    }
    if (!name.endsWith('/')) entries.push({ name, size, compSize, method, offset, encrypted: !!(flags & 1) });
    p += 46 + nameLen + extraLen + commentLen;
  }

  async function blob(entry) {
    if (entry.encrypted) throw new Error('Encrypted zip entries are not supported');
    const loc = await buf(file, entry.offset, entry.offset + 30);
    if (loc.getUint32(0, true) !== SIG_LOC) throw new Error(`${file.name}: damaged entry ${entry.name}`);
    const start = entry.offset + 30 + loc.getUint16(26, true) + loc.getUint16(28, true);
    const data = file.slice(start, start + entry.compSize);
    if (entry.method === 0) return data;
    if (entry.method === 8) return new Response(data.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
    throw new Error(`Unsupported compression in ${entry.name}`);
  }
  return { name: file.name, entries, blob, text: async (entry) => (await blob(entry)).text() };
}

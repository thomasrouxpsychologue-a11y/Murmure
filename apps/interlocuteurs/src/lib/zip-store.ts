/** Uncompressed ZIP archive, so every piece downloads as one file on any device. */

let table: Uint32Array | null = null;

function crcUpdate(crc: number, bytes: Uint8Array): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[i] = c >>> 0;
    }
  }
  for (let i = 0; i < bytes.length; i++) crc = table[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return crc;
}

async function crcOf(blob: Blob): Promise<number> {
  let crc = 0xffffffff;
  for (let o = 0; o < blob.size; o += 1024 * 1024) crc = crcUpdate(crc, new Uint8Array(await blob.slice(o, o + 1024 * 1024).arrayBuffer()));
  return (crc ^ 0xffffffff) >>> 0;
}

export async function zipFiles(files: { name: string; blob: Blob }[], now = new Date()): Promise<Blob> {
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const body: BlobPart[] = [];
  const dir: BlobPart[] = [];
  let offset = 0;
  let dirSize = 0;
  for (const f of files) {
    const name = new TextEncoder().encode(f.name);
    const crc = await crcOf(f.blob);
    const size = f.blob.size;
    const common = (v: DataView, o: number) => {
      v.setUint16(o, 20, true);
      v.setUint16(o + 2, 0x0800, true);
      v.setUint16(o + 6, time, true);
      v.setUint16(o + 8, date, true);
      v.setUint32(o + 10, crc, true);
      v.setUint32(o + 14, size, true);
      v.setUint32(o + 18, size, true);
      v.setUint16(o + 22, name.length, true);
    };
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    common(local, 4);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    common(entry, 6);
    entry.setUint32(42, offset, true);
    body.push(local.buffer, name as BlobPart, f.blob);
    dir.push(entry.buffer, name as BlobPart);
    offset += 30 + name.length + size;
    dirSize += 46 + name.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, dirSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...body, ...dir, end.buffer], { type: "application/zip" });
}

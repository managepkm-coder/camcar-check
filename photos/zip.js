/* 최소 ZIP 읽기·쓰기 (외부 라이브러리 없음)
 * 쓰기: 무압축(store). JPEG는 이미 압축돼 있어 deflate로 얻는 이득이 거의 없습니다.
 * 읽기: store + deflate(DecompressionStream). 한글 파일 이름은 UTF-8, 없으면 EUC-KR(윈도우 압축)로 해석. */

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(u8) {
  let c = -1;
  for (let i = 0; i < u8.length; i++) c = (c >>> 8) ^ TABLE[(c ^ u8[i]) & 0xff];
  return (c ^ -1) >>> 0;
}

function toDos(ms) {
  const d = new Date(ms || Date.now());
  const y = Math.min(2107, Math.max(1980, d.getFullYear()));
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

const fromDos = (date, time) => new Date(
  1980 + (date >> 9), ((date >> 5) & 15) - 1, date & 31,
  time >> 11, (time >> 5) & 63, (time & 31) * 2,
).getTime();

/**
 * @param {{path:string, data:Blob|string, date?:number}[]} files
 * @param {(n:number)=>boolean|void} onStep  false를 돌려주면 중단
 */
export async function buildZip(files, onStep) {
  if (files.length > 0xffff) throw new Error('too-many');
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0, centralSize = 0;

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const blob = typeof f.data === 'string' ? new Blob([f.data]) : f.data;
    const name = enc.encode(f.path);
    const size = blob.size;
    if (offset + 30 + name.length + size > 0xfffffffe) throw new Error('too-big');
    const crc = crc32(new Uint8Array(await blob.arrayBuffer()));
    const { time, date } = toDos(f.date);

    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true);
    h.setUint16(4, 20, true);
    h.setUint16(6, 0x0800, true);          // UTF-8 파일 이름
    h.setUint16(8, 0, true);               // store
    h.setUint16(10, time, true);
    h.setUint16(12, date, true);
    h.setUint32(14, crc, true);
    h.setUint32(18, size, true);
    h.setUint32(22, size, true);
    h.setUint16(26, name.length, true);
    parts.push(h, name, blob);

    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, 0x0800, true);
    c.setUint16(12, time, true);
    c.setUint16(14, date, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, size, true);
    c.setUint32(24, size, true);
    c.setUint16(28, name.length, true);
    c.setUint32(42, offset, true);
    central.push(c, name);

    centralSize += 46 + name.length;
    offset += 30 + name.length + size;
    if (onStep && onStep(i + 1) === false) throw new Error('cancelled');
  }

  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, files.length, true);
  e.setUint16(10, files.length, true);
  e.setUint32(12, centralSize, true);
  e.setUint32(16, offset, true);
  return new Blob([...parts, ...central, e], { type: 'application/zip' });
}

/** ZIP 목차를 읽어 항목 목록을 돌려줍니다. 내용은 entry.blob()을 부를 때 읽습니다. */
export async function readZip(file) {
  const tailLen = Math.min(file.size, 22 + 0xffff);
  const tail = new DataView(await file.slice(file.size - tailLen).arrayBuffer());
  let eo = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === 0x06054b50) { eo = i; break; }
  }
  if (eo < 0) throw new Error('not-zip');
  const count = tail.getUint16(eo + 10, true);
  const size = tail.getUint32(eo + 12, true);
  const at = tail.getUint32(eo + 16, true);
  if (count === 0xffff || at === 0xffffffff) throw new Error('zip64');

  const cd = new DataView(await file.slice(at, at + size).arrayBuffer());
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  let legacy;
  try { legacy = new TextDecoder('euc-kr'); } catch { legacy = new TextDecoder(); }

  const out = [];
  for (let p = 0, i = 0; i < count && p + 46 <= cd.byteLength; i++) {
    if (cd.getUint32(p, true) !== 0x02014b50) break;
    const flags = cd.getUint16(p + 8, true);
    const method = cd.getUint16(p + 10, true);
    const time = cd.getUint16(p + 12, true), date = cd.getUint16(p + 14, true);
    const csize = cd.getUint32(p + 20, true), usize = cd.getUint32(p + 24, true);
    const n = cd.getUint16(p + 28, true), x = cd.getUint16(p + 30, true), k = cd.getUint16(p + 32, true);
    const local = cd.getUint32(p + 42, true);
    const raw = new Uint8Array(cd.buffer, cd.byteOffset + p + 46, n);
    let name;
    if (flags & 0x800) name = new TextDecoder().decode(raw);
    else { try { name = utf8.decode(raw); } catch { name = legacy.decode(raw); } }
    p += 46 + n + x + k;
    if (name.endsWith('/')) continue;

    out.push({
      path: name.replace(/\\/g, '/'),
      size: usize,
      date: fromDos(date, time),
      encrypted: !!(flags & 1),
      async blob() {
        const lh = new DataView(await file.slice(local, local + 30).arrayBuffer());
        if (lh.getUint32(0, true) !== 0x04034b50) throw new Error('bad-entry');
        const start = local + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
        const data = file.slice(start, start + csize);
        if (method === 0) return data;
        if (method === 8 && 'DecompressionStream' in globalThis) {
          return new Response(data.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
        }
        throw new Error('unsupported');
      },
    });
  }
  return out;
}

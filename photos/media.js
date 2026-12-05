/* 사진 처리: 중복 판별용 해시, EXIF 촬영일·카메라, 목록용 미리보기 */

/** 내용 기반 해시. 같은 사진이면 파일 이름이 달라도 같은 값이 나옵니다. */
export async function sha256(buf) {
  if (globalThis.crypto?.subtle) {
    const h = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  // http 주소처럼 crypto.subtle이 없는 환경: 전체 바이트 FNV-1a (충돌 가능성은 조금 더 높음)
  const u8 = new Uint8Array(buf);
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ u8.length;
  for (let i = 0; i < u8.length; i++) {
    h1 = Math.imul(h1 ^ u8[i], 0x01000193);
    h2 = Math.imul(h2 ^ u8[i], 0x5bd1e995);
  }
  return `f${u8.length.toString(16)}-${(h1 >>> 0).toString(16)}${(h2 >>> 0).toString(16)}`;
}

/** JPEG의 EXIF에서 촬영 일시와 카메라 모델을 읽습니다. 없으면 빈 객체. */
export function readExif(buf) {
  try {
    const v = new DataView(buf);
    if (v.byteLength < 12 || v.getUint16(0) !== 0xffd8) return {};
    let p = 2;
    while (p + 4 <= v.byteLength) {
      if (v.getUint8(p) !== 0xff) return {};
      const m = v.getUint8(p + 1);
      if (m === 0xff) { p++; continue; }                         // 채움 바이트
      if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) { p += 2; continue; } // 길이 없는 마커
      if (m === 0xda || m === 0xd9) return {};                   // 이미지 데이터 시작 = EXIF 없음
      const len = v.getUint16(p + 2);
      if (m === 0xe1 && p + 10 <= v.byteLength && v.getUint32(p + 4) === 0x45786966 && v.getUint16(p + 8) === 0) {
        return tiff(v, p + 10);
      }
      p += 2 + len;
    }
  } catch { /* 손상된 EXIF는 무시 */ }
  return {};
}

function tiff(v, t) {
  const le = v.getUint16(t) === 0x4949;
  const u16 = (o) => v.getUint16(t + o, le);
  const u32 = (o) => v.getUint32(t + o, le);
  if (u16(2) !== 42) return {};

  const ascii = (o, n) => {
    let s = '';
    for (let i = 0; i < n && t + o + i < v.byteLength; i++) {
      const c = v.getUint8(t + o + i);
      if (!c) break;
      s += String.fromCharCode(c);
    }
    return s.trim();
  };
  const ifd = (o, fn) => {
    if (!o || t + o + 2 > v.byteLength) return;
    const n = u16(o);
    for (let i = 0; i < n; i++) {
      const e = o + 2 + i * 12;
      if (t + e + 12 > v.byteLength) return;
      const count = u32(e + 4);
      fn(u16(e), count, count > 4 ? u32(e + 8) : e + 8, e);
    }
  };

  let make = '', model = '', dt = '', dtFallback = '', sub = 0;
  ifd(u32(4), (tag, n, at, e) => {
    if (tag === 0x010f) make = ascii(at, n);
    else if (tag === 0x0110) model = ascii(at, n);
    else if (tag === 0x0132) dtFallback = ascii(at, n);
    else if (tag === 0x8769) sub = u32(e + 8);
  });
  ifd(sub, (tag, n, at) => {
    if (tag === 0x9003) dt = ascii(at, n);                 // DateTimeOriginal
    else if (tag === 0x9004 && !dt) dt = ascii(at, n);     // DateTimeDigitized
  });

  const out = {};
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(dt || dtFallback);
  if (m && +m[1] > 1900) out.taken = new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  // "Canon" + "Canon EOS R5" 처럼 제조사가 모델명에 이미 들어 있으면 한 번만
  const brand = make.split(' ')[0].toLowerCase();
  out.camera = model.toLowerCase().startsWith(brand) ? model : [make, model].filter(Boolean).join(' ');
  return out;
}

/**
 * 목록용 미리보기를 만듭니다. <img>로 디코딩하므로 EXIF 회전이 반영됩니다.
 * 브라우저가 열 수 없는 형식(예: Safari 외의 HEIC)이면 null.
 */
export async function makeThumb(blob) {
  const url = URL.createObjectURL(blob);
  const img = new Image();
  try {
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    const w = img.naturalWidth, h = img.naturalHeight;
    if (!w || !h) return null;
    // 짧은 변 420px(타일을 꽉 채워도 선명하게), 긴 변은 1024px까지
    const k = Math.min(1, 420 / Math.min(w, h), 1024 / Math.max(w, h));
    const cw = Math.max(1, Math.round(w * k)), ch = Math.max(1, Math.round(h * k));
    const c = document.createElement('canvas');
    c.width = cw; c.height = ch;
    const g = c.getContext('2d');
    g.fillStyle = '#fff';            // 투명 PNG가 검게 나오지 않도록
    g.fillRect(0, 0, cw, ch);
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, cw, ch);
    const thumb = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.82));
    c.width = c.height = 0;          // iOS 캔버스 메모리 즉시 반환
    return { blob: thumb, w, h };
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
    img.src = '';
  }
}

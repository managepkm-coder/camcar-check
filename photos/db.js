/* IndexedDB 저장소
 *  items  : 폴더·사진 메타데이터 (keyPath id)
 *  blobs  : 사진 원본 (key = item id)
 *  thumbs : 목록용 미리보기 JPEG (key = item id)
 * 근무표 앱과 같은 출처(origin)를 쓰므로 이름은 'photodrive'로 구분합니다. */

const NAME = 'photodrive';
let dbp = null;

export function open() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const r = indexedDB.open(NAME, 1);
      r.onupgradeneeded = () => {
        const db = r.result;
        db.createObjectStore('items', { keyPath: 'id' });
        db.createObjectStore('blobs');
        db.createObjectStore('thumbs');
      };
      r.onsuccess = () => {
        const db = r.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      r.onerror = () => reject(r.error);
      r.onblocked = () => reject(new Error('blocked'));
    });
    dbp.catch(() => { dbp = null; });
  }
  return dbp;
}

const result = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

const done = (t) => new Promise((resolve, reject) => {
  t.oncomplete = () => resolve();
  t.onabort = t.onerror = () => reject(t.error || new DOMException('Transaction aborted', 'AbortError'));
});

export async function allItems() {
  const db = await open();
  return result(db.transaction('items').objectStore('items').getAll());
}

export async function get(store, id) {
  const db = await open();
  return result(db.transaction(store).objectStore(store).get(id));
}

export async function putItems(items) {
  if (!items.length) return;
  const db = await open();
  const t = db.transaction('items', 'readwrite');
  const s = t.objectStore('items');
  for (const it of items) s.put(it);
  return done(t);
}

/** 사진 한 장을 원본·미리보기·메타데이터까지 한 트랜잭션으로 저장 */
export async function putPhoto(item, blob, thumb) {
  const db = await open();
  const t = db.transaction(['items', 'blobs', 'thumbs'], 'readwrite');
  t.objectStore('blobs').put(blob, item.id);
  if (thumb) t.objectStore('thumbs').put(thumb, item.id);
  t.objectStore('items').put(item);
  return done(t);
}

export async function remove(ids) {
  if (!ids.length) return;
  const db = await open();
  const t = db.transaction(['items', 'blobs', 'thumbs'], 'readwrite');
  const stores = ['items', 'blobs', 'thumbs'].map((n) => t.objectStore(n));
  for (const id of ids) for (const s of stores) s.delete(id);
  return done(t);
}

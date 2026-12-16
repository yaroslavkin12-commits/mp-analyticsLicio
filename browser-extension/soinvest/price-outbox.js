// Снимок хранится в браузере до подтверждения записи с тем же номером.
let priceOutboxDb;
function openPriceOutbox() {
  if (!priceOutboxDb) priceOutboxDb = new Promise((resolve, reject) => {
    const request = indexedDB.open('soinvest-prices', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('snapshots', { keyPath: 'snapshotId' })
        .createIndex('serverTime', ['server', 'collectedAt']);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch(error => { priceOutboxDb = null; throw error; });
  return priceOutboxDb;
}

async function priceOutbox(mode, action) {
  const db = await openPriceOutbox();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('snapshots', mode, { durability: 'strict' });
    const request = action(tx.objectStore('snapshots'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}

const priceOutboxRange = server => IDBKeyRange.bound([server, ''], [server, '\uffff']);
const savePriceSnapshot = snapshot => priceOutbox('readwrite', store => store.put(snapshot));
const removePriceSnapshot = id => priceOutbox('readwrite', store => store.delete(id));
const pendingPriceSnapshots = server => priceOutbox('readonly', store => store.index('serverTime').getAll(priceOutboxRange(server), 6));
const pendingPriceCount = server => priceOutbox('readonly', store => store.index('serverTime').count(priceOutboxRange(server)));

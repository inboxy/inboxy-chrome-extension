// IndexedDB-backed store for the DPoP keypair handle.
//
// chrome.storage.local does NOT structured-clone CryptoKey objects — they
// round-trip as `{}`, and any subsequent `crypto.subtle.exportKey` call
// throws `parameter is not of type CryptoKey`. IndexedDB, in contrast,
// supports CryptoKey clone natively, so the non-extractable handle
// survives the SW idle/wake cycle.
//
// One database, one store, one key. The wrapper is intentionally small —
// we don't need migrations, indices, or transactions beyond a single put/get.

import type { DpopKeypair } from "./dpop.js";

const DB_NAME = "inboxy";
const DB_VERSION = 1;
const STORE = "keystore";
const KEYPAIR_KEY = "dpop";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("idb open failed"));
  });
}

export async function setKeypair(kp: DpopKeypair): Promise<void> {
  const db = await open();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const req = tx.objectStore(STORE).put(kp, KEYPAIR_KEY);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error ?? new Error("idb put failed"));
    });
  } finally {
    db.close();
  }
}

export async function getKeypair(): Promise<DpopKeypair | null> {
  const db = await open();
  try {
    return await new Promise<DpopKeypair | null>((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const req = tx.objectStore(STORE).get(KEYPAIR_KEY);
      req.onsuccess = () => {
        const v = req.result as DpopKeypair | undefined;
        if (!v || !v.privateKey || !v.publicKey) {
          resolve(null);
          return;
        }
        // CryptoKey survives the structured-clone round trip through IDB —
        // a quick instance check guards against stale plain-object entries
        // left behind by a previous build that used chrome.storage.local.
        if (
          (v.privateKey as unknown as CryptoKey).type === undefined ||
          (v.publicKey as unknown as CryptoKey).type === undefined
        ) {
          resolve(null);
          return;
        }
        resolve(v);
      };
      req.onerror = () => reject(req.error ?? new Error("idb get failed"));
    });
  } finally {
    db.close();
  }
}

export async function clearKeypair(): Promise<void> {
  const db = await open();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const req = tx.objectStore(STORE).delete(KEYPAIR_KEY);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error ?? new Error("idb delete failed"));
    });
  } finally {
    db.close();
  }
}

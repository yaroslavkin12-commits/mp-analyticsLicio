import { DatabaseSync, backup } from 'node:sqlite'
import { mkdirSync, chmodSync } from 'node:fs'
import { join } from 'node:path'

const schema = `
CREATE TABLE accounts (
 id TEXT PRIMARY KEY, label TEXT NOT NULL, client TEXT UNIQUE, secret TEXT, start_day TEXT,
 price_verified INTEGER NOT NULL DEFAULT 0, last_sync TEXT, error TEXT, checked_at TEXT,
 rating REAL, rating_at TEXT, rating_error TEXT, returns_error TEXT
);
CREATE TABLE warehouses (
 id INTEGER PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts, ozon_id TEXT NOT NULL,
 label TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, UNIQUE(account,ozon_id)
);
CREATE TABLE schedules (
 warehouse INTEGER NOT NULL REFERENCES warehouses, effective TEXT NOT NULL,
 rule TEXT NOT NULL, PRIMARY KEY (warehouse,effective)
);
CREATE TABLE postings (
 id INTEGER PRIMARY KEY, warehouse INTEGER NOT NULL REFERENCES warehouses,
 account TEXT NOT NULL REFERENCES accounts, number TEXT NOT NULL, received TEXT, ozon_due TEXT,
 ozon_no_delay TEXT, status TEXT NOT NULL, substatus TEXT, cancel_after INTEGER NOT NULL,
 cancel_seller INTEGER, cancel_reason TEXT, cancel_at TEXT,
 handed INTEGER NOT NULL, handed_at TEXT, detected_at TEXT, updated_at TEXT NOT NULL,
 shift_day TEXT, shift_zone TEXT, cutoff TEXT, deadline TEXT, revision TEXT,
 UNIQUE(account,number)
);
CREATE TABLE events (
 id INTEGER PRIMARY KEY, posting INTEGER NOT NULL REFERENCES postings,
 status TEXT NOT NULL, substatus TEXT, event_at TEXT, detected_at TEXT NOT NULL
);
CREATE TABLE items (
 id INTEGER PRIMARY KEY, posting INTEGER NOT NULL REFERENCES postings, sku TEXT NOT NULL,
 offer TEXT NOT NULL, name TEXT NOT NULL, qty INTEGER NOT NULL, price INTEGER, active INTEGER NOT NULL DEFAULT 1,
 UNIQUE(posting,sku,offer)
);
CREATE TABLE returns (
 posting INTEGER NOT NULL REFERENCES postings, return_id TEXT NOT NULL, sku TEXT, status TEXT NOT NULL,
 event_at TEXT, detected_at TEXT NOT NULL, PRIMARY KEY (posting,return_id)
);
CREATE TABLE quality_errors (
 account TEXT NOT NULL REFERENCES accounts, number TEXT NOT NULL, kind TEXT NOT NULL, occurred TEXT NOT NULL,
 PRIMARY KEY (account,number,kind,occurred)
);
CREATE TABLE notes (
 id INTEGER PRIMARY KEY, posting INTEGER NOT NULL REFERENCES postings, reason TEXT NOT NULL,
 comment TEXT NOT NULL, reply TEXT NOT NULL, created TEXT NOT NULL
);
CREATE TABLE batches (
 id INTEGER PRIMARY KEY, warehouse INTEGER NOT NULL REFERENCES warehouses, number TEXT NOT NULL UNIQUE,
 created TEXT NOT NULL, confirmed TEXT, status TEXT NOT NULL CHECK (status IN ('pending','confirmed','reversed','void','legacy')),
 qty INTEGER NOT NULL, total INTEGER, filename TEXT, file BLOB
);
CREATE TABLE batch_items (
 batch INTEGER NOT NULL REFERENCES batches, item INTEGER NOT NULL REFERENCES items, posting_number TEXT NOT NULL,
 offer TEXT NOT NULL, name TEXT NOT NULL, qty INTEGER NOT NULL, price INTEGER,
 PRIMARY KEY(batch,item)
);
CREATE TABLE item_locks (
 item INTEGER PRIMARY KEY REFERENCES items, batch INTEGER NOT NULL REFERENCES batches
);
CREATE TABLE batch_events (
 id INTEGER PRIMARY KEY, batch INTEGER NOT NULL REFERENCES batches,
 action TEXT NOT NULL, reason TEXT, created TEXT NOT NULL
);
CREATE TABLE finance_days (
 account TEXT NOT NULL REFERENCES accounts, day TEXT NOT NULL, loaded TEXT NOT NULL, PRIMARY KEY(account,day)
);
CREATE TABLE charges (
 account TEXT NOT NULL REFERENCES accounts, day TEXT NOT NULL, source TEXT NOT NULL,
 posting_number TEXT, sku TEXT, kind TEXT NOT NULL, label TEXT NOT NULL, amount INTEGER NOT NULL,
 PRIMARY KEY (account,day,source)
);
CREATE INDEX postings_warehouse ON postings(warehouse,shift_day);
CREATE INDEX notes_posting ON notes(posting,id);
CREATE INDEX events_posting ON events(posting,id);
CREATE INDEX batches_warehouse ON batches(warehouse,id);
INSERT INTO accounts(id,label) VALUES ('defly','DeFly'),('lisivo','Lisivo');
PRAGMA user_version=1;
`

const detailChecks = `
CREATE TABLE posting_detail_checks (
 posting INTEGER PRIMARY KEY REFERENCES postings, checked_at TEXT NOT NULL
);
PRAGMA user_version=2;
`

const reconciledBatches = `
ALTER TABLE batches ADD COLUMN reconciled_day TEXT;
PRAGMA user_version=3;
`

const bulkHandoffs = `
ALTER TABLE postings ADD COLUMN handed_source TEXT;
ALTER TABLE accounts ADD COLUMN bulk_handoff_ready INTEGER NOT NULL DEFAULT 0;
PRAGMA user_version=4;
`

const returnReviews = `
ALTER TABLE returns ADD COLUMN destination TEXT;
CREATE TABLE return_review_resolutions (
 item INTEGER PRIMARY KEY REFERENCES items,
 outcome TEXT NOT NULL CHECK(outcome IN ('retained','received','fbo')),
 note TEXT NOT NULL, created TEXT NOT NULL
);
PRAGMA user_version=5;
`

const penaltyLookup = `
CREATE INDEX IF NOT EXISTS charges_penalty_posting ON charges(account,posting_number) WHERE kind='penalty';
PRAGMA user_version=6;
`

export function openStore(directory, demo = false) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, demo ? 'demo.sqlite' : 'fbs.sqlite')
  const db = new DatabaseSync(file)
  chmodSync(file, 0o600)
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000')
  const version = db.prepare('PRAGMA user_version').get().user_version
  const run = (sql, ...args) => db.prepare(sql).run(...args)
  const get = (sql, ...args) => db.prepare(sql).get(...args)
  const all = (sql, ...args) => db.prepare(sql).all(...args)
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  if (version === 0) transaction(() => db.exec(schema))
  if (version < 2) transaction(() => db.exec(detailChecks))
  if (version < 3) transaction(() => db.exec(reconciledBatches))
  if (version < 4) transaction(() => db.exec(bulkHandoffs))
  if (version < 5) transaction(() => db.exec(returnReviews))
  if (version < 6) transaction(() => db.exec(penaltyLookup))
  if (version > 6) throw new Error('Версия базы новее версии приложения.')
  async function snapshot() {
    const base = demo ? 'demo' : 'fbs'
    const destination = join(directory, base + '-backup-' + new Date().toISOString().replaceAll(':', '-') + '.sqlite')
    await backup(db, destination)
    chmodSync(destination, 0o600)
    return destination.split('/').at(-1)
  }
  return { run, get, all, transaction, snapshot, close: () => db.close() }
}

export const nowUtc = () => new Date().toISOString()

export class InputError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

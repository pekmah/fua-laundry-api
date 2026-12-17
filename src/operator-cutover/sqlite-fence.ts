/** Cooperative same-file SQLite DML fence, not an external sender drain.
 * Callers must independently stop all writers/senders and reconcile outcomes.
 * Privileged DDL, raw file access, replacement and other databases bypass it.
 */
// Bun provides this built-in in the deployed API image; project typings are Node-only.
// @ts-expect-error bun:sqlite is supplied by the Bun runtime
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const marker = '__laundrio_cutover_fence';
const markerSql = `CREATE TABLE "${marker}" (version INTEGER NOT NULL CHECK(version=1))`;
const prefix = '__laundrio_cutover_block_';
const quote = (s:string) => '"' + s.replaceAll('"','""') + '"';
const hash = (v:Uint8Array|string) => createHash('sha256').update(v).digest('hex');
type Row = {name:string;sql:string|null};

function privateDiagnostic(db:Database) {
 const path=db.filename as string;
 if(!path||!isAbsolute(path)||resolve(path)!==path||realpathSync(path)!==path)throw new Error('Private disposable database required');
 const rel=relative(realpathSync(tmpdir()),path),info=lstatSync(path),parent=lstatSync(dirname(path));
 if(!rel||rel.startsWith('..')||isAbsolute(rel)||!info.isFile()||info.nlink!==1||info.uid!==process.getuid?.()||(info.mode&0o077)!==0||!parent.isDirectory()||parent.uid!==process.getuid?.()||(parent.mode&0o077)!==0)throw new Error('Private disposable database required');
 return {dev:info.dev,ino:info.ino};
}

function tables(db:Database): Row[] {
 const rows = db.query("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Row[];
 if (rows.some(r => !r.sql || /^CREATE\s+VIRTUAL\s+TABLE\b/i.test(r.sql))) throw new Error('Unsupported table schema');
 return rows;
}
function triggerName(table:string, event:string) { return prefix + hash(table).slice(0,24) + '_' + event.toLowerCase(); }
function triggerSql(table:string,event:string) {
 return `CREATE TRIGGER ${quote(triggerName(table,event))} BEFORE ${event} ON ${quote(table)} BEGIN SELECT RAISE(ABORT, 'Cutover maintenance fence'); END`;
}
function checks(db:Database) {
 if ((db.query('PRAGMA integrity_check').get() as Record<string,unknown>)?.integrity_check !== 'ok' || db.query('PRAGMA foreign_key_check').all().length) throw new Error('Database integrity failed');
 for (const table of ['messages','branch_image_outbox','branch_customer_notifications']) {
  const rows=db.query(`SELECT status,count(*) AS n FROM ${quote(table)} GROUP BY status`).all() as {status:string;n:number}[];
  if(rows.some(r=>!['accepted','failed','canceled'].includes(r.status))) throw new Error('Unresolved message status');
 }
}
function reserved(db:Database) {
 return db.query("SELECT name,sql FROM sqlite_master WHERE substr(name,1,19) = '__laundrio_cutover_' ORDER BY name").all() as Row[];
}
function expected(db:Database) {
 const result=new Map<string,string>();
 for(const table of tables(db)) for(const event of ['INSERT','UPDATE','DELETE']) {
  const name=triggerName(table.name,event);if(result.has(name))throw new Error('Fence name collision');result.set(name,triggerSql(table.name,event));
 }
 return result;
}
function verifyLocked(db:Database) {
 const names=reserved(db), markerRow=names.find(r=>r.name===marker);
 if(!markerRow || names.filter(r=>r.name===marker).length!==1 || markerRow.sql!==markerSql)throw new Error('Fence marker missing or changed');
 const all=tables(db), expectedTriggers=expected(db);
 if(!all.some(x=>x.name===marker))throw new Error('Fence marker missing');
 const triggers=names.filter(r=>r.name!==marker);
 if(triggers.length!==expectedTriggers.size || triggers.some(t=>expectedTriggers.get(t.name)!==t.sql))throw new Error('Fence coverage differs');
 const state=db.query(`SELECT version FROM ${quote(marker)}`).all() as {version:number}[];
 if(state.length!==1 || state[0].version!==1)throw new Error('Fence marker invalid');
 return {tables:all.length, triggers:triggers.length};
}
function transactional<T>(db:Database, fn:()=>T):T {
 const identity=privateDiagnostic(db);
 db.exec('BEGIN IMMEDIATE');
 try {const current=privateDiagnostic(db);if(current.dev!==identity.dev||current.ino!==identity.ino)throw new Error('Database replaced');const result=fn();const after=privateDiagnostic(db);if(after.dev!==identity.dev||after.ino!==identity.ino)throw new Error('Database replaced');db.exec('COMMIT');return result;}catch(e){try{db.exec('ROLLBACK')}catch{}throw e;}
}
/** Pin data and schema from the same locked snapshot. Does not establish a drain. */
export function inspectFenceSource(db:Database) {
 return transactional(db,()=>{checks(db);if(reserved(db).length)throw new Error('Fence already present');return {snapshotSha256:hash(db.serialize()), externalSendsDrained:false, productionAuthorized:false};});
}
/** Atomically installs DML blocks after rechecking the exact locked snapshot. */
export function installFence(db:Database, expectedSnapshotSha256:string) {
 if(!/^[a-f0-9]{64}$/.test(expectedSnapshotSha256))throw new Error('Snapshot pin required');
 return transactional(db,()=>{
  checks(db);if(reserved(db).length)throw new Error('Reserved fence objects present');
  if(hash(db.serialize())!==expectedSnapshotSha256)throw new Error('Snapshot changed');
  db.exec(markerSql);
  db.exec(`INSERT INTO ${quote(marker)} (version) VALUES (1)`);
  for(const [name,sql] of expected(db)) {void name;db.exec(sql);}
  const coverage=verifyLocked(db);
  return {...coverage,externalSendsDrained:false,productionAuthorized:false};
 });
}
export function verifyFence(db:Database) {return transactional(db,()=>({...verifyLocked(db),externalSendsDrained:false,productionAuthorized:false}));}
/** Explicitly removes only the exact recognized fence under the same write lock. */
export function removeFence(db:Database) {
 return transactional(db,()=>{
  verifyLocked(db);
  for(const name of expected(db).keys())db.exec(`DROP TRIGGER ${quote(name)}`);
  db.exec(`DROP TABLE ${quote(marker)}`);
  return {removed:true, productionAuthorized:false};
 });
}

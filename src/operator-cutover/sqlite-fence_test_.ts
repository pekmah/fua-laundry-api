// @ts-expect-error Bun built-ins are supplied by the runtime
import { describe, expect, test } from 'bun:test';
// @ts-expect-error Bun built-ins are supplied by the runtime
import { Database } from 'bun:sqlite';
import { chmodSync, linkSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { inspectFenceSource, installFence, removeFence, verifyFence } from './sqlite-fence';

describe('cooperative SQLite cutover fence', () => {
 test('blocks independent process writes, rejects altered fence, resumes only after verified removal', () => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'fence-test-'))),path=join(root,'db');
  const db=new Database(path);try {
   db.exec('PRAGMA journal_mode=WAL; CREATE TABLE messages(status TEXT); CREATE TABLE branch_image_outbox(status TEXT); CREATE TABLE branch_customer_notifications(status TEXT); CREATE TABLE orders(id INTEGER);');
   chmodSync(path,0o600);const plan=inspectFenceSource(db);expect(plan.productionAuthorized).toBe(false);
   expect(()=>installFence(db,'0'.repeat(64))).toThrow('Snapshot changed');
   const installed=installFence(db,plan.snapshotSha256);expect(installed.tables).toBe(5);expect(installed.triggers).toBe(15);
   const source=`import {Database} from 'bun:sqlite';const d=new Database(process.argv[1]);try{d.exec('INSERT INTO orders VALUES(1)');process.exit(0)}catch(e){console.error(String(e));process.exit(9)}`;
   const blocked=spawnSync(process.execPath,['-e',source,path]);expect(blocked.status).toBe(9);expect(blocked.stderr.toString()).toContain('Cutover maintenance fence');
   expect(()=>db.exec('UPDATE __laundrio_cutover_fence SET version=1')).toThrow('Cutover maintenance fence');
   expect(verifyFence(db).triggers).toBe(15);
   const row=db.query("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE '__laundrio_cutover_block_%' LIMIT 1").get() as {name:string};
   db.exec(`DROP TRIGGER "${row.name}"`);
   expect(()=>verifyFence(db)).toThrow('Fence coverage differs');expect(()=>removeFence(db)).toThrow('Fence coverage differs');
  } finally {db.close();rmSync(root,{recursive:true,force:true});}
 });
 test('refuses unresolved sends and transaction changes and removes recognized fence',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'fence-test-'))),path=join(root,'db');const db=new Database(path);
  try {
   db.exec("CREATE TABLE messages(status TEXT); CREATE TABLE branch_image_outbox(status TEXT); CREATE TABLE branch_customer_notifications(status TEXT); CREATE TABLE orders(id INTEGER); INSERT INTO messages VALUES('unknown')");
   chmodSync(path,0o600);expect(()=>inspectFenceSource(db)).toThrow('Unresolved message status');db.exec('DELETE FROM messages');
   const source=inspectFenceSource(db);db.exec('INSERT INTO orders VALUES(9)');expect(()=>installFence(db,source.snapshotSha256)).toThrow('Snapshot changed');
   const next=inspectFenceSource(db);installFence(db,next.snapshotSha256);expect(removeFence(db).removed).toBe(true);db.exec('INSERT INTO orders VALUES(10)');
  } finally{db.close();rmSync(root,{recursive:true,force:true});}
 });
 test('blocks all DML after close and reopen in both journal modes',()=>{
  for(const mode of ['DELETE','WAL']) {
   const root=realpathSync(mkdtempSync(join(tmpdir(),'fence-test-'))),path=join(root,'db');let db=new Database(path);
   try {
    db.exec(`PRAGMA journal_mode=${mode}; CREATE TABLE messages(status TEXT); CREATE TABLE branch_image_outbox(status TEXT); CREATE TABLE branch_customer_notifications(status TEXT); CREATE TABLE orders(id INTEGER); INSERT INTO orders VALUES(1)`);
    chmodSync(path,0o600);installFence(db,inspectFenceSource(db).snapshotSha256);db.close();db=new Database(path);expect(verifyFence(db).triggers).toBe(15);
    for(const statement of ['INSERT INTO orders VALUES(2)','UPDATE orders SET id=2','DELETE FROM orders']){
     const code=`import {Database} from 'bun:sqlite';const d=new Database(process.argv[1]);try{d.exec(process.argv[2]);process.exit(0)}catch(e){console.error(String(e));process.exit(9)}`;
     const result=spawnSync(process.execPath,['-e',code,path,statement]);expect(result.status).toBe(9);expect(result.stderr.toString()).toContain('Cutover maintenance fence');
    }
    db.exec('CREATE TABLE new_table(id INTEGER)');expect(()=>verifyFence(db)).toThrow('Fence coverage differs');
   } finally{db.close();rmSync(root,{recursive:true,force:true});}
  }
 });
 test('failed install is atomic and changed marker is refused',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'fence-test-'))),path=join(root,'db');const db=new Database(path);
  try {
   db.exec('CREATE TABLE messages(status TEXT); CREATE TABLE branch_image_outbox(status TEXT); CREATE TABLE branch_customer_notifications(status TEXT); CREATE TABLE orders(id INTEGER)');
   chmodSync(path,0o600);expect(()=>installFence(db,'0'.repeat(64))).toThrow();
   expect(db.query("SELECT name FROM sqlite_master WHERE name LIKE '__laundrio_cutover_%'").all()).toHaveLength(0);
   installFence(db,inspectFenceSource(db).snapshotSha256);
   const triggers=db.query("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='__laundrio_cutover_fence'").all() as {name:string;sql:string}[];
   for(const t of triggers)db.exec(`DROP TRIGGER "${t.name}"`);
   db.exec('DROP TABLE __laundrio_cutover_fence; CREATE TABLE __laundrio_cutover_fence(version INTEGER); INSERT INTO __laundrio_cutover_fence VALUES(1)');
   for(const t of triggers)db.exec(t.sql);
   expect(()=>verifyFence(db)).toThrow('Fence marker missing or changed');expect(()=>removeFence(db)).toThrow('Fence marker missing or changed');
  } finally {db.close();rmSync(root,{recursive:true,force:true});}
 });
 test('operator CLI requires pinned install and verifies across process restarts',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'fence-test-'))),path=join(root,'db');const db=new Database(path);
  try {
   db.exec('CREATE TABLE messages(status TEXT); CREATE TABLE branch_image_outbox(status TEXT); CREATE TABLE branch_customer_notifications(status TEXT); CREATE TABLE orders(id INTEGER)');db.close();chmodSync(path,0o600);
   const cli=(...args:string[])=>spawnSync(process.execPath,['src/operator-cutover/sqlite-fence-cli.ts',...args],{encoding:'utf8'});
   expect(cli('install',path).status).toBe(1);
   const inspection=cli('inspect',path);expect(inspection.status).toBe(0);const plan=JSON.parse(inspection.stdout);expect(plan.externalSendsDrained).toBe(false);
   expect(cli('install',path,plan.snapshotSha256).status).toBe(0);expect(cli('verify',path).status).toBe(0);expect(cli('remove',path).status).toBe(0);
   expect(cli('verify',path).status).toBe(1);
   const link=join(root,'link');symlinkSync(path,link);expect(cli('inspect',link).status).toBe(1);
   const hard=join(root,'hard');linkSync(path,hard);expect(cli('inspect',path).status).toBe(1);const linked=new Database(path);try{expect(()=>inspectFenceSource(linked)).toThrow('Private disposable')}finally{linked.close()}rmSync(hard);
   chmodSync(path,0o644);expect(cli('inspect',path).status).toBe(1);chmodSync(path,0o600);
   const outside=mkdtempSync(join(process.cwd(),'outside-test-'));try{const other=join(outside,'db');const o=new Database(other);o.exec('CREATE TABLE orders(id INTEGER)');chmodSync(other,0o600);expect(()=>inspectFenceSource(o)).toThrow('Private disposable');o.close();expect(cli('inspect',other).status).toBe(1)}finally{rmSync(outside,{recursive:true,force:true})}
   expect(cli('inspect',path).status).toBe(0);
  } finally {try{db.close()}catch{}rmSync(root,{recursive:true,force:true});}
 });
});

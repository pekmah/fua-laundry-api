/** Explicit operator tool; never runs as a service or on application startup. */
// @ts-expect-error bun:sqlite is supplied by the Bun runtime
import { Database } from 'bun:sqlite';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve, dirname, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectFenceSource, installFence, removeFence, verifyFence } from './sqlite-fence';

const [action,path,pin,...extra]=process.argv.slice(2);
try {
 if(!path||!isAbsolute(path)||resolve(path)!==path||realpathSync(path)!==path||extra.length)throw new Error('Invalid database path');
 const root=realpathSync(tmpdir()),rel=relative(root,path), info=lstatSync(path), parent=lstatSync(dirname(path));
 if(!rel||rel.startsWith('..')||isAbsolute(rel)||!info.isFile()||info.nlink!==1||info.uid!==process.getuid?.()||(info.mode&0o077)!==0||!parent.isDirectory()||parent.uid!==process.getuid?.()||(parent.mode&0o077)!==0)throw new Error('Private disposable database required');
 if(!['inspect','install','verify','remove'].includes(action??'') || (action==='install' ? !pin : pin!==undefined))throw new Error('Invalid command');
 const db=new Database(path,{readonly:false,create:false,strict:true});
 try {
  const current=lstatSync(path);if(current.dev!==info.dev||current.ino!==info.ino)throw new Error('Database changed');
  db.exec('PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON');
  const result=action==='inspect'?inspectFenceSource(db):action==='install'?installFence(db,pin!):action==='verify'?verifyFence(db):removeFence(db);
  console.log(JSON.stringify(result));
 } finally {db.close()}
} catch {
 console.error('Fence operation refused; investigate before proceeding.');
 process.exitCode=1;
}

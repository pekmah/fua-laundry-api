/** Necessary startup checks, not an attestation of a safe production cutover. */
import type { Client } from '@libsql/client';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function verifyBranchReadiness(client:Pick<Client,'execute'>, privateMediaEnabled:boolean) {
 const root=join(process.cwd(),'src/db/baseline');
 const journal=JSON.parse(await readFile(join(root,'meta/_journal.json'),'utf8')) as {entries:{tag:string;when:number}[]};
 const actual=(await client.execute('SELECT hash,created_at FROM __drizzle_migrations ORDER BY created_at')).rows;
 if(actual.length!==journal.entries.length)throw new Error('Branch baseline incomplete');
 for(let i=0;i<actual.length;i++){
  const entry=journal.entries[i],hash=createHash('sha256').update(await readFile(join(root,entry.tag+'.sql'))).digest('hex');
  if(actual[i].hash!==hash||Number(actual[i].created_at)!==entry.when)throw new Error('Branch baseline mismatch');
 }
 const integrity=(await client.execute('PRAGMA integrity_check')).rows;
 if(integrity.length!==1||String(Object.values(integrity[0])[0])!=='ok'||(await client.execute('PRAGMA foreign_key_check')).rows.length)throw new Error('Branch database integrity failed');
 const baseline=await readFile(join(root,'0024_assignment_quarantine.sql'),'utf8');
 for(const name of ['orders_assignment_quarantine_before','orders_assignment_quarantine_after']){
  const expected=baseline.match(new RegExp('CREATE TRIGGER `'+name+'`[\\s\\S]*?\\nEND;'))?.[0].trim().replace(/;$/,'');
  const row=(await client.execute({sql:"SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?",args:[name]})).rows[0];
  if(!expected||typeof row?.sql!=='string'||row.sql.trim().replace(/;$/,'')!==expected)throw new Error('Branch assignment guard differs');
 }
 const branch=(await client.execute("SELECT count(*) AS n FROM branches b JOIN organisations o ON o.id=b.organisation_id WHERE b.active=1 AND o.active=1")).rows[0];
 if(Number(branch?.n)<1)throw new Error('No active branch');
 const noOwner=await client.execute("SELECT 1 FROM branches b JOIN organisations o ON o.id=b.organisation_id WHERE b.active=1 AND o.active=1 AND NOT EXISTS (SELECT 1 FROM branch_memberships m JOIN users u ON u.id=m.user_id WHERE m.branch_id=b.id AND m.role='owner' AND m.active=1 AND u.active=1) LIMIT 1");
 if(noOwner.rows.length)throw new Error('Branch owner missing');
 for(const table of ['orders','laundry_categories','payment_modes','payment_mode_setup','machines','machine_loads','schedule_forecasts','appointments']){
  if((await client.execute(`SELECT 1 FROM "${table}" WHERE branch_id IS NULL LIMIT 1`)).rows.length)throw new Error('Unassigned branch resources');
 }
 for(const table of ['messages','branch_image_outbox','branch_customer_notifications']){
  const allowed=table==='messages'?"'pending','accepted','failed','canceled'":"'accepted','failed','canceled'";
  if((await client.execute(`SELECT 1 FROM "${table}" WHERE status IS NULL OR status NOT IN (${allowed}) LIMIT 1`)).rows.length)throw new Error('Unresolved notification status');
 }
 if((await client.execute('SELECT 1 FROM branch_customer_settings WHERE link_active=1 OR notifications_enabled=1 LIMIT 1')).rows.length)throw new Error('Unsupported customer tracking settings');
 const imageCount=Number((await client.execute('SELECT count(*) AS n FROM images')).rows[0]?.n);
 if(imageCount>0&&!privateMediaEnabled)throw new Error('Private media unavailable');
 if((await client.execute("SELECT 1 FROM images i LEFT JOIN private_media p ON p.image_id=i.id LEFT JOIN orders o ON o.id=i.order_id WHERE p.id IS NULL OR o.branch_id IS NULL OR i.url IS NOT ('/private-media/' || p.id) OR i.public_id IS NOT ('private:' || p.id) LIMIT 1")).rows.length)throw new Error('Image assignment incomplete');
}

import { createClient } from '@libsql/client';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('enforces real assignment quarantine and preserves message history', async () => {
 const dir=mkdtempSync(join(tmpdir(),'laundrio-assignment-'));const url=`file:${join(dir,'fixture.db')}`;
 const env={...process.env,NODE_ENV:'test',DATABASE_URL:url};const db=createClient({url});
 try {
  const migrated=spawnSync('bun',['run','src/db/migrate.ts'],{cwd:process.cwd(),env,encoding:'utf8'});expect(migrated.status,migrated.stderr).toBe(0);
  await db.execute("INSERT INTO users(id,name,email,password) VALUES (1,'Fixture','quarantine@example.test','unused')");
  await db.execute("INSERT INTO organisations(id,name,created_at) VALUES (1,'Fixture',1)");
  await db.execute("INSERT INTO branches(id,organisation_id,name,created_at) VALUES (1,1,'Main',1)");
  await db.execute("INSERT INTO orders(id,owner_id,customer_name,customer_phone,total_amount,payment_amount,order_number,tracking_token) VALUES (1,1,'Fixture','254700000000',0,0,'TEST-1','test-token')");
  await db.execute("INSERT INTO customer_tracking_settings(order_id,link_active,notifications_enabled,updated_at) VALUES (1,1,1,1)");
  await db.execute("INSERT INTO messages(id,order_id,recipient,status,template_name,payload) VALUES (1,1,'254700000000','pending','order_created','{\"kind\":\"text\",\"text\":\"pending\"}'),(2,1,'254700000000','unknown','order_created','{\"kind\":\"text\",\"text\":\"uncertain\"}'),(3,1,'254700000000','accepted','order_created','{\"kind\":\"text\",\"text\":\"accepted\"}')");
  await db.execute("INSERT INTO images(id,order_id,url,public_id) VALUES (1,1,'/private-media/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','private:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')");
  await db.execute("INSERT INTO private_media(id,image_id,object_key,content_type,size_bytes,sha256) VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',1,'migration-staging/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc','image/png',1,'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd')");
  await expect(db.execute('UPDATE orders SET branch_id=1 WHERE id=1')).rejects.toThrow('public media requires private migration');
  expect((await db.execute('SELECT branch_id FROM orders WHERE id=1')).rows[0].branch_id).toBeNull();
  expect((await db.execute('SELECT link_active,notifications_enabled FROM customer_tracking_settings WHERE order_id=1')).rows[0]).toMatchObject({link_active:1,notifications_enabled:1});
  expect((await db.execute('SELECT status FROM messages ORDER BY id')).rows.map(x=>x.status)).toEqual(['pending','unknown','accepted']);
  await db.execute('DELETE FROM private_media');await db.execute('DELETE FROM images');
  await db.execute("INSERT INTO laundry_categories(id,owner_id,name,unit,unit_price) VALUES (1,1,'Fixture','piece',1)");
  await db.execute('INSERT INTO laundry_items(id,laundry_category_id,order_id,quantity) VALUES (1,1,1,1)');
  await db.execute("INSERT INTO tracked_units(id,laundry_item_id,kind,covered_quantity,created_at) VALUES (1,1,'garment',1,1)");
  await db.execute("INSERT INTO unit_quality_events(id,unit_id,kind,photo_url,recorded_by,recorded_at) VALUES (1,1,'condition','/private-media/quality',1,1)");
  await expect(db.execute('UPDATE orders SET branch_id=1 WHERE id=1')).rejects.toThrow('public media requires private migration');
  await db.execute('DELETE FROM unit_quality_events');
  await db.execute("INSERT INTO messages(id,order_id,recipient,status,template_name,payload) VALUES (4,1,'254700000000','accepted','order_image','{\"kind\":\"image\",\"url\":\"https://example.invalid/a\"}')");
  await expect(db.execute('UPDATE orders SET branch_id=1 WHERE id=1')).rejects.toThrow('public media requires private migration');
  await db.execute('DELETE FROM messages WHERE id=4');
  await db.execute("UPDATE messages SET status='sending' WHERE id=1");
  await expect(db.execute('UPDATE orders SET branch_id=1 WHERE id=1')).rejects.toThrow('legacy notification is in flight');
  await db.execute("UPDATE messages SET status='pending' WHERE id=1");
  const before=(await db.execute('SELECT id,payload FROM messages ORDER BY id')).rows;
  await db.execute('UPDATE orders SET branch_id=1 WHERE id=1');
  expect((await db.execute('SELECT status FROM messages ORDER BY id')).rows.map(x=>x.status)).toEqual(['canceled','unknown','accepted']);
  expect((await db.execute('SELECT id,payload FROM messages ORDER BY id')).rows).toEqual(before);
  expect((await db.execute('SELECT link_active,notifications_enabled FROM customer_tracking_settings WHERE order_id=1')).rows[0]).toMatchObject({link_active:0,notifications_enabled:0});
  expect((await db.execute('PRAGMA foreign_key_check')).rows).toEqual([]);
 } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});

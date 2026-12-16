import { sql } from 'drizzle-orm';
import { check, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { users } from './auth';
import { branches } from './tenancy';
import { trackedUnits } from './tracked-units';

// Staging keys are internal identifiers, never public or presigned URLs.
// Claims must be made in the same DB transaction as the eventual attachment.
export const privateUploads=sqliteTable('private_uploads',{
 id:text('id').primaryKey(),
 actorId:integer('actor_id').notNull().references(()=>users.id),
 branchId:integer('branch_id').references(()=>branches.id),
 targetUnitId:integer('target_unit_id').references(()=>trackedUnits.id),
 purpose:text('purpose',{enum:['order','quality']}).notNull(),
 requestHash:text('request_hash').notNull(),
 objectKey:text('object_key').notNull(),
 contentType:text('content_type').notNull(),
 sizeBytes:integer('size_bytes').notNull(),
 sha256:text('sha256').notNull(),
 state:text('state',{enum:['pending','ready','claimed','deleting','deleted']}).notNull().default('pending'),
 createdAt:integer('created_at',{mode:'timestamp'}).notNull().$defaultFn(()=>new Date()),
},t=>[uniqueIndex('private_upload_object_key').on(t.objectKey),check('private_upload_purpose',sql`${t.purpose} IN ('order','quality')`),check('private_upload_state',sql`${t.state} IN ('pending','ready','claimed','deleting','deleted')`),check('private_upload_size',sql`${t.sizeBytes}>0 AND ${t.sizeBytes}<=20971520`)]);

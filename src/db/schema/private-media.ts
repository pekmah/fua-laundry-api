import { sql } from 'drizzle-orm';
import { check, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { image } from './order';
import { qualityEvents } from './tracked-units';

// Keys are private object identifiers, never bearer URLs. Exactly one existing
// record owns each object; legacy URLs are not changed by this migration.
export const privateMedia = sqliteTable('private_media', {
 id: text('id').primaryKey(),
 objectKey: text('object_key').notNull(),
 imageId: integer('image_id').references(() => image.id),
 qualityEventId: integer('quality_event_id').references(() => qualityEvents.id),
 contentType: text('content_type').notNull(),
 sizeBytes: integer('size_bytes').notNull(),
 sha256: text('sha256').notNull(),
}, t => [uniqueIndex('private_media_key_unique').on(t.objectKey), uniqueIndex('private_media_image_unique').on(t.imageId), uniqueIndex('private_media_quality_unique').on(t.qualityEventId), check('private_media_one_parent',sql`(${t.imageId} IS NOT NULL) <> (${t.qualityEventId} IS NOT NULL)`), check('private_media_size',sql`${t.sizeBytes} > 0 AND ${t.sizeBytes} <= 20971520`)]);

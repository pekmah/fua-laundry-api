import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { order } from './order';
import { users } from './auth';
import { branches } from './tenancy';

export const appointments = sqliteTable('appointments', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  branchId: integer('branch_id').references(() => branches.id),
  orderId: integer('order_id').notNull().references(() => order.id),
  ownerId: integer('owner_id').notNull().references(() => users.id),
  kind: text('kind', { enum: ['pickup', 'delivery'] }).notNull(),
  scheduledAt: integer('scheduled_at', { mode: 'timestamp' }).notNull(),
  address: text('address').notNull(),
  status: text('status', { enum: ['scheduled', 'completed', 'cancelled'] }).notNull().default('scheduled'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

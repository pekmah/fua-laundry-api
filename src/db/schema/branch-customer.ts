import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { users } from './auth';
import { order } from './order';
import { branches } from './tenancy';
import { customerUpdates } from './customer-tracking';
import { scheduleForecasts } from './scheduling';

export const branchCustomerSettings = sqliteTable('branch_customer_settings', {
 orderId:integer('order_id').primaryKey().references(()=>order.id),
 branchId:integer('branch_id').notNull().references(()=>branches.id),
 tokenHash:text('token_hash'), linkActive:integer('link_active',{mode:'boolean'}).notNull().default(false),
 showMilestones:integer('show_milestones',{mode:'boolean'}).notNull().default(false),
 showEstimate:integer('show_estimate',{mode:'boolean'}).notNull().default(false),
 showPayments:integer('show_payments',{mode:'boolean'}).notNull().default(false),
 notificationsEnabled:integer('notifications_enabled',{mode:'boolean'}).notNull().default(false),
 consentAt:integer('consent_at',{mode:'timestamp'}), consentBy:integer('consent_by').references(()=>users.id), consentRecipient:text('consent_recipient'),
 updatedAt:integer('updated_at',{mode:'timestamp'}).notNull().$defaultFn(()=>new Date()),
},t=>[uniqueIndex('branch_customer_token_unique').on(t.tokenHash),index('branch_customer_settings_branch_idx').on(t.branchId)]);
export const branchConsentEvents = sqliteTable('branch_customer_consent_events', {
 id:integer('id').primaryKey({autoIncrement:true}),orderId:integer('order_id').notNull().references(()=>order.id),branchId:integer('branch_id').notNull().references(()=>branches.id),kind:text('kind',{enum:['opt_in','opt_out']}).notNull(),actorId:integer('actor_id').notNull().references(()=>users.id),createdAt:integer('created_at',{mode:'timestamp'}).notNull().$defaultFn(()=>new Date()),
},t=>[index('branch_consent_order_idx').on(t.orderId),check('branch_consent_kind_check',sql`${t.kind} IN ('opt_in','opt_out')`)]);
export const branchCustomerNotifications = sqliteTable('branch_customer_notifications', {
 id:integer('id').primaryKey({autoIncrement:true}),orderId:integer('order_id').notNull().references(()=>order.id),branchId:integer('branch_id').notNull().references(()=>branches.id),updateId:integer('update_id').notNull().references(()=>customerUpdates.id),kind:text('kind',{enum:['milestone','estimate']}).notNull(),recipient:text('recipient').notNull(),status:text('status',{enum:['pending','sending','accepted','failed','unknown','canceled']}).notNull().default('pending'),claimedAt:integer('claimed_at',{mode:'timestamp'}),createdAt:integer('created_at',{mode:'timestamp'}).notNull().$defaultFn(()=>new Date()),
},t=>[uniqueIndex('branch_notification_update_unique').on(t.updateId),index('branch_notification_order_idx').on(t.orderId),check('branch_notification_status_check',sql`${t.status} IN ('pending','sending','accepted','failed','unknown','canceled')`)]);
export const branchForecastFingerprints = sqliteTable('branch_forecast_fingerprints', {
 forecastId:integer('forecast_id').primaryKey().references(()=>scheduleForecasts.id),branchId:integer('branch_id').notNull().references(()=>branches.id),fingerprint:text('fingerprint').notNull(),
});

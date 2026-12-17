import { integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { branches } from './tenancy';
import { order } from './order';
import { users } from './auth';
export const invoices = sqliteTable('invoices', {
 id: integer('id').primaryKey({autoIncrement:true}),
 branchId: integer('branch_id').notNull().references(() => branches.id),
 orderId: integer('order_id').notNull().references(() => order.id),
 invoiceNumber: text('invoice_number').notNull().unique(),
 snapshot: text('snapshot', {mode:'json'}).notNull().$type<{businessName:string; currency:string; orderNumber:string; customerName:string; negotiatedAmount:number; lines:{serviceName:string;serviceUnit:string;unitPrice:number;quantity:number}[]}>(),
 createdBy: integer('created_by').notNull().references(() => users.id),
 createdAt: integer('created_at',{mode:'timestamp'}).notNull(),
}, t => [uniqueIndex('invoices_branch_order_unique').on(t.branchId,t.orderId)]);

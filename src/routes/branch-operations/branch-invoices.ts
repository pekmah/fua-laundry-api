import { randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import db from '@/db';
import { invoices } from '@/db/schema/invoices';
import { laundryItem, order } from '@/db/schema/order';
import { branches, organisations } from '@/db/schema/tenancy';
import { branchAccessStillAllowed, branchIdFromParam, resolveBranchAccess, type BranchActor } from '@/lib/branch-access';
import { createRouter } from '@/lib/create-app';
const app = createRouter();
async function access(c:any, write:boolean) {
 const actor=c.get('user') as BranchActor | undefined;
 if (!actor) throw new HTTPException(401,{message:'Authentication required.'});
 return resolveBranchAccess(actor,branchIdFromParam(c.req.param('branchId')),write?'orders:status':'orders:read');
}
function orderId(c:any) { const raw=c.req.param('orderId'); const id=Number(raw); if(!/^[1-9]\d*$/.test(raw)||!Number.isSafeInteger(id)) throw new HTTPException(404,{message:'Order not found.'}); return id; }
app.get('/branches/:branchId/orders/:orderId/invoice',async c=>{
 const a=await access(c,false), id=orderId(c);
 const [row]=await db.select({invoice:invoices}).from(invoices).innerJoin(order,eq(order.id,invoices.orderId)).where(and(eq(invoices.branchId,a.branchId),eq(order.branchId,a.branchId),eq(order.id,id),branchAccessStillAllowed(a))).limit(1);
 if(!row) throw new HTTPException(404,{message:'Invoice not found.'}); return c.json(row.invoice);
});
app.post('/branches/:branchId/orders/:orderId/invoice',async c=>{
 const a=await access(c,true), id=orderId(c);
 const invoice=await db.transaction(async tx=>{
  const [found]=await tx.select({order, businessName:organisations.name, currency:organisations.currency}).from(order).innerJoin(branches,eq(order.branchId,branches.id)).innerJoin(organisations,eq(branches.organisationId,organisations.id)).where(and(eq(order.id,id),eq(order.branchId,a.branchId),branchAccessStillAllowed(a))).limit(1);
  if(!found) throw new HTTPException(404,{message:'Order not found.'});
  const [prior]=await tx.select().from(invoices).where(and(eq(invoices.branchId,a.branchId),eq(invoices.orderId,id))).limit(1); if(prior) return prior;
  const lines=await tx.select({serviceName:laundryItem.serviceName,serviceUnit:laundryItem.serviceUnit,unitPrice:laundryItem.unitPrice,quantity:laundryItem.quantity}).from(laundryItem).where(eq(laundryItem.orderId,id));
  if(!lines.length||lines.some(x=>!x.serviceName||!x.serviceUnit||x.unitPrice===null||!Number.isSafeInteger(x.unitPrice)||x.unitPrice<0||!Number.isSafeInteger(x.quantity)||x.quantity<=0)||!Number.isSafeInteger(found.order.paymentAmount)||found.order.paymentAmount<0) throw new HTTPException(409,{message:'Order line snapshots need review before invoicing.'});
  let lineTotal = 0;
  for (const line of lines) {
   const amount = line.unitPrice! * line.quantity;
   if (!Number.isSafeInteger(amount) || !Number.isSafeInteger(lineTotal + amount)) throw new HTTPException(409,{message:'Order line totals need review before invoicing.'});
   lineTotal += amount;
  }
  if (!Number.isSafeInteger(found.order.totalAmount) || found.order.totalAmount < 0 || lineTotal !== found.order.totalAmount) throw new HTTPException(409,{message:'Order line totals need review before invoicing.'});
  const snapshot={businessName:found.businessName,currency:found.currency,orderNumber:found.order.orderNumber,customerName:found.order.customerName,negotiatedAmount:found.order.paymentAmount,lines:lines as {serviceName:string;serviceUnit:string;unitPrice:number;quantity:number}[]};
  const [saved]=await tx.insert(invoices).values({branchId:a.branchId,orderId:id,invoiceNumber:randomBytes(18).toString('base64url'),snapshot,createdBy:a.actorId,createdAt:new Date()}).onConflictDoNothing({target:[invoices.branchId,invoices.orderId]}).returning();
  if(saved) return saved;
  const [existing]=await tx.select().from(invoices).where(and(eq(invoices.branchId,a.branchId),eq(invoices.orderId,id))).limit(1); if(!existing) throw new HTTPException(409,{message:'Invoice could not be issued. Retry.'}); return existing;
 }); return c.json(invoice);
});
export default app;

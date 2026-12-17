CREATE TABLE invoices (
 id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
 branch_id INTEGER NOT NULL REFERENCES branches(id),
 order_id INTEGER NOT NULL REFERENCES orders(id),
 invoice_number TEXT NOT NULL UNIQUE,
 snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
 created_by INTEGER NOT NULL REFERENCES users(id),
 created_at INTEGER NOT NULL,
 UNIQUE(branch_id, order_id)
);

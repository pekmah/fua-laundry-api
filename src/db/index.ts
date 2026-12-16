import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";

import env from "@/env";

import * as schema from "./schema";
import * as auth from "./schema/auth";
import * as laundryCategories from "./schema/laundry-categories";
import * as order from "./schema/order";
import * as paymentModes from "./schema/payment-modes";
import * as trackedUnits from "./schema/tracked-units";
import * as scheduling from "./schema/scheduling";
import * as customerTracking from "./schema/customer-tracking";
import * as tenancy from "./schema/tenancy";

const client = createClient({
  url: env.DATABASE_URL,
  authToken: env.DATABASE_AUTH_TOKEN,
});

const db = drizzle(client, {
  schema: {
    ...schema,
    ...auth,
    ...laundryCategories,
    ...order,
    ...paymentModes,
    ...trackedUnits,
    ...scheduling,
    ...customerTracking,
    ...tenancy,
  },
});

export default db;

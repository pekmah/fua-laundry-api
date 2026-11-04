import { genSaltSync, hashSync } from "bcrypt-ts";
import { eq } from "drizzle-orm";
import db from "./index";
import { insertUsersSchema, users } from "./schema/auth";

// Read credentials from stdin so passwords are not command-line arguments.
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const input = insertUsersSchema.parse(JSON.parse(raw));
const existing = await db.query.users.findFirst({ where: eq(users.email, input.email) });
if (existing) throw new Error("An account with this email already exists");
const [created] = await db.insert(users).values({ ...input, password: hashSync(input.password, genSaltSync(12)) }).returning({ id: users.id, email: users.email });
console.log(JSON.stringify(created));

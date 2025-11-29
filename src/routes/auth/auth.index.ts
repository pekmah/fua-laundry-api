import { createRouter } from "@/lib/create-app";

import * as handlers from "./auth.handlers";
import * as routes from "./auth.routes";

const router = createRouter()
  .openapi(routes.login, handlers.login)
  .openapi(routes.signup, handlers.signup)
  .openapi(routes.listAllUsers, handlers.getAllUsers)
  .openapi(routes.deleteByEmail, handlers.deleteByEmail);

export default router;

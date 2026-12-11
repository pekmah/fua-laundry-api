import { createRouter } from "@/lib/create-app";

import recovery from "./password-recovery";
import * as handlers from "./auth.handlers";
import * as routes from "./auth.routes";

const router = createRouter()
  .route("/", recovery)
  .openapi(routes.login, handlers.login)
  .openapi(routes.signup, handlers.signup);

export default router;

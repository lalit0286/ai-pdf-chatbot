import type { AuthContext } from "../middleware/require-auth";

declare global {
  namespace Express {
    interface Request {
      /** Set by requireAuth. Read it through currentUserId(), never directly. */
      auth?: AuthContext;
    }
  }
}

export {};

import { z } from "zod";
import { ERROR_CODES } from "../constants/error-codes";

/** The body of every non-2xx API response. */
export const apiErrorResponseSchema = z.object({
  error: z.object({
    code: z.enum(ERROR_CODES),
    message: z.string(),
    /** Matches the `requestId` in the server logs. */
    requestId: z.string(),
    /** Field-level problems, present for VALIDATION_ERROR. */
    details: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  }),
});

export type ApiErrorResponse = z.infer<typeof apiErrorResponseSchema>;
export type ApiErrorDetail = NonNullable<ApiErrorResponse["error"]["details"]>[number];

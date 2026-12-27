import type { FieldValues, Path, UseFormSetError } from "react-hook-form";
import { ApiError } from "@/lib/http";

/**
 * Puts an API failure on the form: field errors next to their fields, and
 * anything else as a message for the whole form. Returns that message.
 */
export function applyApiError<T extends FieldValues>(
  error: unknown,
  setError: UseFormSetError<T>,
  fields: readonly Path<T>[],
): string | null {
  if (!(error instanceof ApiError)) {
    return "Can’t reach the server. Check your connection and try again.";
  }
  if (error.body.code === "VALIDATION_ERROR" && error.body.details) {
    let unplaced = false;
    for (const detail of error.body.details) {
      const field = fields.find((name) => name === detail.path);
      if (field) setError(field, { message: detail.message }, { shouldFocus: true });
      else unplaced = true;
    }
    return unplaced ? error.message : null;
  }
  return error.message;
}

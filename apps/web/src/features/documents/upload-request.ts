import { documentResponseSchema, PDF_MIME_TYPE, type DocumentDto } from "@pdf-chat/shared";
import { withAuthRetry } from "@/lib/api-client";
import { apiUrl, errorFromResponse } from "@/lib/http";

export interface UploadOptions {
  signal?: AbortSignal;
  /** Fraction of the file sent so far, 0 to 1. */
  onProgress?: (fraction: number) => void;
}

/** The upload was cancelled through its AbortSignal. */
export class UploadCancelledError extends Error {
  constructor() {
    super("Upload cancelled");
    this.name = "UploadCancelledError";
  }
}

function send(file: File, token: string | null, { signal, onProgress }: UploadOptions) {
  return new Promise<DocumentDto>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UploadCancelledError());
      return;
    }
    // XMLHttpRequest, not fetch: only it reports upload progress everywhere.
    const xhr = new XMLHttpRequest();
    xhr.open("POST", apiUrl("/api/documents"));
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.responseType = "json";

    const abort = () => xhr.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const done = () => signal?.removeEventListener("abort", abort);

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded / event.total);
    };
    xhr.onload = () => {
      done();
      const body: unknown = xhr.response;
      if (xhr.status === 201) {
        const parsed = documentResponseSchema.safeParse(body);
        if (parsed.success) resolve(parsed.data.document);
        else reject(new Error("Unexpected response from the API"));
      } else {
        reject(errorFromResponse(xhr.status, body));
      }
    };
    xhr.onerror = () => {
      done();
      reject(new Error("The upload failed. Check your connection and try again."));
    };
    xhr.onabort = () => {
      done();
      reject(new UploadCancelledError());
    };

    const form = new FormData();
    // Some systems report no type for a .pdf: send the one the API expects.
    form.append(
      "file",
      file.type === PDF_MIME_TYPE ? file : new File([file], file.name, { type: PDF_MIME_TYPE }),
    );
    xhr.send(form);
  });
}

/**
 * Uploads one PDF, reporting progress. An expired access token gets the same
 * treatment as any API call: refresh once, then send again from the start.
 */
export function uploadDocument(file: File, options: UploadOptions = {}): Promise<DocumentDto> {
  return withAuthRetry((token) => {
    options.onProgress?.(0);
    return send(file, token, options);
  });
}

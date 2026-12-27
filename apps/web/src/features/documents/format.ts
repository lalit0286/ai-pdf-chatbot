import { DOCUMENT_STATUS_LABELS, type DocumentStatus } from "@pdf-chat/shared";

const UNITS = ["B", "KB", "MB", "GB"] as const;

/** 1536 → "1.5 KB". Powers of 1024, as file managers show them. */
export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  return `${value.toFixed(digits).replace(/\.0$/, "")} ${UNITS[unit]}`;
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export const formatDate = (iso: string) => dateFormat.format(new Date(iso));
export const formatDateTime = (iso: string) => dateTimeFormat.format(new Date(iso));

/**
 * What the UI calls a status. EXTRACTED is "Text extracted", not "Ready":
 * the document cannot be searched or chatted with until Phases 6 and 7.
 */
export const statusLabel = (status: DocumentStatus) => DOCUMENT_STATUS_LABELS[status];

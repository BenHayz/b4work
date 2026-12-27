/** An id for changes that belong together, so that they can be undone together. */
export function createClientBatchId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // Browsers only have randomUUID on this computer or over HTTPS
  return `batch-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

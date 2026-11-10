import { createLogger } from "@gadgets/observability/logger";
import { FastmailError } from "./errors";

/** The package's one logger. Never pass it a token, a message body, or a push URL (it holds a secret). */
export const logger = createLogger<{
  vendorId: string; code: string; actionId: number; kind: string; facetId: string;
}>({ component: "gatekeeper.fastmail", vendorId: "fastmail" });

/** The stable `FastmailErrorCode` of a caught value, if it has one. */
export function errorCode(error: unknown): string | undefined {
  return error instanceof FastmailError ? error.code : undefined;
}

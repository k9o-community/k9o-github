/**
 * k9o-github: the audit event for an outbound call, content-free and best effort.
 *
 * One event after each call attempt: the route name, the status class (`2xx`, `4xx`, `5xx`, or `unsent` when core wrote no
 * request) and the owner and repository names the call named. Never a title, body, comment, label, branch, input or any
 * GitHub answer. A failed or refused emit never fails the call (the route swallows it).
 */
import type { ExtensionClient } from "@k9o/extension-runtime";
import type { AuditEvent } from "./routes.ts";

type AuditNamespace = ExtensionClient["audit"];

export const OUTBOUND_CALL_EVENT = "extension.github.outbound_call";

/** The closed payload: exactly these keys, nothing else is copied from the event. */
export function outboundCallPayload(e: AuditEvent): Record<string, unknown> {
  return { route: e.route, status_class: e.statusClass, owner: e.owner, ...(e.repo !== undefined ? { repo: e.repo } : {}) };
}

export function emitOutboundCall(audit: AuditNamespace, e: AuditEvent): Promise<void> {
  return audit.emit(OUTBOUND_CALL_EVENT, outboundCallPayload(e));
}

/**
 * Who else may see what a binding reads.
 *
 * A Fastmail account's mail and contacts are private to it: JMAP gives this gatekeeper no per-folder
 * or per-contact ACL to check another person against. So every read reports the JMAP account its
 * data came from (see `resource.ts`), and a collaborator may see it only when their own Fastmail
 * connection is to that same account. Every read goes through the helpers here, so none can leave
 * out what it disclosed.
 */

import type { RpcStub } from "cloudflare:workers";
import type {
  ApprovalQueue,
  GatekeeperUserVerifier,
  ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import { observerAccessVerifier, type VerifyObserverAccess } from "@gadgets/gatekeeper-kit/observers";
import {
  contactsAccountSubresource,
  mailAccountSubresource,
  parseAccountSubresource,
  type FastmailAccountKind,
} from "./resource";

type ObservationQueue = Pick<RpcStub<ApprovalQueue>, "authorizeObservation">;

/** What a read says about itself; the helper adds the account it disclosed. */
export type Read = Omit<ObservationDescription, "subresources">;

// The shared type still makes `subresources` optional, and omitting it selects the legacy
// protocol. Requiring it here turns an omission into a type error.
function authorize(
    queue: ObservationQueue, description: ObservationDescription & { subresources: string[] }): Promise<void> {
  return queue.authorizeObservation(description);
}

/**
 * The JMAP account(s) a read's data came from: the grant it was fetched with, or, for a cursor, the
 * ids of every grant its pages were fetched with (one, unless the connection was moved to another
 * account mid-walk).
 */
export type ReadSource = { accountId: string } | ReadonlySet<string>;

function sourceIds(source: ReadSource): string[] {
  const ids = source instanceof Set ? [...source] : [(source as { accountId: string }).accountId];
  // A read must name its source: with none, it would authorize as if nothing restricted it.
  if (ids.length === 0) throw new Error("A Fastmail read did not record the account it read.");
  return ids;
}

/**
 * Authorizes a read of the mailbox: mail, folders, drafts, attachments and masked addresses of the
 * primary Mail account. Throws, before anything is authorized, when the grant has no account id.
 */
export async function authorizeMailRead(queue: ObservationQueue, source: ReadSource, read: Read): Promise<void> {
  await authorize(queue, { ...read, subresources: sourceIds(source).map(mailAccountSubresource) });
}

/** Authorizes a read of contacts or contact groups of the primary Contacts account. */
export async function authorizeContactsRead(queue: ObservationQueue, source: ReadSource, read: Read): Promise<void> {
  await authorize(queue, { ...read, subresources: sourceIds(source).map(contactsAccountSubresource) });
}

/**
 * The verifier's vendor-specific method: the JMAP account id the observer's own connection reads
 * for `kind`. It throws when the connection can't say (not connected, no Contacts scope, Fastmail
 * unreachable for a grant that never recorded the id), which is indeterminate, not a denial.
 */
export interface FastmailVerifierApi extends GatekeeperUserVerifier {
  accountId(kind: FastmailAccountKind): Promise<string>;
}

/**
 * `verifyObserverAccess()` for a binding that reports accounts of `kind`. An ID this binding never
 * reports is refused rather than read as some nearby resource. An observer passes only when their
 * own connection's account for `kind` is every account asked about.
 */
export function accountAccessVerifier(kind: FastmailAccountKind): VerifyObserverAccess {
  const verify = observerAccessVerifier({
    hasCollectionAccess: async (verifier: Fetcher<FastmailVerifierApi>, subresources) => {
      const observer = await verifier.accountId(kind);
      return subresources.map(id => parseAccountSubresource(id)?.accountId === observer);
    },
  });
  return async (observers, subresources) => {
    if (!subresources.every(id => parseAccountSubresource(id)?.kind === kind)) {
      throw new Error("This Fastmail connection was asked about a resource it never reported.");
    }
    return verify(observers, subresources);
  };
}

/** The props that tell a binding minted since reads report their account from an older one. */
export type ObserverProps = {
  /**
   * Set on every binding minted since reads began reporting their account as a subresource. Absent
   * on older bindings, whose props an earlier version minted.
   */
  reportsSubresources?: true;
};

/**
 * `addObserver()` for both bindings. An older binding keeps refusing every observer with `refusal`,
 * as it always has: the Workshop requires a collaborator to pass this as well as
 * `verifyObserverAccess()`, and that refusal is all that covers what the binding read before its
 * reads reported anything. For a newer binding this is compatibility only.
 */
export function admitObserver(props: ObserverProps, refusal: string): void {
  if (props.reportsSubresources) return;
  throw new Error(refusal);
}

/**
 * `getHistoricalSubresources()` for both bindings: what reads made before they reported
 * subresources must still be held to. A newer binding has no such history and reads nothing. An
 * older one recorded nothing about what it read, so it exports the account its connection reads
 * (`account()` builds that ID), which is what refusing every observer protected. A connection that
 * can't name its account fails the export rather than answer with an empty or guessed one.
 */
export async function historicalSubresources(props: ObserverProps, account: () => Promise<string>): Promise<string[]> {
  if (props.reportsSubresources) return [];
  return [await account()];
}

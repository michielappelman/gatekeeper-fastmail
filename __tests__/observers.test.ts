import { RpcStub, RpcTarget, env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FastmailContactsSessionImpl } from "../src/contacts";
import {
  FastmailGatekeeperUserImpl,
  FastmailHookDeliveryImpl,
  FastmailSessionImpl,
  FastmailVerifier,
} from "../src/fastmail";
import { accountAccessVerifier, admitObserver, authorizeMailRead, historicalSubresources } from "../src/observers";
import {
  contactsAccountSubresource,
  mailAccountSubresource,
  parseAccountSubresource,
  type FastmailScope,
} from "../src/resource";
import { ScopeGuard } from "../src/scope";

type Handler = (args: Record<string, any>) => Record<string, any>;

/** A fake JMAP API: each method call is answered by its handler; any other request is a blob download. */
function fakeJmap(handlers: Record<string, Handler>) {
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    if (typeof init.body !== "string") return new Response(new Uint8Array([1, 2, 3]));
    const { methodCalls } = JSON.parse(init.body) as { methodCalls: [string, Record<string, any>, string][] };
    return new Response(JSON.stringify({
      methodResponses: methodCalls.map(([name, args, callId]) => {
        const handler = handlers[name];
        if (!handler) throw new Error(`Unexpected JMAP call ${name}`);
        return [name, handler(args), callId];
      }),
    }));
  }));
}

const MAIL = "u-mail";
const CONTACTS = "u-contacts";
const MAIL_ID = `mail/account/${MAIL}`;
const CONTACTS_ID = `contacts/account/${CONTACTS}`;

const GRANT = {
  apiToken: "token", apiUrl: "https://api/", downloadUrlTemplate: "https://dl/{accountId}/{blobId}",
  uploadUrlTemplate: "", accountId: MAIL, hasSubmission: true, identityEmail: "me@fastmail.com",
  username: "me@fastmail.com",
};

const EMAIL = {
  id: "e1", threadId: "t1", mailboxIds: { inbox: true }, keywords: {}, messageId: ["m1@x"],
  from: [{ email: "shop@example.com" }], to: [{ email: "me@fastmail.com" }], cc: [], subject: "Your receipt",
  receivedAt: "2026-10-01T10:00:00Z", preview: "", textBody: [], htmlBody: [], bodyValues: {},
  attachments: [{ blobId: "b1", name: "receipt.pdf", type: "application/pdf", size: 3 }],
  references: [], replyTo: null, headers: [{ name: "Subject", value: "Your receipt" }],
};
const FOLDERS = [
  { id: "inbox", name: "Inbox", parentId: null, role: "inbox", totalEmails: 1, unreadEmails: 0 },
  { id: "drafts", name: "Drafts", parentId: null, role: "drafts", totalEmails: 0, unreadEmails: 0 },
];

function mailbox(queried: string[] = ["e1"]) {
  // What the last Email/query answered, for the Email/get that refers back to it.
  let page: string[] = [];
  fakeJmap({
    "Mailbox/get": () => ({ list: FOLDERS }),
    "Email/query": args => {
      page = args.filter?.inMailbox === "drafts" || (args.position ?? 0) > 0 ? [] : queried;
      return { ids: page };
    },
    "Email/get": args => ({ list: (args.ids as string[] | undefined ?? page).flatMap(id => id === "e1" ? [EMAIL] : []) }),
    "Thread/get": args => ({ list: (args.ids as string[]).map(id => ({ id, emailIds: ["e1"] })) }),
    "MaskedEmail/get": () => ({ list: [{ id: "m1", email: "a@masked.example", state: "enabled" }] }),
    "MaskedEmail/set": () => ({ created: { m: { id: "m2", email: "b@masked.example" } } }),
  });
}

function fakeQueue() {
  const queue = {
    submitAction: vi.fn(async (_id: number, _description: Record<string, unknown>) => {}),
    authorizeObservation: vi.fn(async (_description: { title: string; subresources?: string[] }) => {}),
    dup: () => queue,
    [Symbol.dispose]: () => {},
  };
  return queue;
}

function makeKv() {
  const store = new Map<string, unknown>();
  return {
    get: (key: string) => structuredClone(store.get(key)),
    put: (key: string, value: unknown) => void store.set(key, structuredClone(value)),
    delete: (key: string) => store.delete(key),
    list: () => [...store],
  };
}

function mailSetup(scope: FastmailScope = { kind: "mailbox" }, grant: Record<string, unknown> = GRANT) {
  const queue = fakeQueue();
  const account = {
    getGrant: async () => grant,
    // A different account id than the mailbox's, to show masked email reads report the mailbox.
    getMaskedEmailGrant: async () => ({ apiUrl: GRANT.apiUrl, apiToken: GRANT.apiToken, accountId: "u-masked" }),
    noteCredentialsExpired: async () => {},
  };
  const ai = { toMarkdown: async () => ({ format: "markdown", data: "# Receipt" }) };
  const session = new FastmailSessionImpl(
    queue as any, account as any, makeKv() as any, ai as any, undefined, new ScopeGuard(scope));
  /** The subresources of every observation so far, then forgets them. */
  const reported = () => {
    const calls = queue.authorizeObservation.mock.calls.map(([description]) => description.subresources);
    queue.authorizeObservation.mockClear();
    return calls;
  };
  return { session, queue, account, reported };
}

async function drain<T>(cursor: { next(): Promise<T[] | null> }): Promise<T[]> {
  const all: T[] = [];
  for (let page = await cursor.next(); page !== null; page = await cursor.next()) all.push(...page);
  return all;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("account subresource IDs", () => {
  it("names the JMAP account per data type and parses back only its own spelling", () => {
    expect(mailAccountSubresource("u1")).toBe("mail/account/u1");
    expect(contactsAccountSubresource("u1")).toBe("contacts/account/u1");
    expect(parseAccountSubresource("mail/account/u1")).toEqual({ kind: "mail", accountId: "u1" });
    expect(parseAccountSubresource("contacts/account/u1")).toEqual({ kind: "contacts", accountId: "u1" });
    for (const id of ["global", "account/u1", "mail/account/u1/folder/x", "mail/folder/x", "drive/account/u1",
      "mail/account/", "mail/account/a%20b", ""]) {
      expect(parseAccountSubresource(id), id).toBeUndefined();
    }
  });

  it("refuses to build an ID from a missing or malformed account id", () => {
    for (const id of ["", undefined, "a b", "x/y"]) {
      expect(() => mailAccountSubresource(id as string), String(id)).toThrow(/no mail account on record/);
      expect(() => contactsAccountSubresource(id as string), String(id)).toThrow(/no contacts account on record/);
    }
  });

  it("fails a read whose grant never recorded the account, before authorizing anything", async () => {
    const queue = fakeQueue();
    await expect(authorizeMailRead(queue as any, { accountId: "" }, { title: "t", description: "d" })).rejects.toThrow();
    await expect(authorizeMailRead(queue as any, new Set<string>(), { title: "t", description: "d" })).rejects.toThrow();
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
  });
});

describe("mailbox reads report the Mail account", () => {
  it("on folders, fresh and cached", async () => {
    mailbox();
    const { session, reported } = mailSetup();
    await session.listFolders();
    await session.listFolders();
    expect(reported()).toEqual([[MAIL_ID], [MAIL_ID]]);
  });

  it("on every thread and message page, an empty one included", async () => {
    mailbox();
    const { session, reported } = mailSetup();
    await drain(await session.listThreads());
    await drain(await session.searchThreads("receipt"));
    await drain(await session.listMessages());
    await drain(await session.searchMessages({ from: "shop" }));
    const pages = reported();
    expect(pages.length).toBeGreaterThanOrEqual(4);
    expect(pages.every(ids => ids?.length === 1 && ids[0] === MAIL_ID)).toBe(true);

    mailbox([]);
    const empty = mailSetup();
    await drain(await empty.session.listThreads());
    await drain(await empty.session.listMessages());
    expect(empty.reported()).toEqual([[MAIL_ID], [MAIL_ID]]);
  });

  it("on a thread's and a message's content, headers and attachments", async () => {
    mailbox();
    const { session, reported } = mailSetup();
    const thread = await session.getThread("t1");
    await thread.messages();
    await thread.readAttachment("b1");
    await thread.readAttachmentAsMarkdown("b1");
    await thread.readAttachmentAsMarkdown("b1"); // from the cache
    const ref = await session.getMessage("e1");
    await ref.read();
    await ref.getHeaders();
    await (await ref.thread()).messages();
    expect(reported()).toEqual(Array.from({ length: 7 }, () => [MAIL_ID]));
  });

  it("on drafts, held here or in Fastmail", async () => {
    mailbox();
    const { session, reported } = mailSetup();
    const draft = await session.createDraft({ to: [{ email: "a@example.com" }], subject: "Hi", text: "Hello" });
    await session.listDrafts();
    await draft.getMetadata();
    await draft.getContent();
    expect(reported()).toEqual(Array.from({ length: 3 }, () => [MAIL_ID]));
  });

  it("on masked email addresses, as the mailbox they deliver into", async () => {
    mailbox();
    const { session, reported } = mailSetup();
    await session.listMaskedEmails();
    await session.createMaskedEmail();
    expect(reported()).toEqual([[MAIL_ID], [MAIL_ID]]);
  });

  it("the account, not the folder or search, for a narrowed binding", async () => {
    mailbox();
    for (const scope of [
      { kind: "folder", folderId: "inbox" }, { kind: "search", filter: { from: "shop" } },
    ] satisfies FastmailScope[]) {
      const { session, reported } = mailSetup(scope);
      await session.listFolders();
      await drain(await session.listThreads());
      await session.listDrafts();
      const pages = reported();
      expect(pages.length).toBeGreaterThanOrEqual(3);
      expect(pages.every(ids => ids?.length === 1 && ids[0] === MAIL_ID)).toBe(true);
    }
  });

  it("the account the connection reads now, after a reconnect to another one", async () => {
    mailbox();
    const grant = { ...GRANT };
    const { session, reported } = mailSetup({ kind: "mailbox" }, grant);
    await session.listFolders();
    grant.accountId = "u-other";
    await session.listFolders();
    expect(reported()).toEqual([[MAIL_ID], ["mail/account/u-other"]]);
  });

  it("on a hook delivery, from the grant it read with", async () => {
    mailbox();
    const queue = { authorizeObservation: vi.fn(async (_description: { subresources?: string[] }) => {}) };
    const received: unknown[] = [];
    const account = { getGrant: async () => GRANT, noteCredentialsExpired: async () => {} };
    const impl = new FastmailHookDeliveryImpl("inbox", account as any, makeKv() as any, {} as Ai);
    {
      using queueStub = new RpcStub(new ForwardingQueue(queue));
      using hookStub = new RpcStub(new RecordingHook(received));
      await impl.deliver(hookStub as any, queueStub as any, "e1");
    }
    expect(received).toHaveLength(1);
    expect(queue.authorizeObservation.mock.calls.map(([d]) => d.subresources)).toEqual([[MAIL_ID]]);
  });
});

class ForwardingQueue extends RpcTarget {
  constructor(private readonly fake: { authorizeObservation: (description: any) => Promise<void> }) {
    super();
  }
  authorizeObservation(description: unknown) {
    return this.fake.authorizeObservation(description);
  }
}

class RecordingHook extends RpcTarget {
  constructor(private readonly received: unknown[]) {
    super();
  }
  async receiveMessage(entry: { message: unknown }) {
    this.received.push(entry.message);
  }
}

describe("contacts reads report the Contacts account", () => {
  const CARDS = [
    { id: "c1", uid: "uc1", kind: "individual", name: { full: "Ada Lovelace" } },
    { id: "g1", uid: "ug1", kind: "group", name: { full: "Friends" }, members: { uc1: true } },
  ];

  function contactsSetup(scope: { kind: "all" } | { kind: "group"; groupId: string }) {
    fakeJmap({
      "ContactCard/query": args => ({
        ids: (args.position ?? 0) > 0 ? [] : CARDS.filter(card => !args.filter?.kind || card.kind === args.filter.kind).map(card => card.id),
      }),
      "ContactCard/get": args => ({
        list: args.ids ? CARDS.filter(card => (args.ids as string[]).includes(card.id)) : CARDS,
      }),
    });
    const queue = fakeQueue();
    const account = {
      getContactsGrant: async () => ({ apiUrl: "https://api/", apiToken: "token", accountId: CONTACTS }),
      noteCredentialsExpired: async () => {},
    };
    const session = new FastmailContactsSessionImpl(queue as any, account as any, makeKv() as any, scope);
    const reported = () => queue.authorizeObservation.mock.calls.map(([description]) => description.subresources);
    return { session, reported };
  }

  it("on groups, listings and single contacts", async () => {
    const { session, reported } = contactsSetup({ kind: "all" });
    await session.listGroups();
    await drain(await session.listContacts());
    await drain(await session.searchContacts("ada"));
    await session.getContact("c1");
    const pages = reported();
    expect(pages.length).toBeGreaterThanOrEqual(4);
    expect(pages.every(ids => ids?.length === 1 && ids[0] === CONTACTS_ID)).toBe(true);
  });

  it("the account, not the group, for a group binding", async () => {
    const { session, reported } = contactsSetup({ kind: "group", groupId: "g1" });
    await session.getGroup();
    await session.listGroups();
    await drain(await session.listContacts());
    await session.getContact("c1");
    const pages = reported();
    expect(pages.length).toBeGreaterThanOrEqual(4);
    expect(pages.every(ids => ids?.length === 1 && ids[0] === CONTACTS_ID)).toBe(true);
  });
});

/** An observer's verifier, as `verifyObserverAccess()` receives it. */
function observer(id: string, accounts: { mail?: string; contacts?: string }) {
  return {
    id,
    verifier: {
      accountId: vi.fn(async (kind: "mail" | "contacts") => {
        const accountId = accounts[kind];
        // As the real verifier: a connection that can't say throws, it does not deny.
        if (!accountId) throw new Error("This Fastmail connection cannot answer.");
        return accountId;
      }),
    } as any,
  };
}

describe("verifyObserverAccess", () => {
  it("allows the same account and denies a different one", async () => {
    const verify = accountAccessVerifier("mail");
    const same = observer("same", { mail: MAIL });
    const other = observer("other", { mail: "u-other" });
    await expect(verify([same, other], [MAIL_ID])).resolves.toEqual({ allowedObserverIds: ["same"] });
    expect(same.verifier.accountId).toHaveBeenCalledWith("mail");
  });

  it("compares the observer's account of the same kind", async () => {
    // Their Mail account is the reported one, but their Contacts account is another.
    const mixed = observer("mixed", { mail: MAIL, contacts: "u-elsewhere" });
    await expect(accountAccessVerifier("mail")([mixed], [MAIL_ID])).resolves.toEqual({ allowedObserverIds: ["mixed"] });
    await expect(accountAccessVerifier("contacts")([mixed], [`contacts/account/${MAIL}`]))
      .resolves.toEqual({ allowedObserverIds: [] });
    await expect(accountAccessVerifier("contacts")([mixed], ["contacts/account/u-elsewhere"]))
      .resolves.toEqual({ allowedObserverIds: ["mixed"] });
  });

  it("denies an observer who is not every account asked about", async () => {
    const same = observer("same", { mail: MAIL });
    await expect(accountAccessVerifier("mail")([same], [MAIL_ID, "mail/account/u-other"]))
      .resolves.toEqual({ allowedObserverIds: [] });
  });

  it("refuses IDs the binding never reports, without consulting anyone", async () => {
    const same = observer("same", { mail: MAIL, contacts: CONTACTS });
    for (const ids of [["global"], ["account/u1"], [MAIL_ID, "mail/folder/x"], [CONTACTS_ID], ["private"]]) {
      await expect(accountAccessVerifier("mail")([same], ids), ids.join()).rejects.toThrow(/never reported/);
    }
    await expect(accountAccessVerifier("contacts")([same], [MAIL_ID])).rejects.toThrow(/never reported/);
    expect(same.verifier.accountId).not.toHaveBeenCalled();
  });

  it("throws, rather than deny, when an observer's connection cannot answer", async () => {
    const same = observer("same", { mail: MAIL });
    const unknown = observer("unknown", {});
    await expect(accountAccessVerifier("mail")([same, unknown], [MAIL_ID])).rejects.toThrow(/cannot answer/);
  });
});

const USER = "a".repeat(64);
const MAIL_REFUSAL = "This Fastmail mailbox cannot be shared with other users: it may only be observed by the " +
  "person who connected it.";

describe("bindings minted since reads report their account", () => {
  it("are minted with reportsSubresources", async () => {
    const minted: Record<string, unknown>[] = [];
    const user = new (FastmailGatekeeperUserImpl as any)({
      props: { userObjectId: USER },
      exports: {
        FastmailGatekeeperImpl: (options: { props: Record<string, unknown> }) => void minted.push(options.props),
        FastmailContactsGatekeeperImpl: (options: { props: Record<string, unknown> }) => void minted.push(options.props),
      },
    }, {});
    for (const url of [
      "https://api.fastmail.com/jmap/mail/account",
      "https://api.fastmail.com/jmap/mail/account#mailbox/inbox",
      "https://api.fastmail.com/jmap/contacts/account",
      "https://api.fastmail.com/jmap/contacts/account#group/g1",
    ]) await user.getGatekeeperClassFor(url);
    expect(minted).toHaveLength(4);
    expect(minted.every(props => props.reportsSubresources === true && props.userObjectId === USER)).toBe(true);
  });

  it("admit observers as a no-op and have no history", async () => {
    expect(() => admitObserver({ reportsSubresources: true }, MAIL_REFUSAL)).not.toThrow();
    // Reads no account: the export is empty even while disconnected.
    const account = vi.fn(async () => { throw new Error("Fastmail is not connected."); });
    await expect(historicalSubresources({ reportsSubresources: true }, account)).resolves.toEqual([]);
    expect(account).not.toHaveBeenCalled();
  });
});

describe("bindings minted before reads reported their account", () => {
  it("keep refusing every observer and export the account as history", async () => {
    // Whatever else the props hold: the oldest mailbox bindings carry no scope either.
    expect(() => admitObserver({}, MAIL_REFUSAL)).toThrow(MAIL_REFUSAL);
    const history = await historicalSubresources({}, async () => mailAccountSubresource(GRANT.accountId));
    expect(history).toEqual([MAIL_ID]);
    // The export is what verifyObserverAccess() enforces.
    await expect(accountAccessVerifier("mail")(
      [observer("same", { mail: MAIL }), observer("other", { mail: "u-other" })], history,
    )).resolves.toEqual({ allowedObserverIds: ["same"] });
    await expect(historicalSubresources({}, async () => contactsAccountSubresource(CONTACTS)))
      .resolves.toEqual([CONTACTS_ID]);
  });

  it("fail the history export rather than guess when the account cannot be named", async () => {
    await expect(historicalSubresources({}, async () => { throw new Error("Fastmail is not connected."); }))
      .rejects.toThrow(/not connected/);
    await expect(historicalSubresources({}, async () => mailAccountSubresource("")))
      .rejects.toThrow(/no mail account on record/);
  });
});

describe("the verifier entrypoint", () => {
  function verifier(props: Record<string, unknown> | undefined, account: Record<string, unknown>) {
    return new (FastmailVerifier as any)({
      props, exports: { UserAccount: { idFromString: (id: string) => id, get: () => account } },
    }, {}) as FastmailVerifier;
  }

  it("names the observer's own account for the kind asked", async () => {
    const getAccountId = vi.fn(async (kind: string) => kind === "mail" ? MAIL : CONTACTS);
    const entry = verifier({ userObjectId: USER }, { getAccountId });
    await expect(entry.accountId("mail")).resolves.toBe(MAIL);
    await expect(entry.accountId("contacts")).resolves.toBe(CONTACTS);
  });

  it("throws when it names no connection, or the connection cannot answer", async () => {
    await expect(verifier({}, {}).accountId("mail")).rejects.toThrow(/names no connection/);
    await expect(verifier(undefined, {}).accountId("mail")).rejects.toThrow(/names no connection/);
    const failing = verifier({ userObjectId: USER }, { getAccountId: async () => { throw new Error("Fastmail is not connected."); } });
    await expect(failing.accountId("contacts")).rejects.toThrow(/not connected/);
  });
});

describe("UserAccount.getAccountId", () => {
  const stub = (name: string) => (env as any).UserAccount.get((env as any).UserAccount.idFromName(name));

  it("returns the stored Mail and Contacts accounts", async () => {
    const account = stub("stored");
    await runInDurableObject(account, async (instance: any, state: DurableObjectState) => {
      state.storage.kv.put("grant", { ...GRANT, contactsAccountId: CONTACTS });
      await expect(instance.getAccountId("mail")).resolves.toBe(MAIL);
      await expect(instance.getAccountId("contacts")).resolves.toBe(CONTACTS);
    });
  });

  it("looks up a Contacts account an older grant never recorded, and keeps it", async () => {
    const account = stub("lazy");
    await runInDurableObject(account, async (instance: any, state: DurableObjectState) => {
      state.storage.kv.put("grant", GRANT);
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
        apiUrl: "https://api/", downloadUrl: "", uploadUrl: "",
        accounts: { [MAIL]: { accountCapabilities: {} } },
        primaryAccounts: { "urn:ietf:params:jmap:mail": MAIL, "urn:ietf:params:jmap:contacts": CONTACTS },
      }))));
      await expect(instance.getAccountId("contacts")).resolves.toBe(CONTACTS);
      expect(state.storage.kv.get<{ contactsAccountId?: string }>("grant")?.contactsAccountId).toBe(CONTACTS);
    });
  });

  it("throws, never guessing, when the connection has no such account", async () => {
    const account = stub("none");
    await runInDurableObject(account, async (instance: any, state: DurableObjectState) => {
      await expect(instance.getAccountId("mail")).rejects.toThrow(/not connected/);
      state.storage.kv.put("grant", GRANT);
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
        apiUrl: "https://api/", downloadUrl: "", uploadUrl: "",
        accounts: { [MAIL]: { accountCapabilities: {} } },
        primaryAccounts: { "urn:ietf:params:jmap:mail": MAIL },
      }))));
      await expect(instance.getAccountId("contacts")).rejects.toThrow(/Contacts access/);
    });
  });
});

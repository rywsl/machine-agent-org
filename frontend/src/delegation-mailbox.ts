import { api } from "./api";

export type MailboxFolder = "search" | "inbox" | "outbox";
export type MailboxView = "get" | "reply" | "lineage" | "history" | "context" | "evidence" | "receipt";
export type MailboxQuery = {
  projectId: string;
  operation: MailboxFolder | MailboxView;
  professorId?: string;
  q?: string;
  taskId?: string;
  status?: string;
  delegationId?: string;
  replyId?: string;
  format?: "structured";
  direction?: "upstream" | "downstream";
  depth?: number;
  receiptId?: string;
};

export type MailboxItem = {
  delegationId?: string;
  senderPrincipalId?: string;
  recipientPrincipalId?: string;
  rootTaskId?: string;
  workItemId?: string;
  receiptId?: string;
  latestReplyId?: string;
  dependencyStale?: boolean;
  relationId?: string;
  relation?: string;
  upstreamDelegationId?: string;
  replyId?: string;
  originalBodyDigest?: string;
  status?: string;
  kind?: string;
  revision?: number;
  createdAt?: string;
};

export type MailboxPage = {
  items?: MailboxItem[];
  nodes?: MailboxItem[];
  delegation?: MailboxItem;
  reply?: MailboxItem;
  body?: string;
  bodyDigest?: string;
  structuredResult?: unknown;
  structuredResultPaged?: boolean;
  nextCursor?: string;
};

export async function readMailbox(query: MailboxQuery, signal: AbortSignal, previous?: MailboxPage): Promise<MailboxPage> {
  const { operation, ...params } = query;
  const body = operation === "get" || operation === "reply";
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") search.set(key, String(value));
  }
  if (!body) search.set("limit", "25");
  if (previous?.nextCursor) {
    search.set("cursor", previous.nextCursor);
    // Reading "latest" must never splice a later revision into a partially read reply.
    if (operation === "reply" && previous.reply?.replyId) search.set("replyId", previous.reply.replyId);
  }
  const page = await api<MailboxPage>("/api/v1/delegations/" + operation + "?" + search, { signal, cache: "no-store" });
  if (body) {
    const pinnedReply = previous?.reply?.replyId ?? query.replyId;
    if (typeof page?.body !== "string" || page.delegation?.delegationId !== query.delegationId ||
        (previous?.bodyDigest && previous.bodyDigest !== page.bodyDigest) ||
        (operation === "reply" && (!page.reply?.replyId || (pinnedReply && pinnedReply !== page.reply.replyId) ||
          (previous?.reply?.originalBodyDigest && page.reply.originalBodyDigest !== previous.reply.originalBodyDigest)))) {
      throw new Error("Mailbox revision mismatch");
    }
    return { ...page, body: (previous?.body ?? "") + page.body,
      structuredResult: page.structuredResult ?? previous?.structuredResult,
      structuredResultPaged: page.structuredResultPaged ?? previous?.structuredResultPaged };
  }
  if (!Array.isArray(page?.items)) throw new Error("Invalid mailbox page");
  return {
    items: [...(previous?.items ?? []), ...page.items],
    nodes: [...(previous?.nodes ?? []), ...(page.nodes ?? [])],
    nextCursor: page.nextCursor,
  };
}

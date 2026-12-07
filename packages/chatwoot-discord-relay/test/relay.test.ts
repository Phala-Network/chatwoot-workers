import { ComponentType, MessageFlags } from "discord-api-types/v10";
import { beforeEach, describe, expect, it } from "vitest";
import type { LinkedAgent, RelayAssignee, RelayConversation, RelayMessage } from "../../../shared/types.ts";
import { ticketCard } from "../src/commands/components.ts";
import { CONTENT_LIMIT } from "../src/relay/format.ts";
import { Relay, type RelayOptions, type WebhookMessage } from "../src/relay/relay.ts";
import { FakeForum, FORUM, MemoryStore, message, snowflake, TAGS, TRIAGE } from "./helpers.ts";

function relayWith(options: Partial<RelayOptions> = {}, tags: Record<string, string> = TAGS) {
  const forum = options.forum instanceof FakeForum ? options.forum : new FakeForum();
  const store = new MemoryStore();
  let at = NOW.getTime();
  /** Moves the default clock on. */
  const tick = (ms: number) => {
    at += ms;
  };
  const relay = new Relay({
    forum,
    store,
    frontendUrl: "https://chatwoot.example.com/",
    avatars: AVATARS,
    target: (accountId) => ({ forumChannelId: FORUM, name: accountId === 3 ? "Acme" : "Globex", tags }),
    topicAttribute: "topic",
    maxChunks: 4,
    liveSeconds: 3600,
    now: () => new Date(at),
    ...options,
  });
  return { relay, forum, store, tick };
}

const NOW = new Date("2026-09-27T20:00:00Z");
const NOW_SECONDS = NOW.getTime() / 1000;

const AVATARS = {
  chatwoot: "https://chatwoot.example.com/favicon-512x512.png",
  contact: "https://avatars.example.com/person.png",
};

const triage = { userId: TRIAGE, name: "Triage bot", perConversationPerHour: 5, perHour: 30 };
const CALL = `-# <@${TRIAGE}> Triage the customer's latest message.`;

const HANDLED =
  "-# Triage bot not called: the customer was answered, or the ticket is not open. Ask it here if needed.";

/** What the processor does in a run: relay its messages, then decide the triage bot's call and make it last. */
async function inRun(relay: Relay, ...messages: RelayMessage[]): Promise<void> {
  for (const relayed of messages) await relay.relay(relayed);
  const last = messages.at(-1);
  if (last && (await relay.triage(last.account.id, last.conversation))) {
    await relay.callTriage(last.account.id, last.conversation);
  }
}
/**
 * What the processor's runs do for a pending announcement without Chatwoot's assignment line: the first run waits for
 * the line, the one due after the wait pings the assignee in a notice.
 */
async function announceWithoutLine(relay: Relay, tick: (ms: number) => void, conversation: RelayConversation) {
  await relay.announceAssignee(3, conversation);
  tick(ASSIGNMENT_WAIT);
  await relay.announceAssignee(3, conversation);
}
const ASSIGNMENT_WAIT = 2 * 60 * 1000;
const resolved = { status: "resolved" };
const tagsFor = (status: string) => ({ archived: false, applied_tags: ["t-acme", `t-${status}`] });

describe("Relay", () => {
  let forum: FakeForum;
  let relay: Relay;
  let tick: (ms: number) => void;

  beforeEach(() => {
    ({ relay, forum, tick } = relayWith());
  });

  it("opens a tagged post with a ticket card, then posts the message as a reply", async () => {
    await relay.relay(message());
    const [[cardThread, card], [messageThread, first]] = forum.calls as [
      [string | undefined, Record<string, unknown>],
      [string | undefined, Record<string, unknown>],
    ];
    expect(cardThread).toBeUndefined();
    expect(card).toMatchObject({
      thread_name: "[Acme #12] Jane Doe — My agent will not connect",
      applied_tags: ["t-acme", "t-open"],
      username: "Chatwoot",
      content:
        "-# via Live chat · Acme — Product App\n-# jane@example.com\n[Open in Chatwoot](<https://chatwoot.example.com/app/accounts/3/conversations/12>)",
      allowed_mentions: { parse: [] },
      flags: MessageFlags.SuppressEmbeds,
    });
    expect(messageThread).toBe("thread-1");
    expect(first).toEqual({
      content: "My agent will not connect",
      username: "Jane Doe",
      avatar_url: AVATARS.contact,
      allowed_mentions: { parse: [] },
      flags: MessageFlags.SuppressEmbeds,
    });
    expect(forum.patches).toEqual([]);
  });

  it("gives customers their own avatar or the contact default, and Chatwoot's messages the Chatwoot avatar", async () => {
    await relay.relay(message());
    await relay.relay(
      message({
        id: 102,
        sender: { name: "Jane Doe", type: "contact", avatarUrl: "https://files.example.com/jane.png" },
      }),
    );
    await relay.relay(message({ id: 103, messageType: "activity", content: "Assigned to Sam" }));
    expect(forum.calls.map(([, payload]) => payload.avatar_url)).toEqual([
      AVATARS.chatwoot,
      AVATARS.contact,
      "https://files.example.com/jane.png",
      AVATARS.chatwoot,
    ]);
  });

  it("posts follow-ups into the same post under the sender's name and avatar", async () => {
    await relay.relay(message());
    await relay.relay(
      message({
        id: 102,
        messageType: "outgoing",
        content: "Run the login command",
        sender: { name: "Sam", type: "user", avatarUrl: "https://files.example.com/sam.png" },
      }),
    );
    const [thread, payload] = forum.calls.at(-1) ?? [];
    expect(thread).toBe("thread-1");
    expect(payload).toMatchObject({ username: "Sam · Acme", avatar_url: "https://files.example.com/sam.png" });
    expect(forum.patches).toEqual([]);
  });

  it("gives agents their linked Discord avatar, else their https Chatwoot avatar, else the Chatwoot avatar; agent bots theirs", async () => {
    const discord = "https://cdn.discordapp.com/avatars/100000000000000012/abc.png";
    const agent = (id: number, avatarUrl: string, extra: { discordAvatarUrl?: string; private?: boolean } = {}) =>
      message({ id, messageType: "outgoing", sender: { name: "Sam", type: "user", avatarUrl }, ...extra });
    await relay.relay(agent(101, "https://files.example.com/sam.png", { discordAvatarUrl: discord }));
    await relay.relay(agent(102, "https://files.example.com/sam.png", { private: true }));
    await relay.relay(agent(103, ""));
    await relay.relay(agent(104, "http://files.example.com/sam.png"));
    await relay.relay(
      message({
        id: 105,
        messageType: "outgoing",
        sender: { name: "Helper", type: "agent_bot", avatarUrl: "https://files.example.com/bot.png" },
      }),
    );
    expect(forum.calls.slice(1).map(([, payload]) => payload.avatar_url)).toEqual([
      discord,
      "https://files.example.com/sam.png",
      AVATARS.chatwoot,
      AVATARS.chatwoot,
      "https://files.example.com/bot.png",
    ]);
  });

  it("resolving posts the activity, then retags and archives; a new message reopens", async () => {
    await relay.relay(message());
    await relay.sync(3, message().conversation, "thread-1");
    expect(forum.patches).toEqual([]);

    const resolving = message({ id: 103, messageType: "activity", content: "Resolved by Sam", conversation: resolved });
    await relay.relay(resolving);
    await relay.sync(3, resolving.conversation, "thread-1");
    expect(forum.calls.at(-1)?.[1].content).toBe("-# _Resolved by Sam_");
    // Tags change while unarchiving; archiving is a separate update.
    expect(forum.patches).toEqual([
      ["thread-1", tagsFor("resolved")],
      ["thread-1", { archived: true }],
    ]);

    const reopened = message({ id: 104, content: "Still broken" });
    await relay.relay(reopened);
    await relay.sync(3, reopened.conversation, "thread-1");
    expect(forum.patches.at(-1)).toEqual(["thread-1", tagsFor("open")]);
    expect(forum.archived.has("thread-1")).toBe(false);
  });

  it("archives a resolved post again after any message", async () => {
    const note = message({ id: 105, messageType: "outgoing", private: true, content: "note", conversation: resolved });
    await relay.relay(message({ conversation: resolved }));
    await relay.sync(3, note.conversation, "thread-1");
    expect(forum.archived.has("thread-1")).toBe(true);

    await relay.relay(note); // Posting unarchives the post.
    await relay.sync(3, note.conversation, "thread-1");
    expect(forum.archived.has("thread-1")).toBe(true);
    expect(forum.patches.map(([, patch]) => patch)).toEqual([
      tagsFor("resolved"),
      { archived: true },
      tagsFor("resolved"),
      { archived: true },
    ]);
  });

  it("sync without a new message only updates the post when the state changed", async () => {
    await relay.relay(message());
    const conversation = message().conversation;
    await relay.sync(3, conversation, "thread-1");
    expect(forum.patches).toEqual([]);
    await relay.sync(3, { ...conversation, status: "resolved" }, "thread-1");
    await relay.sync(3, { ...conversation, status: "resolved" }, "thread-1");
    expect(forum.patches).toEqual([
      ["thread-1", tagsFor("resolved")],
      ["thread-1", { archived: true }],
    ]);
  });

  it("changes the tags of an archived post by unarchiving it in the same update", async () => {
    ({ relay, forum, tick } = relayWith({}, { ...TAGS, "topic:Billing": "t-billing" }));
    await relay.relay(message({ conversation: resolved }));
    await relay.sync(3, message({ conversation: resolved }).conversation, "thread-1");
    // The topic changes after the post was archived, without a new message.
    const retopic = message({ conversation: { ...resolved, customAttributes: { topic: "Billing" } } }).conversation;
    await relay.sync(3, retopic, "thread-1");
    expect(forum.patches.slice(2)).toEqual([
      ["thread-1", { archived: false, applied_tags: ["t-acme", "t-resolved", "t-billing"] }],
      ["thread-1", { archived: true }],
    ]);
    expect(forum.archived.has("thread-1")).toBe(true);

    // An open post that Discord archived for inactivity gets its new tags too.
    await relay.relay(message({ id: 102, conversation: { id: 13 } }));
    forum.archived.add("thread-4");
    await relay.sync(3, message({ conversation: { id: 13, status: "pending" } }).conversation, "thread-4");
    expect(forum.patches.at(-1)).toEqual(["thread-4", { archived: false, applied_tags: ["t-acme", "t-pending"] }]);
  });

  it("tags the conversation's status as it is in Chatwoot and archives only resolved posts", async () => {
    await relay.relay(message({ conversation: { status: "pending" } }));
    expect(forum.calls[0]?.[1].applied_tags).toEqual(["t-acme", "t-pending"]);
    await relay.sync(3, message({ conversation: { status: "snoozed" } }).conversation, "thread-1");
    expect(forum.patches).toEqual([["thread-1", { archived: false, applied_tags: ["t-acme"] }]]);
  });

  it("orders account, status, assignee, topic, priority and labels within Discord's five tag slots", async () => {
    const tags = {
      "label:vip": "t-vip",
      "priority:urgent": "t-urgent",
      "label:refund": "t-refund",
      "topic:Billing": "t-billing",
      "assignee:8": "t-sam",
      "assignee:none": "t-none",
      ...TAGS,
    };
    ({ relay, forum, tick } = relayWith({}, tags));
    const attributes = { customAttributes: { topic: "Billing" }, priority: "urgent", labels: ["refund", "vip"] };
    await relay.relay(message({ conversation: attributes }));
    expect(forum.calls[0]?.[1].applied_tags).toEqual(["t-acme", "t-open", "t-none", "t-billing", "t-urgent"]);
    const assigned = { ...attributes, assignee: { id: 8, name: "Sam" } };
    await relay.sync(3, message({ conversation: assigned }).conversation, "thread-1");
    const withoutPriority = { ...assigned, priority: null };
    await relay.sync(3, message({ conversation: withoutPriority }).conversation, "thread-1");
    const withoutTopic = { ...withoutPriority, customAttributes: {} };
    await relay.sync(3, message({ conversation: withoutTopic }).conversation, "thread-1");
    await relay.sync(3, message({ conversation: withoutTopic }).conversation, "thread-1");
    expect(forum.patches.map(([, patch]) => patch)).toEqual([
      { archived: false, applied_tags: ["t-acme", "t-open", "t-sam", "t-billing", "t-urgent"] },
      { archived: false, applied_tags: ["t-acme", "t-open", "t-sam", "t-billing", "t-refund"] },
      { archived: false, applied_tags: ["t-acme", "t-open", "t-sam", "t-refund", "t-vip"] },
    ]);
  });

  it("tags the assignee by Chatwoot user id, linked or not, whatever their name", async () => {
    const agents: Record<number, LinkedAgent> = { 7: { discordUserId: "592" } };
    const tagged = { ...TAGS, "assignee:7": "t-kingsley", "assignee:8": "t-sam", "assignee:9": "t-dana" };
    ({ relay, forum, tick } = relayWith({ linkedAgent: (id) => agents[id] }, tagged));
    const assignedTo = (assignee: RelayAssignee) => message({ conversation: { assignee } }).conversation;
    const tags = async (assignee: RelayAssignee) => {
      await relay.sync(3, assignedTo(assignee), "thread-1");
      return forum.patches.at(-1)?.[1].applied_tags;
    };
    await relay.relay(message());
    expect(await tags({ id: 7, name: "Kingsley" })).toEqual(["t-acme", "t-open", "t-kingsley"]);
    // Renamed in Chatwoot: the tag stays (the post is synced again for its card, which names them).
    expect(await tags({ id: 7, name: "Kingsley Don" })).toEqual(["t-acme", "t-open", "t-kingsley"]);
    // An agent who is not linked is tagged by id too; one without a tag in the forum gets none.
    expect(await tags({ id: 8, name: "Sam Lee" })).toEqual(["t-acme", "t-open", "t-sam"]);
    expect(await tags({ id: 10, name: "Lee" })).toEqual(["t-acme", "t-open"]);
  });

  it("skips templates, empty messages, and deleted messages", async () => {
    await relay.relay(message({ messageType: "template" }));
    await relay.relay(message({ content: "  " }));
    await relay.relay(message({ deleted: true, content: "This message was deleted" }));
    expect(forum.calls).toEqual([]);
  });

  it("recreates the post when the Discord thread was deleted", async () => {
    await relay.relay(message());
    forum.failThreadWith = "gone";
    await relay.relay(message({ id: 102, content: "still broken" }));
    expect(forum.calls.map(([thread]) => thread)).toEqual([undefined, "thread-1", undefined, "thread-3"]);
    expect(forum.calls.at(-1)?.[1].content).toBe("still broken");
  });

  it("forgets a post deleted in Discord when only its tags change", async () => {
    await relay.relay(message());
    forum.failThreadWith = "gone";
    await relay.sync(3, message({ conversation: { status: "resolved" } }).conversation, "thread-1");
    await relay.relay(message({ id: 102, content: "New request" }));
    expect(forum.calls.map(([thread]) => thread)).toEqual([undefined, "thread-1", undefined, "thread-3"]);
    expect(forum.contents().at(-1)).toBe("New request");
  });

  it("lets other Discord errors propagate for a retry", async () => {
    await relay.relay(message());
    forum.failThreadWith = "error";
    await expect(relay.relay(message({ id: 102 }))).rejects.toThrow("Discord HTTP 500");
  });

  it("gives separate accounts separate posts and tags", async () => {
    await relay.relay(message());
    await relay.relay(message({ id: 300, account: { id: 1, name: "Globex" } }));
    expect(forum.calls.map(([thread]) => thread)).toEqual([undefined, "thread-1", undefined, "thread-3"]);
    expect(forum.calls[2]?.[1].thread_name).toMatch(/^\[Globex #12\]/);
    expect(forum.calls[2]?.[1].applied_tags).toEqual(["t-globex", "t-open"]);
  });

  it("calls the triage bot after customer messages only, in a notice of its own after the run", async () => {
    ({ relay, forum, tick } = relayWith({ triage }));
    await inRun(relay, message());
    await inRun(relay, message({ id: 102, content: "x ".repeat(1500) }));
    await inRun(
      relay,
      message({ id: 103, messageType: "outgoing", content: "Try again", sender: { name: "Sam", type: "user" } }),
    );
    await inRun(relay, message({ id: 104, messageType: "outgoing", private: true, content: "Known issue" }));
    await inRun(relay, message({ id: 105, messageType: "activity", content: "Assigned to Sam" }));
    const contents = forum.contents();
    expect(contents.slice(1, 3)).toEqual(["My agent will not connect", CALL]);
    // The call follows all of a split message.
    expect(contents.slice(3, 5).every((content) => !content.includes(`<@${TRIAGE}>`))).toBe(true);
    expect(contents[5]).toBe(CALL);
    expect(contents.slice(3, 5).every((content) => content.length <= CONTENT_LIMIT)).toBe(true);
    expect(contents.filter((content) => content.includes(`<@${TRIAGE}>`))).toEqual([CALL, CALL]);
    expect(forum.calls.at(-1)?.[1]).toMatchObject({ username: "Chatwoot", avatar_url: AVATARS.chatwoot });
    // Mentions never ping: the webhook message allows none.
    expect(forum.calls.every(([, payload]) => payload.allowed_mentions?.parse?.length === 0)).toBe(true);
  });

  it("calls the triage bot once per run, for the customer's latest message", async () => {
    ({ relay, forum, tick } = relayWith({ triage }));
    await inRun(relay, message({ content: "Hello" }), message({ id: 102, content: "My agent will not connect" }));
    expect(forum.contents().slice(1)).toEqual(["Hello", "My agent will not connect", CALL]);
  });

  it("notes instead of calling the triage bot when a public reply answered the customer's latest message", async () => {
    ({ relay, forum, tick } = relayWith({ triage }));
    const reply = { messageType: "outgoing", content: "Done", sender: { name: "Support", type: "agent_bot" } } as const;
    await inRun(relay, message(), message({ id: 102, ...reply, answers: true }));
    // A note or a failed reply answers nothing.
    await inRun(relay, message({ id: 103, content: "Thanks, one more thing" }));
    await inRun(relay, message({ id: 104, messageType: "outgoing", private: true, content: "Note", answers: false }));
    expect(forum.contents().slice(1)).toEqual([
      "My agent will not connect",
      "Done",
      HANDLED,
      "Thanks, one more thing",
      CALL,
      "🔒 **Internal note**\nNote",
    ]);
  });

  it("notes instead of calling the triage bot when the ticket is no longer open at the end of the run", async () => {
    ({ relay, forum, tick } = relayWith({ triage }));
    await relay.relay(message());
    expect(await relay.triage(3, message({ conversation: resolved }).conversation)).toBe(false);
    await relay.callTriage(3, message().conversation);
    expect(forum.contents().slice(1)).toEqual(["My agent will not connect", HANDLED]);
  });

  it("calls the triage bot within its hourly budgets, counting calls", async () => {
    ({ relay, forum, tick } = relayWith({ triage }));
    for (let i = 0; i < 7; i += 1) await inRun(relay, message({ id: 200 + i, content: `msg ${i}` }));
    expect(forum.contents().filter((content) => content === CALL)).toHaveLength(5);
    expect(forum.contents().at(-1)).toBe(
      "-# Triage bot not called: called 5 times in this conversation this hour. Ask it here if needed.",
    );

    for (let i = 0; i < 30; i += 1) {
      await inRun(relay, message({ id: 300 + i, conversation: { id: 1000 + i } }));
    }
    expect(forum.contents().at(-1)).toBe("-# Triage bot not called: called 30 times this hour. Ask it here if needed.");
  });

  it("decides once per message: a retried call counts once and is made once", async () => {
    ({ relay, forum, tick } = relayWith({ triage: { ...triage, perConversationPerHour: 2 } }));
    const first = message({ id: 101, content: "first" });
    await relay.relay(first);
    for (let i = 0; i < 3; i += 1) {
      expect(await relay.triage(3, first.conversation)).toBe(true);
      forum.failThreadWith = "error";
      await expect(relay.callTriage(3, first.conversation)).rejects.toThrow();
    }
    expect(await relay.triage(3, first.conversation)).toBe(true);
    await relay.callTriage(3, first.conversation);
    await relay.callTriage(3, first.conversation);
    await inRun(relay, message({ id: 102, content: "second" }));
    await inRun(relay, message({ id: 103, content: "third" }));
    expect(forum.contents().slice(1)).toEqual([
      "first",
      CALL,
      "second",
      CALL,
      "third",
      "-# Triage bot not called: called 2 times in this conversation this hour. Ask it here if needed.",
    ]);
  });

  it.each(["pending", "resolved", "snoozed"])(
    "preserves both triage allowances after %s messages, for later open requests",
    async (status) => {
      ({ relay, forum, tick } = relayWith({ triage: { ...triage, perConversationPerHour: 2, perHour: 3 } }));
      for (const id of [101, 102]) {
        await inRun(relay, message({ id, createdAt: NOW_SECONDS, content: `closed ${id}`, conversation: { status } }));
      }
      expect(forum.contents()).not.toContain(CALL);
      for (const id of [103, 104]) await inRun(relay, message({ id, createdAt: NOW_SECONDS, content: `open ${id}` }));
      await inRun(
        relay,
        message({ id: 201, createdAt: NOW_SECONDS, content: "open elsewhere", conversation: { id: 13 } }),
      );
      await inRun(
        relay,
        message({ id: 202, createdAt: NOW_SECONDS, content: "over global budget", conversation: { id: 14 } }),
      );
      expect(forum.contents().filter((content) => content === CALL)).toHaveLength(3);
      expect(forum.contents().at(-1)).toContain("called 3 times this hour");
    },
  );

  it("calls the triage bot last, below the card, which stays put", async () => {
    const { relay, forum } = relayWith({ triage, card: ticketCard });
    const conversation = message().conversation;
    await relay.relay(message());
    expect(await relay.triage(3, conversation)).toBe(true);
    await relay.sync(3, conversation, "thread-1");
    await relay.callTriage(3, conversation);
    const [card, call] = forum.calls.slice(-2).map(([, payload]) => payload);
    expect(card).toMatchObject({ flags: 1 << 15 });
    expect(call).toMatchObject({ content: CALL, allowed_mentions: { parse: [] } });
    // Nothing follows the call: the card is not posted again below it.
    const posted = forum.calls.length;
    await relay.sync(3, conversation, "thread-1");
    expect(forum.calls).toHaveLength(posted);
  });

  it("attaches the full text of a very long customer message", async () => {
    const text = `${"x".repeat(1900)}\n`.repeat(10);
    await relay.relay(message({ content: text }));
    const replies = forum.contents().slice(1);
    expect(replies).toHaveLength(5);
    expect(replies.every((content) => content.length <= CONTENT_LIMIT)).toBe(true);
    expect(replies.at(-1)).toBe(`-# Message truncated (${text.trim().length} characters). Full text attached.`);
    const upload = forum.calls.at(-1)?.[1].files?.[0];
    expect(upload?.filename).toBe("message.txt");
    expect(await upload?.blob.text()).toBe(text.trim());
  });

  it("attaches the complete 38,000-character customer body as UTF-8 message.txt", async () => {
    const text = "客户".repeat(19_000);
    await relay.relay(message({ content: text }));
    const note = forum.calls.at(-1)?.[1];
    expect(note?.content).toBe("-# Message truncated (38000 characters). Full text attached.");
    const file = note?.files?.[0];
    expect(file?.filename).toBe("message.txt");
    expect(file?.blob.type).toBe("text/plain;charset=utf-8");
    expect(await file?.blob.text()).toBe(text);
  });

  it("falls back to the Chatwoot link when the full-text upload is refused", async () => {
    forum.failFiles = true;
    const text = "x".repeat(20_000);
    await relay.relay(message({ content: text }));
    expect(forum.contents().at(-1)).toBe(
      `-# Message truncated (${text.length} characters). Full text: <https://chatwoot.example.com/app/accounts/3/conversations/12>`,
    );
    expect(forum.calls.at(-1)?.[1].files).toBeUndefined();
  });

  it("mutes blocked contacts but still posts activity", async () => {
    const blocked = { status: "resolved", contact: { name: "Spammer", blocked: true } };
    await relay.relay(message({ conversation: blocked }));
    expect(forum.calls).toEqual([]);
    await relay.relay(
      message({ messageType: "activity", content: "Sam muted the conversation", conversation: blocked }),
    );
    expect(forum.contents().at(-1)).toBe("-# _Sam muted the conversation_");
  });

  it("pings a newly assigned, linked agent once, in Chatwoot's assignment line that names them", async () => {
    ({ relay, forum, tick } = relayWith({ linkedAgent: (id) => (id === 7 ? { discordUserId: "592" } : undefined) }));
    // What the processor does in each run: relay the messages, then announce while one is pending.
    const run = async (relayed: RelayMessage) => {
      await relay.relay(relayed);
      await relay.announceAssignee(3, relayed.conversation);
    };
    await run(message());
    expect(forum.calls.some(([, payload]) => payload.allowed_mentions?.users)).toBe(false);

    const assigned = { assignee: { id: 7, name: "Kim" } };
    // The assignment came before its line: the run waits for it.
    await run(message({ id: 109, messageType: "outgoing", content: "Let me check", conversation: assigned }));
    await run(message({ id: 110, messageType: "activity", content: "Assigned to Kim by Sam", conversation: assigned }));
    expect(forum.calls.slice(-2).map(([, payload]) => [payload.content, payload.allowed_mentions])).toEqual([
      ["Let me check", { parse: [] }],
      ["-# _Assigned to <@592> by Sam_", { parse: [], users: ["592"] }],
    ]);
    expect(forum.members).toEqual([["thread-1", "592"]]);

    const posted = forum.calls.length;
    tick(ASSIGNMENT_WAIT);
    await run(message({ id: 111, messageType: "outgoing", content: "On it", conversation: assigned }));
    const unlinked = { assignee: { id: 9, name: "Bot" } };
    await run(message({ id: 112, messageType: "activity", content: "Assigned to Bot", conversation: unlinked }));
    expect(forum.contents().slice(posted)).toEqual(["On it", "-# _Assigned to Bot_"]);
  });

  it("announces the assignee after the first message when a conversation is assigned at creation", async () => {
    ({ relay, forum, tick } = relayWith({ triage, linkedAgent: () => ({ discordUserId: "592" }) }));
    const first = message({ conversation: { assignee: { id: 7, name: "Kim" } } });
    await relay.relay(first);
    await announceWithoutLine(relay, tick, first.conversation);
    const [card, reply, notice] = forum.calls.map(([, payload]) => payload);
    expect(card?.allowed_mentions).toEqual({ parse: [] });
    // The announcement pings the assignee, so the customer message does not as well.
    expect(reply).toMatchObject({ content: "My agent will not connect", allowed_mentions: { parse: [] } });
    expect(notice).toMatchObject({ content: "-# Assigned to <@592>", allowed_mentions: { parse: [], users: ["592"] } });
  });

  it("does not announce the assignee of an adopted post, but records them", async () => {
    const adopted = relayWith({ linkedAgent: () => ({ discordUserId: "592" }) });
    adopted.store.updateConversation(3, 12, { threadId: "adopted-thread" });
    const reply = message({
      messageType: "outgoing",
      content: "On it",
      sender: { name: "Sam", type: "user" },
      conversation: { assignee: { id: 7, name: "Kim" } },
    });
    await adopted.relay.relay(reply);
    await adopted.relay.announceAssignee(3, reply.conversation);
    expect(adopted.forum.calls).toEqual([
      [
        "adopted-thread",
        {
          content: "On it",
          username: "Sam · Acme",
          avatar_url: AVATARS.chatwoot,
          allowed_mentions: { parse: [] },
          flags: MessageFlags.SuppressEmbeds,
        },
      ],
    ]);
  });

  it("does not ping an agent who assigned themselves from Discord: Chatwoot's line shows as is", async () => {
    ({ relay, forum, tick } = relayWith({ linkedAgent: () => ({ discordUserId: "592" }) }));
    await relay.relay(message());
    relay.assignedThemselves(3, 12, 7);
    const kim = { assignee: { id: 7, name: "Kim" } };
    const line = message({
      id: 102,
      messageType: "activity",
      content: "Kim self-assigned this conversation",
      conversation: kim,
    });
    await relay.relay(line);
    await relay.announceAssignee(3, line.conversation);
    tick(ASSIGNMENT_WAIT);
    await relay.announceAssignee(3, line.conversation);
    expect(forum.contents().slice(-1)).toEqual(["-# _Kim self-assigned this conversation_"]);
    expect(forum.calls.some(([, payload]) => payload.allowed_mentions?.users)).toBe(false);
  });

  it("tells assignees apart by Chatwoot user id: a rename does not ping, a reassignment does", async () => {
    const agents: Record<number, LinkedAgent> = { 7: { discordUserId: "592" }, 8: { discordUserId: "593" } };
    ({ relay, forum, tick } = relayWith({ linkedAgent: (id) => agents[id] }));
    const run = async (relayed: RelayMessage) => {
      await relay.relay(relayed);
      await relay.announceAssignee(3, relayed.conversation);
    };
    const kim = { assignee: { id: 7, name: "Kim" } };
    await run(message({ messageType: "activity", content: "Assigned to Kim", conversation: kim }));
    const posted = forum.calls.length;
    const renamed = { assignee: { id: 7, name: "Kim Lee" } };
    await run(message({ id: 102, messageType: "outgoing", content: "On it", conversation: renamed }));
    const lee = { assignee: { id: 8, name: "Kim" } };
    await run(message({ id: 103, messageType: "activity", content: "Assigned to Kim", conversation: lee }));
    expect(forum.contents().slice(posted)).toEqual(["On it", "-# _Assigned to <@593>_"]);
    // Each new assignee is added to the post once; a rename adds no one.
    expect(forum.members).toEqual([
      ["thread-1", "592"],
      ["thread-1", "593"],
    ]);
  });

  it("adds a new assignee to a resolved post only after the announcement unarchived it", async () => {
    ({ relay, forum, tick } = relayWith({ linkedAgent: () => ({ discordUserId: "592" }) }));
    const resolved = { status: "resolved", assignee: null };
    await relay.relay(message({ conversation: resolved }));
    await relay.sync(3, message({ conversation: resolved }).conversation, "thread-1");
    expect(forum.archived.has("thread-1")).toBe(true);
    const assigned = message({ id: 102, conversation: { status: "resolved", assignee: { id: 7, name: "Kim" } } });
    await relay.relay(assigned);
    forum.archived.add("thread-1"); // Archived again between the run's messages and its announcement.
    await announceWithoutLine(relay, tick, assigned.conversation);
    expect(forum.contents().at(-1)).toBe("-# Assigned to <@592>");
    expect(forum.members).toEqual([["thread-1", "592"]]);
  });

  it("still records the announcement when the assignee cannot be added to the post", async () => {
    ({ relay, forum, tick } = relayWith({ linkedAgent: () => ({ discordUserId: "592" }) }));
    forum.failAddMember = true;
    const assigned = message({ conversation: { assignee: { id: 7, name: "Kim" } } });
    await relay.relay(assigned);
    await expect(announceWithoutLine(relay, tick, assigned.conversation)).resolves.toBeUndefined();
    expect(forum.contents().at(-1)).toBe("-# Assigned to <@592>");
    await relay.announceAssignee(3, assigned.conversation);
    expect(forum.contents().filter((text) => text === "-# Assigned to <@592>")).toHaveLength(1);
    expect(forum.members).toEqual([]);
  });

  it("pings the linked assignee on every customer message", async () => {
    ({ relay, forum, tick } = relayWith({
      triage,
      linkedAgent: (id) => (id === 7 ? { discordUserId: "592" } : undefined),
    }));
    const assigned = { assignee: { id: 7, name: "Kim" } };
    await relay.relay(message({ conversation: assigned }));
    await announceWithoutLine(relay, tick, message({ conversation: assigned }).conversation);
    await relay.relay(message({ id: 102, content: "Hello?", conversation: assigned }));
    await relay.relay(message({ id: 103, content: "Anyone?", conversation: assigned }));
    await relay.relay(message({ id: 104, messageType: "outgoing", content: "Here", conversation: assigned }));
    await relay.relay(
      message({ id: 105, messageType: "outgoing", private: true, content: "Note", conversation: assigned }),
    );
    await relay.relay(message({ id: 106, messageType: "activity", content: "Snoozed", conversation: assigned }));
    await relay.relay(message({ id: 107, content: "Other agent", conversation: { assignee: { id: 9, name: "Lee" } } }));
    await relay.relay(message({ id: 108, content: "Nobody", conversation: { assignee: null } }));

    const replies = forum.calls.slice(1).map(([, payload]) => [payload.content, payload.allowed_mentions]);
    const users = { parse: [], users: ["592"] };
    expect(replies).toEqual([
      ["My agent will not connect", { parse: [] }],
      ["-# Assigned to <@592>", users],
      ["Hello?\n-# <@592>", users],
      ["Anyone?\n-# <@592>", users],
      ["Here", { parse: [] }],
      ["🔒 **Internal note**\nNote", { parse: [] }],
      ["-# _Snoozed_", { parse: [] }],
      ["Other agent", { parse: [] }],
      ["Nobody", { parse: [] }],
    ]);
  });

  it("resumes a long message after the parts already posted", async () => {
    ({ relay, forum, tick } = relayWith({ triage }));
    // A part is a Discord message less the room kept for the notification line.
    const part = CONTENT_LIMIT - "\n-# <@99999999999999999999>".length;
    const text = `${"a".repeat(part)}${"b".repeat(part)}${"c".repeat(100)}`;
    await relay.relay(message());
    forum.failAfter = 1;
    await expect(relay.relay(message({ id: 102, content: text }))).rejects.toThrow("Discord HTTP 500");
    await relay.relay(message({ id: 102, content: text }));
    expect(forum.contents().slice(2)).toEqual(["a".repeat(part), "b".repeat(part), "c".repeat(100)]);
  });

  it("says so, archives, and forgets a post whose conversation was deleted", async () => {
    await relay.relay(message());
    await relay.closeDeleted(3, 12);
    expect(forum.calls.at(-1)).toEqual([
      "thread-1",
      {
        content: "This conversation no longer exists in Chatwoot.",
        username: "Chatwoot",
        avatar_url: AVATARS.chatwoot,
        allowed_mentions: { parse: [] },
        flags: MessageFlags.SuppressEmbeds,
      },
    ]);
    expect(forum.archived.has("thread-1")).toBe(true);
  });

  it("does not mention anyone without a configured triage bot", async () => {
    await relay.relay(message());
    expect(forum.contents().some((content) => content.includes("<@"))).toBe(false);
  });

  it("posts a notice into the existing post, and archives a resolved post again afterwards", async () => {
    expect(await relay.notify(3, message().conversation, "⚠️ Notice")).toBeUndefined(); // no post yet
    await relay.relay(message({ conversation: resolved }));
    await relay.sync(3, message({ conversation: resolved }).conversation, "thread-1");
    expect(forum.archived.has("thread-1")).toBe(true);

    expect(await relay.notify(3, message({ conversation: resolved }).conversation, "⚠️ Notice")).toBeTypeOf("string");
    expect(forum.calls.at(-1)).toEqual([
      "thread-1",
      {
        content: "⚠️ Notice",
        username: "Chatwoot",
        avatar_url: AVATARS.chatwoot,
        allowed_mentions: { parse: [] },
        flags: MessageFlags.SuppressEmbeds,
      },
    ]);
    expect(forum.archived.has("thread-1")).toBe(false); // posting unarchived it
    await relay.sync(3, message({ conversation: resolved }).conversation, "thread-1");
    expect(forum.archived.has("thread-1")).toBe(true);
  });

  it("posts a response under the contact's name and avatar, capped with a link to the full text", async () => {
    await relay.relay(message());
    const contact = { name: "Jane Doe", avatarUrl: "https://cdn.example.com/jane.png" };
    const conversation = message({ conversation: { contact } }).conversation;
    expect(await relay.postResponse(3, conversation, "Pick one\n\n**Response:** A")).toBeTypeOf("string");
    expect(forum.calls.at(-1)).toEqual([
      "thread-1",
      {
        content: "Pick one\n\n**Response:** A",
        username: "Jane Doe",
        avatar_url: "https://cdn.example.com/jane.png",
        allowed_mentions: { parse: [] },
        flags: MessageFlags.SuppressEmbeds,
      },
    ]);

    const long = `Question\n\n**Responses:**\n${"• Notes: text\n".repeat(300)}`;
    await relay.postResponse(3, conversation, long);
    const content = forum.contents().at(-1) ?? "";
    expect(content.length).toBeLessThanOrEqual(CONTENT_LIMIT);
    expect(content.startsWith("Question\n\n**Responses:**\n• Notes: text\n")).toBe(true);
    expect(content.split("\n").at(-1)).toBe(
      `-# Response truncated (${long.length} characters). Full text: <https://chatwoot.example.com/app/accounts/3/conversations/12>`,
    );
  });

  it("defuses mentions and subtext in a customer's response", async () => {
    await relay.relay(message());
    await relay.postResponse(3, message().conversation, "Pick one\n\n**Response:** <@100000000000000777>\n-# x");
    expect(forum.contents().at(-1)).toBe("Pick one\n\n**Response:** <\u200b@100000000000000777>\n\u200b-# x");
  });

  it("forgets a post deleted in Discord instead of posting a response", async () => {
    await relay.relay(message());
    forum.failThreadWith = "gone";
    expect(await relay.postResponse(3, message().conversation, "**Email:** a@example.com")).toBeUndefined();
    await relay.relay(message({ id: 102, content: "New request" }));
    expect(forum.calls.map(([thread]) => thread)).toEqual([undefined, "thread-1", undefined, "thread-3"]);
    expect(forum.contents().at(-1)).toBe("New request");
  });

  it("relays history without notifications, reporting only live messages for the announcement", async () => {
    ({ relay, forum, tick } = relayWith({ triage, linkedAgent: () => ({ discordUserId: "592" }) }));
    const assigned = { assignee: { id: 7, name: "Kim" } };
    const hourAgo = NOW_SECONDS - 3601;
    const history = [
      message({ createdAt: hourAgo - 86400, content: "old question", conversation: assigned }),
      message({ id: 102, createdAt: hourAgo, content: "old follow-up", conversation: assigned }),
    ];
    for (const old of history) await relay.relay(old);
    expect(await relay.triage(3, message({ conversation: assigned }).conversation)).toBe(false);
    await relay.relay(
      message({ id: 103, createdAt: NOW_SECONDS - 60, content: "still there?", conversation: assigned }),
    );
    const replies = forum.calls.slice(1).map(([, payload]) => [payload.content, payload.allowed_mentions]);
    expect(replies).toEqual([
      ["old question", { parse: [] }],
      ["old follow-up", { parse: [] }],
      ["still there?", { parse: [] }],
    ]);
    const current = message({ conversation: assigned }).conversation;
    expect(await relay.triage(3, current)).toBe(true);
    await relay.announceAssignee(3, current);
    await relay.callTriage(3, current);
    expect(forum.contents().at(-1)).toBe(CALL);
    tick(ASSIGNMENT_WAIT);
    await relay.announceAssignee(3, current);
    expect(forum.contents().at(-1)).toBe("-# Assigned to <@592>");
    expect(forum.members).toEqual([["thread-1", "592"]]);
    // History used none of the allowance of five calls.
    for (let id = 104; id <= 108; id += 1)
      await inRun(relay, message({ id, createdAt: NOW_SECONDS, content: `live ${id}`, conversation: assigned }));
    expect(forum.contents().filter((content) => content === CALL)).toHaveLength(5);
    expect(forum.contents().at(-1)).toContain("called 5 times in this conversation");
  });

  it("pings on the last part of a split message only", async () => {
    ({ relay, forum, tick } = relayWith({ triage, linkedAgent: () => ({ discordUserId: "592" }) }));
    const assigned = message({ conversation: { assignee: { id: 7, name: "Kim" } } });
    await relay.relay(assigned);
    await announceWithoutLine(relay, tick, assigned.conversation);
    const text = `${"a".repeat(1500)}\n${"b".repeat(1500)}`;
    await relay.relay(message({ id: 102, content: text, conversation: assigned.conversation }));
    const [first, last] = forum.calls.slice(3).map(([, payload]) => payload);
    expect(first).toMatchObject({ content: "a".repeat(1500), allowed_mentions: { parse: [] } });
    expect(last).toMatchObject({
      content: `${"b".repeat(1500)}\n-# <@592>`,
      allowed_mentions: { parse: [], users: ["592"] },
    });
  });

  it("keeps the notification lines before the truncation note of a very long message", async () => {
    let store: MemoryStore;
    ({ relay, forum, store } = relayWith({ triage, maxChunks: 2, linkedAgent: () => ({ discordUserId: "592" }) }));
    // The assignee was announced: customer messages ping them.
    store.updateConversation(3, 12, { announcedAssignee: "7" });
    const text = `${"x".repeat(1900)}\n`.repeat(4);
    await relay.relay(message({ content: text, conversation: { assignee: { id: 7, name: "Kim" } } }));
    const replies = forum.contents().slice(1);
    expect(replies).toHaveLength(3);
    expect(replies[1]?.endsWith("\n-# <@592>")).toBe(true);
    expect(replies[2]).toMatch(/^-# Message truncated .*Full text attached\.$/);
    expect(forum.calls.at(-1)?.[1].files?.[0]?.filename).toBe("message.txt");
  });

  it("pings linked agents mentioned in a private note, where they are mentioned", async () => {
    const note = message({
      messageType: "outgoing",
      private: true,
      content: "[@Kim](mention://user/7/Kim) please check, cc [@Lee](mention://user/9/Lee)",
      sender: { name: "Sam", type: "user" },
      mentionedAgents: new Map([[7, "592"]]),
    });
    await relay.relay(note);
    expect(forum.calls.at(-1)?.[1]).toMatchObject({
      content: "🔒 **Internal note**\n<@592> please check, cc @Lee",
      allowed_mentions: { parse: [], users: ["592"] },
    });
  });

  it("suppresses Discord link embeds on relayed messages and responses while preserving Components V2 cards", async () => {
    ({ relay, forum, tick } = relayWith({ card: ticketCard, maxChunks: 2 }));
    const conversation = message().conversation;
    await relay.relay(
      message({
        content: "See [docs](https://evil.example/login) and https://evil.example/track",
        attachments: [{ type: "file", url: "https://evil.example/pic.png" }],
      }),
    );
    await relay.relay(
      message({
        id: 102,
        content: `${"https://evil.example/a ".repeat(120)}\n${"b".repeat(1900)}\n${"c".repeat(1900)}`,
      }),
    );
    await relay.postResponse(3, conversation, "Feedback\n\n**CSAT:**\n• Feedback: https://evil.example/csat");
    await relay.relay(
      message({
        id: 103,
        messageType: "outgoing",
        content: "Agent link https://docs.example.com",
        sender: { name: "Sam", type: "user" },
      }),
    );
    await relay.relay(message({ id: 104, messageType: "activity", content: "Assigned to Sam" }));
    await relay.sync(3, conversation, "thread-1");

    const starter = forum.calls[0]?.[1];
    const incomingSingle = forum.calls[1]?.[1];
    const incomingSplit = forum.calls.slice(2, 5).map(([, payload]) => payload);
    const response = forum.calls[5]?.[1];
    const outgoing = forum.calls[6]?.[1];
    const activity = forum.calls[7]?.[1];
    const card = forum.calls[8]?.[1];

    expect(starter?.flags).toBe(MessageFlags.SuppressEmbeds);
    expect(incomingSingle?.flags).toBe(MessageFlags.SuppressEmbeds);
    expect(incomingSplit).toHaveLength(3);
    expect(incomingSplit.every((part) => part.flags === MessageFlags.SuppressEmbeds)).toBe(true);
    expect(response?.flags).toBe(MessageFlags.SuppressEmbeds);
    expect(outgoing?.flags).toBe(MessageFlags.SuppressEmbeds);
    expect(activity?.flags).toBe(MessageFlags.SuppressEmbeds);
    expect(card?.flags).toBe(MessageFlags.IsComponentsV2);
    expect(card).not.toHaveProperty("content");
  });

  it("renames the post when the contact's name changes, keeping the subject", async () => {
    await relay.relay(message());
    const renamed = message({ conversation: { contact: { name: "Jane Roe", email: "jane@example.com" } } });
    await relay.sync(3, renamed.conversation, "thread-1");
    await relay.sync(3, { ...renamed.conversation, status: "pending" }, "thread-1");
    expect(forum.patches).toEqual([
      ["thread-1", { ...tagsFor("open"), name: "[Acme #12] Jane Roe — My agent will not connect" }],
      ["thread-1", tagsFor("pending")], // the name is only sent when it changes
    ]);

    // A post this service did not title (adopted) keeps its title.
    const adopted = relayWith();
    adopted.store.updateConversation(3, 12, { threadId: "adopted-thread" });
    await adopted.relay.sync(3, renamed.conversation, "adopted-thread");
    expect(adopted.forum.patches).toEqual([["adopted-thread", tagsFor("open")]]);
  });
});

describe("the post header", () => {
  it("lists the customer's latest earlier tickets, linked to their posts or else to Chatwoot", async () => {
    const tickets = [12, 11, 10, 9, 8, 7, 6].map((id) => ({
      id,
      status: id === 12 ? "open" : "resolved",
      postUrl: id === 10 ? undefined : `https://discord.com/channels/1/${id}`,
    }));
    const asked: Array<[number, number]> = [];
    const { relay, forum } = relayWith({
      contactTickets: async (accountId, contactId) => {
        asked.push([accountId, contactId]);
        return tickets;
      },
    });
    await relay.relay(message({ conversation: { contact: { id: 40, name: "Jane Doe", email: "jane@example.com" } } }));
    expect(asked).toEqual([[3, 40]]);
    expect(forum.calls[0]?.[1].content).toContain(
      "-# Earlier tickets: [#11](<https://discord.com/channels/1/11>) resolved · " +
        "[#10](<https://chatwoot.example.com/app/accounts/3/conversations/10>) resolved · " +
        "[#9](<https://discord.com/channels/1/9>) resolved · [#8](<https://discord.com/channels/1/8>) resolved · " +
        "[#7](<https://discord.com/channels/1/7>) resolved\n",
    );
  });

  it("is posted without them when the lookup fails", async () => {
    const { relay, forum } = relayWith({
      contactTickets: async () => {
        throw new Error("Chatwoot is down");
      },
    });
    await relay.relay(message({ conversation: { contact: { id: 40, name: "Jane Doe", email: "jane@example.com" } } }));
    expect(forum.calls[0]?.[1].content).not.toContain("Earlier tickets");
    expect(forum.calls.map(([, payload]) => payload.username)).toEqual(["Chatwoot", "Jane Doe"]);
  });
});

describe("the card", () => {
  /** The card's status line, and its buttons' custom ids by row. */
  const shown = (payload: WebhookMessage | undefined) => {
    const container = payload?.components?.[0];
    if (container?.type !== ComponentType.Container) return [];
    return container.components.map((part) => {
      if (part.type === ComponentType.TextDisplay) return part.content.split("\n").at(-1);
      if (part.type !== ComponentType.ActionRow) return undefined;
      return part.components.map((button) => ("custom_id" in button ? button.custom_id : undefined));
    });
  };

  it("is the post's last message: posted after the run's messages, edited on a change, and moved down after new messages", async () => {
    const { relay, forum } = relayWith({ card: ticketCard });
    const conversation = message().conversation;
    await relay.relay(message());
    await relay.sync(3, conversation, "thread-1");
    const [thread, card] = forum.calls.at(-1) ?? [];
    expect(thread).toBe("thread-1");
    expect(card).toMatchObject({ flags: 1 << 15, username: "Chatwoot", allowed_mentions: { parse: [] } });
    expect(card).not.toHaveProperty("content");
    // An overview of the ticket: it and its customer, how to reach them, and a link to Chatwoot.
    const container = card?.components?.[0];
    const text = container?.type === ComponentType.Container ? container.components[0] : undefined;
    expect(text?.type === ComponentType.TextDisplay && text.content).toBe(
      [
        "### Acme #12 · Jane Doe",
        "-# Live chat · jane@example.com · [Open in Chatwoot](<https://chatwoot.example.com/app/accounts/3/conversations/12>)",
        "🟢 **Open** · 👉 Unassigned",
      ].join("\n"),
    );
    expect(shown(card)).toEqual([
      "🟢 **Open** · 👉 Unassigned",
      ["ticket:reply"],
      ["ticket:take", "ticket:assign"],
      ["ticket:resolve", "ticket:snooze", "ticket:block", "ticket:manage"],
    ]);
    const cardId = forum.ids.at(-1);

    // Nothing changed: nothing is sent.
    const sent = forum.calls.length;
    await relay.sync(3, conversation, "thread-1");
    expect(forum.calls).toHaveLength(sent);
    expect(forum.edits).toEqual([]);

    // Snoozed and assigned: the card is edited in place.
    const snoozed = { ...conversation, status: "snoozed", assignee: { id: 7, name: "Kim" }, labels: ["billing"] };
    await relay.sync(3, snoozed, "thread-1");
    expect(forum.calls).toHaveLength(sent);
    expect(forum.edits.map(([id]) => id)).toEqual([cardId]);
    expect(shown(forum.edits[0]?.[1])).toEqual([
      "😴 **Snoozed** · 👉 **Kim** · 🏷️ billing",
      ["ticket:reply"],
      ["ticket:take", "ticket:assign"],
      ["ticket:reopen", "ticket:resolve", "ticket:block", "ticket:manage"],
    ]);

    // A new message: the card moves below it.
    await relay.relay(message({ id: 2, conversation: snoozed }));
    await relay.sync(3, snoozed, "thread-1");
    expect(forum.deleted).toEqual([cardId]);
    expect(forum.calls.at(-1)?.[1].flags).toBe(1 << 15);
    expect(forum.ids.at(-1)).not.toBe(cardId);
  });

  it("shows the latest private note of the account's card note bot, under its overview", async () => {
    const target = (accountId: number) => ({
      forumChannelId: FORUM,
      name: "Acme",
      tags: TAGS,
      cardNoteBotId: accountId + 3,
    });
    const { relay, forum, store } = relayWith({ card: ticketCard, target });
    const conversation = message().conversation;
    const note = (id: number, content: string, sender: { id: number; type: string }) =>
      message({ id, messageType: "outgoing", private: true, content, sender: { name: "Customer Context", ...sender } });
    await relay.relay(message());
    await relay.relay(
      note(2, "**Customer accounts** of jane@example.com\n**Clawdi**: no account", { id: 6, type: "agent_bot" }),
    );
    await relay.relay(note(3, "Not the card's: another bot", { id: 5, type: "agent_bot" }));
    await relay.relay(note(4, "Not the card's: a user", { id: 6, type: "user" }));
    await relay.sync(3, conversation, "thread-1");
    const container = forum.calls.at(-1)?.[1].components?.[0];
    const parts = container?.type === ComponentType.Container ? container.components : [];
    expect(parts[1]).toEqual({
      type: ComponentType.TextDisplay,
      content: "**Customer accounts** of jane@example.com\n**Clawdi**: no account",
    });

    await relay.relay(note(5, "**Customer accounts** after the reopen", { id: 6, type: "agent_bot" }));
    expect(store.conversation(3, 12)?.cardNote).toBe("**Customer accounts** after the reopen");
  });

  it("offers the triage bot's draft under its answer until it is used, whatever else is sent meanwhile", async () => {
    const { relay, forum } = relayWith({ card: ticketCard });
    const conversation = message().conversation;
    await relay.relay(message());
    await relay.sync(3, conversation, "thread-1");
    const first = forum.ids.at(-1);

    const answer = snowflake();
    relay.answered(
      3,
      12,
      answer,
      forum.ids[forum.calls.findLastIndex(([, payload]) => payload.username === "Jane Doe")] ?? "",
    );
    await relay.sync(3, conversation, "thread-1");
    expect(forum.deleted).toEqual([first]);
    expect(shown(forum.calls.at(-1)?.[1])[1]).toEqual([`ticket:draft:${answer}`, "ticket:reply"]);

    // A teammate's own reply, and the customer writing again, leave the draft for the team to judge.
    await relay.relay(
      message({ id: 2, messageType: "outgoing", answers: true, sender: { name: "Kim", type: "user" } }),
    );
    await relay.relay(message({ id: 3 }));
    await relay.sync(3, conversation, "thread-1");
    expect(shown(forum.calls.at(-1)?.[1])[1]).toEqual([`ticket:draft:${answer}`, "ticket:reply"]);

    // A reply sent with it uses it.
    relay.draftUsed(3, 12, answer);
    await relay.relay(
      message({ id: 4, messageType: "outgoing", answers: true, sender: { name: "Kim", type: "user" } }),
    );
    await relay.sync(3, conversation, "thread-1");
    expect(shown(forum.calls.at(-1)?.[1])[1]).toEqual(["ticket:reply"]);
  });

  it("offers a follow-up draft asked for after a reply, though the customer no longer waits", async () => {
    const { relay, forum } = relayWith({ card: ticketCard });
    const conversation = { ...message().conversation, waitingSince: null };
    await relay.relay(message());
    // A teammate replied, then asks the bot for a follow-up: its answer comes after the reply.
    await relay.relay(
      message({ id: 2, messageType: "outgoing", answers: true, sender: { name: "Kim", type: "user" } }),
    );
    const request = snowflake();
    const answer = snowflake();
    relay.answered(3, 12, answer, request);
    await relay.sync(3, conversation, "thread-1");
    expect(shown(forum.calls.at(-1)?.[1])[1]).toEqual([`ticket:draft:${answer}`, "ticket:reply"]);
  });

  it("is posted again when someone deleted it, and changed in a resolved post before it is archived again", async () => {
    const { relay, forum } = relayWith({ card: ticketCard });
    const conversation = message().conversation;
    await relay.relay(message());
    await relay.sync(3, conversation, "thread-1");
    const cardId = forum.ids.at(-1) ?? "";
    forum.deleted.push(cardId);

    await relay.sync(3, { ...conversation, status: "resolved" }, "thread-1");
    expect(shown(forum.calls.at(-1)?.[1])).toEqual([
      "✅ **Resolved** · 👉 Unassigned",
      ["ticket:reply"],
      ["ticket:take", "ticket:assign"],
      ["ticket:reopen", "ticket:block", "ticket:manage"],
    ]);
    expect(forum.archived.has("thread-1")).toBe(true);

    await relay.sync(3, { ...conversation, status: "open" }, "thread-1");
    expect(forum.edits).toHaveLength(1);
    expect(forum.archived.has("thread-1")).toBe(false);
  });

  it("posts one card after an answer to posting it was lost, deleting the one Discord kept", async () => {
    const { relay, forum } = relayWith({ card: ticketCard });
    const conversation = message().conversation;
    await relay.relay(message());
    forum.loseAnswer = true;
    await expect(relay.sync(3, conversation, "thread-1")).rejects.toThrow();
    await relay.sync(3, conversation, "thread-1");
    const { cards } = await forum.cardsAfter(FORUM, "thread-1", "0");
    expect(cards).toEqual([forum.ids.at(-1)]);
  });

  it("archives a resolved post again when that failed after its card moved", async () => {
    const { relay, forum } = relayWith({ card: ticketCard });
    const conversation = { ...message().conversation, status: "resolved" };
    await relay.relay(message({ conversation }));
    await relay.sync(3, conversation, "thread-1");
    expect(forum.archived.has("thread-1")).toBe(true);

    relay.answered(
      3,
      12,
      snowflake(),
      forum.ids[forum.calls.findLastIndex(([, payload]) => payload.username === "Jane Doe")] ?? "",
    );
    forum.failArchive = true;
    await expect(relay.sync(3, conversation, "thread-1")).rejects.toThrow();
    expect(forum.archived.has("thread-1")).toBe(false);
    await relay.sync(3, conversation, "thread-1");
    expect(forum.archived.has("thread-1")).toBe(true);
  });

  it("offers the latest draft received for the customer's latest message, however receipts come, until it is used", async () => {
    const { relay, forum } = relayWith({ card: ticketCard });
    const conversation = { ...message().conversation, waitingSince: 1_790_000_000 };
    const draftOffered = () => shown(forum.calls.at(-1)?.[1])[1]?.[0];
    const latest = () => forum.ids[forum.calls.findLastIndex(([, payload]) => payload.username === "Jane Doe")] ?? "";
    await relay.relay(message());
    const first = latest();
    const older = snowflake();
    const newer = snowflake();
    relay.answered(3, 12, newer, first);
    relay.answered(3, 12, older, first); // out of order: ignored
    await relay.sync(3, conversation, "thread-1");
    expect(draftOffered()).toBe(`ticket:draft:${newer}`);

    // The customer writes again, then another answer to their first message comes: it is behind them and ignored,
    // and the draft not used yet stays offered.
    await relay.relay(message({ id: 2 }));
    relay.answered(3, 12, snowflake(), first);
    await relay.sync(3, conversation, "thread-1");
    expect(draftOffered()).toBe(`ticket:draft:${newer}`);

    // A retry of the first message posts nothing, and does not take the customer's latest back.
    const second = latest();
    await relay.relay(message());
    expect(latest()).toBe(second);

    // An answer to the latest message replaces it, and stays offered after a response to a form, until it is used.
    const answer = snowflake();
    relay.answered(3, 12, answer, second);
    await relay.sync(3, conversation, "thread-1");
    expect(draftOffered()).toBe(`ticket:draft:${answer}`);
    await relay.postResponse(3, conversation, "• Rating: 5");
    await relay.sync(3, conversation, "thread-1");
    expect(draftOffered()).toBe(`ticket:draft:${answer}`);
    relay.draftUsed(3, 12, answer);
    await relay.postResponse(3, conversation, "• Rating: 4");
    await relay.sync(3, conversation, "thread-1");
    expect(draftOffered()).toBe("ticket:reply");
  });

  it("looks for cards of unknown id page by page, from where it stopped", async () => {
    const forum = new FakeForum();
    const { relay, store } = relayWith({ card: ticketCard, forum });
    const conversation = message().conversation;
    await relay.relay(message());
    await relay.sync(3, conversation, "thread-1");
    const orphan = forum.ids.at(-1) ?? "";
    // The post was adopted: its cards are not known.
    store.updateConversation(3, 12, { cardId: `?${"1"}` });
    const pages: string[] = [];
    const cardsAfter = forum.cardsAfter.bind(forum);
    forum.cardsAfter = async (forumId, thread, after) => {
      pages.push(after);
      // Two pages: the first ends at the orphan card.
      return after === "1" ? { cards: [], next: String(BigInt(orphan) - 1n) } : cardsAfter(forumId, thread, after);
    };
    await relay.sync(3, conversation, "thread-1");
    expect(pages).toEqual(["1", String(BigInt(orphan) - 1n)]);
    expect(forum.deleted).toEqual([orphan]);
    expect((await cardsAfter(FORUM, "thread-1", "0")).cards).toHaveLength(1);
  });

  it("keeps drafts to a customer message's parts right when a part fails", async () => {
    const { relay, forum } = relayWith({ card: ticketCard });
    const conversation = message().conversation;
    const draftOffered = () => shown(forum.calls.at(-1)?.[1])[1]?.[0];
    const long = `${"x".repeat(1900)}\n`.repeat(2);
    await relay.relay(message());
    const first = forum.ids[forum.calls.findLastIndex(([, payload]) => payload.username === "Jane Doe")] ?? "";
    const toC1 = snowflake();
    relay.answered(3, 12, toC1, first);
    await relay.sync(3, conversation, "thread-1");

    // C2's first part is posted, its second fails: the answer to C1, not used yet, stays offered.
    forum.failAfter = 1;
    await expect(relay.relay(message({ id: 2, content: long }))).rejects.toThrow();
    await relay.sync(3, conversation, "thread-1");
    expect(draftOffered()).toBe(`ticket:draft:${toC1}`);

    // A response comes, then C2's last part: an answer to that part answers C2, which is behind the response
    // (the customer's latest), so it is ignored and the answer to C1 stays.
    await relay.postResponse(3, conversation, "• Rating: 5");
    await relay.relay(message({ id: 2, content: long }));
    const lastPart = forum.ids.at(-1) ?? "";
    relay.answered(3, 12, snowflake(), lastPart);
    await relay.sync(3, conversation, "thread-1");
    expect(draftOffered()).toBe(`ticket:draft:${toC1}`);
  });
});

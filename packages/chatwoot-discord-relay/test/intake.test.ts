import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleInteraction } from "../src/commands/handler.ts";
import { publicReply } from "../src/commands/intake.ts";
import { Hub } from "../src/hub.ts";
import { ALICE, BOB, CAROL, FORUM, json, mockFetch, on, testSettings } from "./helpers.ts";

const channelId = "100000000000000028";
const guildId = "100000000000000029";
const authorId = "100000000000000030";
const messageId = "100000000000000031";
const account = {
  id: 3,
  name: "Acme",
  forumChannelId: FORUM,
  intake: { guildId, channelIds: [channelId], inboxId: 9, replies: true },
};
function open(user = ALICE, change = {}, channel = channelId) {
  const target = {
    id: messageId,
    channel_id: channel,
    author: { id: authorId, username: "Jane" },
    content: "Help",
    attachments: [],
    type: 0,
    ...change,
  };
  return handleInteraction(
    JSON.parse(
      JSON.stringify({
        id: "777",
        type: 2,
        application_id: "999",
        token: "token",
        guild_id: guildId,
        channel_id: channel,
        member: { user: { id: user } },
        data: { name: "Open ticket", type: 3, target_id: messageId, resolved: { messages: { [messageId]: target } } },
      }),
    ),
    {
      settings: testSettings({ accounts: [account] }),
      ticketForThread: async () => undefined,
      draftOf: async () => ({ missing: "none" }),
    },
  );
}
describe("Open ticket", () => {
  it("defers an authorized source message privately", async () => {
    expect(await open()).toMatchObject({
      response: { type: 5, data: { flags: 64 } },
      intake: { accountId: 3, inboxId: 9, messageId, authorId, content: "Help" },
    });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});
it("rejects other channels, unlinked invokers, bots, webhooks and staff targets", async () => {
  for (const result of [
    await open(ALICE, {}, FORUM),
    await open(authorId),
    await open(CAROL),
    await open(ALICE, { author: { id: BOB } }),
    await open(ALICE, { author: { id: authorId, bot: true } }),
    await open(ALICE, { webhook_id: "1" }),
  ])
    expect(result.intake).toBeUndefined();
  expect(() => testSettings({ accounts: [account, { ...account, id: 1 }] })).toThrow(/one account/);
});
async function withHub(run: (instance: Hub) => Promise<void>) {
  await runInDurableObject(env.HUB.getByName(crypto.randomUUID()), async (_, state) => {
    const instance = new Hub(state, {
      ...env,
      CONFIG: testSettings({ accounts: [account] }).config,
      CHATWOOT_AGENT_TOKENS: JSON.stringify({ [ALICE]: "token-alice" }),
    });
    await run(instance);
    await state.storage.deleteAlarm();
  });
}
const api = "chatwoot.example.com/api/v1";
const base = `${api}/accounts/3`;
const patch = on("PATCH", /webhooks/, () => json({}));
it("creates one incoming ticket with attachment across repeated commands", async () => {
  const { requests } = mockFetch(
    on("POST", /channels.*messages/, () => json({})),
    on("GET", `${api}/profile`, () => json({ id: 42, accounts: [{ id: 3 }] })),
    on("GET", `${base}/inboxes/9`, () =>
      json({ id: 9, channel_type: "Channel::Api", lock_to_single_conversation: false }),
    ),
    on("GET", `${base}/contacts/search`, () => json({ payload: [] })),
    on("POST", `${base}/contacts`, () => json({ payload: { contact: { id: 7, identifier: authorId } } })),
    on("POST", `${base}/conversations`, () => json({ id: 8, account_id: 3, inbox_id: 9, meta: { sender: { id: 7 } } })),
    on("GET", "cdn.discordapp.com/attachments/1/2/file.txt", () => new Response("hey")),
    patch,
  );
  const { intake } = await open(ALICE, {
    attachments: [{ url: "https://cdn.discordapp.com/attachments/1/2/file.txt", filename: "file.txt", size: 3 }],
  });
  if (!intake) throw Error();
  await withHub(async (hub) => {
    await hub.enqueueIntake(intake);
    await hub.alarm();
    hub.claimThread(3, 8, "100000000000000041");
    await hub.alarm();
    const reply = publicReply(event, testSettings({ accounts: [account] }));
    if (!reply) throw Error();
    await hub.enqueueReply({ ...reply, account: { id: 1 } });
    await hub.enqueueReply(reply);
    await hub.alarm();
    await hub.enqueueReply(reply);
    await hub.alarm();
    await hub.enqueueIntake({ ...intake, interactionId: "778" });
    await hub.alarm();
  });
  const sent = requests.filter((r) => r.url.pathname.endsWith("/messages"));
  expect(sent).toHaveLength(1);
  expect(sent[0]?.url.pathname).toContain(`/channels/${channelId}/`);
  expect(JSON.parse(sent[0]?.body ?? "{}")).toMatchObject({
    allowed_mentions: { parse: [], replied_user: false },
    message_reference: { message_id: messageId, fail_if_not_exists: true },
  });
  expect(requests.some((r) => r.body.includes("<#100000000000000041>"))).toBe(true);
  const created = requests.filter((r) => r.url.pathname.endsWith("/conversations"));
  expect(created).toHaveLength(1);
  expect(created[0]?.headers.get("api_access_token")).toBe("token-alice");
  expect(created[0]?.form?.get("message[content]")).toBe("Help");
  expect(created[0]?.form?.get("message[message_type]")).toBe("incoming");
  expect(created[0]?.form?.get("message[attachments][]")).toBeInstanceOf(File);
  expect(JSON.parse(requests.find((r) => r.url.pathname.endsWith("/contacts"))?.body ?? "{}")).toMatchObject({
    identifier: authorId,
  });
});
const event = {
  event: "message_created",
  id: 122,
  account: { id: 3 },
  inbox: { id: 9 },
  conversation: { id: 8 },
  sender: { type: "user", id: 42 },
  message_type: "outgoing",
  private: false,
  content_type: "text",
  content: "@everyone",
};
it("accepts only public human replies in the enabled account and inbox", () => {
  const settings = testSettings({ accounts: [account] });
  for (const change of [
    { private: true },
    { account: { id: 1 } },
    { inbox: { id: 10 } },
    { sender: { type: "agent_bot", id: 42 } },
    { sender: { type: "user", id: 45_000 } },
    { message_type: "incoming" },
    { event: "message_updated" },
  ])
    expect(publicReply({ ...event, ...change }, settings)).toBeUndefined();
});
it("refuses a valid token belonging to another account before contact lookup", async () => {
  const { requests } = mockFetch(
    on("GET", `${api}/profile`, () => json({ id: 42, accounts: [{ id: 1 }] })),
    patch,
  );
  const { intake } = await open();
  if (!intake) throw Error();
  await withHub(async (hub) => {
    await hub.enqueueIntake(intake);
    await hub.alarm();
  });
  expect(requests.map((r) => r.method)).toEqual(["GET", "PATCH"]);
});

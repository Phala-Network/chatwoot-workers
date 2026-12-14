import {
  MessageFlags,
  type RESTPatchAPIWebhookWithTokenMessageJSONBody,
  type RESTPostAPIChannelMessageJSONBody,
  Routes,
} from "discord-api-types/v10";
import { z } from "zod";
import { chatwootClient, type Fetch } from "../../../../shared/chatwoot/api.ts";
import type { components } from "../../../../shared/chatwoot/schema.ts";
import { parseJson } from "../../../../shared/json.ts";
import type { Settings } from "../config.ts";
import type { DiscordRest } from "../discord/rest.ts";
import type { Store } from "../store.ts";
import { downloadAttachment } from "./attachments.ts";
import type { Intake } from "./job.ts";

const id = z.number().int().positive();
const contact = z.object({ id, identifier: z.string().nullish() });
export const sourceSchema = z.object({
  accountId: id,
  inboxId: id,
  guildId: z.string(),
  channelId: z.string(),
  messageId: z.string(),
});
export type Source = z.infer<typeof sourceSchema>;
export function route(settings: Settings, source: Source) {
  const intake = settings.account(source.accountId)?.intake;
  if (
    intake?.inboxId === source.inboxId &&
    intake.guildId === source.guildId &&
    intake.channelIds.includes(source.channelId)
  )
    return intake;
  return undefined;
}
export const confirmationSchema = z.object({
  applicationId: z.string(),
  token: z.string(),
  discordUserId: z.string(),
  accountId: id,
  conversationId: id,
});
export type Confirmation = z.infer<typeof confirmationSchema>;
export async function confirm(
  rest: DiscordRest,
  interaction: Pick<Confirmation, "applicationId" | "token">,
  content: string,
) {
  await rest.patch<unknown, RESTPatchAPIWebhookWithTokenMessageJSONBody>(
    Routes.webhookMessage(interaction.applicationId, interaction.token, "@original"),
    { auth: false, body: { content, allowed_mentions: { parse: [] } } },
  );
}

/** One Hub alarm runs at a time. Persist a claim immediately before the non-idempotent POST.
 * A lost response leaves the claim in place for manual reconciliation. */
export async function createTicket(job: Intake, settings: Settings, store: Store, fetch: Fetch) {
  const { accountId, inboxId, authorId, discordUserId, messageId } = job;
  const token = settings.agentToken(discordUserId);
  const agent = settings.chatwootUserFor(discordUserId);
  if (!token || !agent || !route(settings, job) || settings.chatwootUserFor(authorId))
    throw Error("Invalid intake route or agent");
  const accessToken = token;
  const { baseUrl } = settings.config.chatwoot;
  const profile = await chatwootClient(baseUrl, token, fetch).getProfile();
  if (profile.id !== agent || !profile.accounts?.some((a) => a.id === accountId)) throw Error("Invalid agent profile");
  const key = `intake:${messageId}`;
  const prior = store.get(key);
  const base = `${baseUrl.replace(/\/+$/, "")}/api/v1/accounts/${accountId}`;
  async function request(path: string, body?: FormData | string): Promise<unknown> {
    const response = await fetch(
      new Request(base + path, {
        redirect: "manual",
        headers: {
          api_access_token: accessToken,
          ...(typeof body === "string" ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { method: "POST", body } : {}),
      }),
    );
    if (!response.ok) throw Error("Intake request failed");
    return response.json();
  }
  z.object({
    id: z.literal(inboxId),
    channel_type: z.literal("Channel::Api"),
    lock_to_single_conversation: z.literal(false),
  }).parse(await request(`/inboxes/${inboxId}`));
  if (prior) {
    const [owner, inbox, ticket] = prior.split(":");
    if (Number(owner) !== accountId || Number(inbox) !== inboxId) throw Error("Message already claimed");
    return id.parse(Number(ticket));
  }
  const form = new FormData();
  const limits = settings.config.attachments;
  let remaining = limits.maxTotalBytes;
  if (job.files.length > limits.maxFiles) throw Error("Too many files");
  for (const file of job.files) {
    const { blob, filename } = await downloadAttachment(file, Math.min(remaining, limits.maxFileBytes), fetch);
    remaining -= blob.size;
    form.append("message[attachments][]", blob, filename);
  }
  const matches = z
    .object({ payload: z.array(contact) })
    .parse(await request(`/contacts/search?q=${encodeURIComponent(authorId)}`));
  let customer = matches.payload.find((c) => c.identifier === authorId);
  if (!customer) {
    const body: components["schemas"]["contact_create_payload"] = {
      inbox_id: inboxId,
      name: job.username,
      identifier: authorId,
    };
    customer = z.object({ payload: z.object({ contact }) }).parse(await request("/contacts", JSON.stringify(body)))
      .payload.contact;
    if (customer.identifier !== authorId) throw Error("Unexpected contact");
  }
  // v4.18.0 ConversationsController#create passes nested message fields to MessageBuilder
  // inside the creation transaction, including incoming direction and multipart uploads.
  const fields: components["schemas"]["conversation_create_payload"] = {
    source_id: `discord-${messageId}`,
    inbox_id: inboxId,
    contact_id: customer.id,
  };
  for (const [name, value] of Object.entries(fields)) form.set(name, String(value));
  form.set("message[message_type]", "incoming");
  form.set("message[content]", job.content);
  form.set("message[source_id]", messageId);
  store.set(key, "pending");
  const result = z
    .object({
      id,
      account_id: z.literal(accountId),
      inbox_id: z.literal(inboxId),
      meta: z.object({ sender: z.object({ id: z.literal(customer.id) }) }),
    })
    .parse(await request("/conversations", form));
  store.set(key, `${accountId}:${inboxId}:${result.id}`);
  store.set(`source:${accountId}:${result.id}`, JSON.stringify(sourceSchema.parse(job)));
  return result.id;
}
export const replySchema = z.object({
  event: z.literal("message_created"),
  id,
  account: z.object({ id }),
  inbox: z.object({ id }),
  conversation: z.object({ id }),
  sender: z.object({ type: z.literal("user"), id }),
  message_type: z.literal("outgoing"),
  private: z.literal(false),
  content_type: z.literal("text"),
  content: z.string().trim().min(1).max(2000),
});
export type Reply = z.infer<typeof replySchema>;
export function publicReply(payload: unknown, settings: Settings) {
  const result = replySchema.safeParse(payload);
  if (!result.success) return undefined;
  const reply = result.data;
  const intake = settings.account(reply.account.id)?.intake;
  if (intake?.replies && intake.inboxId === reply.inbox.id && settings.linkedAgent(reply.sender.id)) return reply;
  return undefined;
}
export async function sendReply(reply: Reply, settings: Settings, store: Store, rest: DiscordRest) {
  if (!publicReply(reply, settings)) return;
  const key = `sent:${reply.account.id}:${reply.id}`;
  const source = sourceSchema.safeParse(parseJson(store.get(`source:${reply.account.id}:${reply.conversation.id}`)));
  if (!source.success || store.get(key)) return;
  const target = source.data;
  if (target.accountId !== reply.account.id || target.inboxId !== reply.inbox.id || !route(settings, target)?.replies)
    return;
  // Fail closed if the customer removed the source. A transport timeout must never double-send.
  store.set(key, "1");
  await rest.post<unknown, RESTPostAPIChannelMessageJSONBody>(Routes.channelMessages(target.channelId), {
    body: {
      content: reply.content,
      flags: MessageFlags.SuppressEmbeds,
      allowed_mentions: { parse: [], replied_user: false },
      message_reference: { message_id: target.messageId, fail_if_not_exists: true },
    },
  });
}

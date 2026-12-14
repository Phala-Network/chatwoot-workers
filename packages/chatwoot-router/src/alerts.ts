import { z } from "zod";
import { Budget } from "../../../shared/budget.ts";
import type { components } from "../../../shared/chatwoot/schema.ts";
import { isFreshTimestamp, verifyChatwootSignature } from "../../../shared/chatwoot/signature.ts";
import { parseJson } from "../../../shared/json.ts";
import { log } from "../../../shared/log.ts";
import type { Env } from "./env.ts";
import { loadSettings } from "./settings.ts";

const id = z.number().int().positive();
const sources = z.record(
  z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  z.object({ secret: z.string().min(32), account: id, inbox: id, contact: id, sourceId: z.string().min(1) }),
);
const key = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const schema = z.strictObject({
  incident: key,
  eventId: key,
  status: z.enum(["firing", "resolved"]),
  severity: z.enum(["info", "warning", "critical"]),
  summary: z.string().trim().min(1).max(2000),
});
export type Alert = z.infer<typeof schema> & { source: string };
function sourceConfig(env: Env, name: string) {
  const config = sources.parse(parseJson(env.ALERT_SOURCES ?? "{}"));
  return Object.hasOwn(config, name) ? config[name] : undefined;
}
export async function receiveAlert(env: Env, source: string, request: Request) {
  const config = sourceConfig(env, source);
  const timestamp = request.headers.get("x-alert-timestamp");
  const body = new Uint8Array(await request.arrayBuffer());
  if (
    !config ||
    !timestamp ||
    !isFreshTimestamp(timestamp, Math.floor(Date.now() / 1000)) ||
    !(await verifyChatwootSignature(
      config.secret,
      timestamp,
      body,
      request.headers.get("x-alert-signature") ?? undefined,
    ))
  )
    return new Response(null, { status: 401 });
  const parsed = schema.safeParse(parseJson(new TextDecoder().decode(body)));
  if (!parsed.success) return new Response(null, { status: 400 });
  await env.ROUTER.getByName(`alert:${source}:${parsed.data.incident}`).enqueueAlert({ ...parsed.data, source });
  return new Response(null, { status: 202 });
}

// Each incident owns a FIFO. Only its alarm consumes jobs. Keep delivery IDs for a week.
export async function enqueueAlert(storage: DurableObjectStorage, alert: Alert) {
  const sql = storage.sql;
  sql.exec(`CREATE TABLE IF NOT EXISTS alerts(event TEXT UNIQUE, payload TEXT, done INTEGER, sent INTEGER DEFAULT 0)`);
  sql.exec("DELETE FROM alerts WHERE done < ?", Date.now() - 7 * 86400000);
  sql.exec("INSERT OR IGNORE INTO alerts(event,payload) VALUES (?,?)", alert.eventId, JSON.stringify(alert));
  await storage.put("monitor", true);
  if ((await storage.getAlarm()) === null) await storage.setAlarm(Date.now());
}

export async function alertAlarm(storage: DurableObjectStorage, env: Env) {
  const sql = storage.sql;
  const next = () =>
    sql
      .exec<{ event: string; payload: string; sent: number }>(
        "SELECT event,payload,sent FROM alerts WHERE done IS NULL ORDER BY rowid LIMIT 1",
      )
      .toArray()[0];
  const job = next();
  if (!job) return;
  try {
    const alert: Alert = JSON.parse(job.payload);
    await deliver(storage, env, alert, Boolean(job.sent));
    sql.exec("UPDATE alerts SET done=?,payload=NULL WHERE event=?", Date.now(), job.event);
    if (next()) await storage.setAlarm(Date.now());
  } catch {
    log.warn("alert delivery failed", {});
    await storage.setAlarm(Date.now() + 60000);
  }
}

async function deliver(storage: DurableObjectStorage, env: Env, alert: Alert, sent: boolean) {
  const target = sourceConfig(env, alert.source);
  if (!target) throw new Error("Missing alert source");
  const settings = await loadSettings(env);
  const budget = new Budget(6);
  const base = `${settings.config.chatwoot.baseUrl}/api/v1/accounts/${target.account}`;
  async function api(path: string, body?: object) {
    const response = await budget.fetch(
      new Request(base + path, {
        method: body ? "POST" : "GET",
        body: body ? JSON.stringify(body) : null,
        headers: { api_access_token: settings.secrets.CHATWOOT_TOKEN, "content-type": "application/json" },
        redirect: "manual",
      }),
    );
    if (!response.ok) throw new Error("Alert API failed");
    return response;
  }
  const read = async (ticket: number) => {
    return z
      .object({
        inbox_id: z.literal(target.inbox),
        status: z.string(),
        labels: z.array(z.string()),
        meta: z.object({
          channel: z.literal("Channel::Api"),
          assignee_type: z.unknown().optional(),
          sender: z.object({ id: z.literal(target.contact) }),
          assignee: z.unknown().optional(),
        }),
        first_reply_created_at: z.unknown().optional(),
      })
      .parse(await (await api(`/conversations/${ticket}`)).json());
  };
  const content = `[${alert.source} / ${alert.severity}] ${alert.incident} ${alert.status} — ${alert.summary}`;
  let ticket = await storage.get<number>("ticket");
  let current = ticket ? await read(ticket) : undefined;
  if (alert.status === "resolved") {
    if (!ticket || !current || current.status === "resolved") return;
    if (!sent) {
      await api(`/conversations/${ticket}/messages`, { content, private: true });
      storage.sql.exec("UPDATE alerts SET sent=1 WHERE event=?", alert.eventId);
    }
    // Recheck after writing the note. Chatwoot v4.18 omits unassigned agents and serializes nil.to_i as zero.
    const latest = await read(ticket);
    const untouched = (state: typeof latest) =>
      state.status === "open" &&
      state.meta.assignee == null &&
      state.meta.assignee_type == null &&
      state.first_reply_created_at === 0;
    if (untouched(current) && untouched(latest))
      await api(`/conversations/${ticket}/toggle_status`, { status: "resolved" });
    return;
  }
  if (!ticket || current?.status === "resolved") {
    z.object({ channel_type: z.literal("Channel::Api"), lock_to_single_conversation: z.literal(false) }).parse(
      await (await api(`/inboxes/${target.inbox}`)).json(),
    );
    // MessageBuilder supports incoming on API inboxes. The nested OpenAPI type omits message_type.
    const message = { content, message_type: "incoming" };
    const create: components["schemas"]["conversation_create_payload"] = {
      contact_id: target.contact,
      inbox_id: target.inbox,
      source_id: target.sourceId,
      status: "open",
      message,
    };
    ticket = z.object({ id }).parse(await (await api("/conversations", create)).json()).id;
    await storage.put("ticket", ticket);
    storage.sql.exec("UPDATE alerts SET sent=1 WHERE event=?", alert.eventId);
    current = await read(ticket);
  } else if (!sent) {
    await api(`/conversations/${ticket}/messages`, { content, message_type: "incoming" });
    storage.sql.exec("UPDATE alerts SET sent=1 WHERE event=?", alert.eventId);
  }
  const labels = current?.labels ?? [];
  const required = [`alert-${alert.source}`, `severity-${alert.severity}`];
  if (!required.every((label) => labels.includes(label)))
    await api(`/conversations/${ticket}/labels`, { labels: [...new Set([...labels, ...required])] });
}

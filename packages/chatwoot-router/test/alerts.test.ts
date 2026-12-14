import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { json, mockFetch } from "./helpers.ts";

const secret = "fictional-monitor-secret-123456789";
async function send(incident: string, eventId: string, status = "firing", key = secret, age = 0) {
  const body = JSON.stringify({ incident, eventId, status, severity: "critical", summary: "High latency" });
  const timestamp = String(Math.floor(Date.now() / 1000) - age);
  const encoder = new TextEncoder();
  const signing = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", signing, encoder.encode(`${timestamp}.${body}`)),
  ).toHex();
  return (
    await worker.fetch(
      new Request("https://router.example.com/alerts/probes", {
        method: "POST",
        body,
        headers: { "x-alert-timestamp": timestamp, "x-alert-signature": `sha256=${signature}` },
      }),
      env,
      createExecutionContext(),
    )
  ).status;
}
afterEach(() => {
  vi.restoreAllMocks();
});
it("rejects forged, expired and invalid alerts", async () => {
  expect(await send("a", "1", "firing", "wrong")).toBe(401);
  expect(await send("a", "1", "firing", secret, 301)).toBe(401);
  expect(await send("a", "1", "invalid")).toBe(400);
});
const base = "/api/v1/accounts/1/conversations";
it.each(["free", "assigned", "replied", "unknown"])("threads repeats and guards recovery (%s)", async (kind) => {
  let noted = false;
  const { requests } = mockFetch(({ url, body, method }) => {
    if (url.pathname.endsWith("/inboxes/9"))
      return json({ channel_type: "Channel::Api", lock_to_single_conversation: false });
    if (url.pathname === base) return json({ id: 42 });

    if (method === "GET")
      return json({
        inbox_id: 9,
        meta: {
          channel: "Channel::Api",
          sender: { id: 7 },
          assignee: noted && kind === "assigned" ? { id: 5 } : undefined,
        },
        status: "open",
        labels: requests.some((r) => r.url.pathname.endsWith("/labels"))
          ? ["existing", "alert-probes", "severity-critical"]
          : ["existing"],
        first_reply_created_at: kind === "unknown" ? undefined : kind === "replied" ? 123 : 0,
      });
    if (url.pathname.endsWith("/messages") && JSON.parse(body).private) noted = true;
    return json({});
  });
  expect(await Promise.all([send(kind, "1"), send(kind, "1")])).toEqual([202, 202]);
  expect(await send(kind, "2")).toBe(202);
  expect(await send(kind, "3", "resolved")).toBe(202);
  await vi.waitFor(async () => {
    const count = await runInDurableObject(
      env.ROUTER.getByName(`alert:probes:${kind}`),
      (_, state) => state.storage.sql.exec("SELECT count(*) AS pending FROM alerts WHERE done IS NULL").one().pending,
    );
    expect(count).toBe(0);
  });
  const posts = requests.filter((r) => r.method === "POST");
  expect(posts.filter((r) => r.url.pathname === base)).toHaveLength(1);
  expect(posts.map((r) => JSON.parse(r.body))).toEqual([
    expect.objectContaining({
      contact_id: 7,
      inbox_id: 9,
      source_id: "monitor",
      message: expect.objectContaining({ message_type: "incoming" }),
    }),
    { labels: ["existing", "alert-probes", "severity-critical"] },
    expect.objectContaining({ message_type: "incoming" }),
    expect.objectContaining({ private: true }),
    ...(kind === "free" ? [{ status: "resolved" }] : []),
  ]);
});

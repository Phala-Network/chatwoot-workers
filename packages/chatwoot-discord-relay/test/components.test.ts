import { ComponentType } from "discord-api-types/v10";
import { describe, expect, it } from "vitest";
import { assigneeMenu, panel, ticketCard } from "../src/commands/components.ts";

type Menu = { custom_id: string; placeholder?: string; options: Array<{ value: string; default?: boolean }> };
type Row = { type: number; components: Menu[] };

/** The panel's menu `customId`. */
function panelSelect(components: unknown, customId: string): Menu | undefined {
  const [card] = components as [{ components: Row[] }];
  return card.components.flatMap((part) => part.components ?? []).find((item) => item.custom_id === customId);
}

/** The options of the panel's menu `customId`. */
function panelMenu(components: unknown, customId: string): Menu["options"] {
  return panelSelect(components, customId)?.options ?? [];
}

const agents = Array.from({ length: 30 }, (_, index) => ({ id: index + 1, name: `Agent ${index + 1}` }));

describe("ticket menus", () => {
  it("keep the current assignee in a menu of more agents than it holds", () => {
    const [row] = assigneeMenu(agents, 29);
    const menu = row?.type === ComponentType.ActionRow ? row.components[0] : undefined;
    const options = menu?.type === ComponentType.StringSelect ? menu.options : [];
    expect(options).toHaveLength(25);
    expect(options.slice(0, 2)).toEqual([
      expect.objectContaining({ value: ":none" }),
      expect.objectContaining({ value: "29", default: true }),
    ]);
    const card = panel("### Acme #1", { assigneeId: 29, labels: [], status: "open" }, agents, []);
    expect(panelMenu(card, "panel:assignee").find((option) => option.default)?.value).toBe("29");
  });

  it("offer every label a menu can hold, a label called none included, and leave longer ones to /label", () => {
    const long = "l".repeat(101);
    const card = panel("### Acme #1", { assigneeId: null, labels: ["none"], status: "open" }, [], ["billing", long]);
    expect(panelMenu(card, "panel:labels").map((option) => `${option.value}${option.default ? "*" : ""}`)).toEqual([
      ":none",
      "none*",
      "billing",
    ]);
  });

  it("name a current label too long for the menu instead of showing it as no label", () => {
    const long = "l".repeat(101);
    const card = panel("### Acme #1", { assigneeId: null, labels: [long], status: "open" }, [], []);
    const menu = panelSelect(card, "panel:labels");
    expect(menu?.placeholder).toMatch(/^🏷️ l+… \(in Chatwoot\)$/);
    expect(menu?.options.some((option) => option.default)).toBe(false);
  });

  it("shows how long the customer has waited and when a snooze ends, as times the client keeps current", () => {
    const overview = (waitingSince: number | null, snoozedUntil: number | null = null) => {
      const [card] = ticketCard({
        title: "Acme #1",
        customer: "Jane",
        details: ["Email"],
        url: "https://chatwoot.example.com/app/accounts/3/conversations/1",
        status: snoozedUntil ? "snoozed" : "open",
        assignee: null,
        labels: [],
        waitingSince,
        snoozedUntil,
        note: null,
      });
      const summary = card?.type === ComponentType.Container ? card.components[0] : undefined;
      return summary?.type === ComponentType.TextDisplay ? summary.content : "";
    };
    expect(overview(1790000000).endsWith("🟢 **Open** · 👉 Unassigned · ⏳ Asked <t:1790000000:R>")).toBe(true);
    expect(overview(null)).not.toContain("⏳");
    expect(overview(null, 1790000000).endsWith("😴 **Snoozed** · ⏰ Wakes <t:1790000000:R> · 👉 Unassigned")).toBe(
      true,
    );
  });

  it("bound a card's overview, however long the names and many the labels", () => {
    const labels = Array.from({ length: 40 }, (_, index) => `${index}`.padEnd(100, "x"));
    const [card] = ticketCard({
      title: "Acme #1",
      customer: "z".repeat(300),
      details: ["Email", "w".repeat(300)],
      url: "https://chatwoot.example.com/app/accounts/3/conversations/1",
      status: "open",
      assignee: "y".repeat(300),
      labels,
      waitingSince: null,
      snoozedUntil: null,
      note: "n".repeat(5000),
    });
    const note = card?.type === ComponentType.Container ? card.components[1] : undefined;
    expect(note?.type === ComponentType.TextDisplay && note.content.length).toBe(2000);
    const summary = card?.type === ComponentType.Container ? card.components[0] : undefined;
    const content = summary?.type === ComponentType.TextDisplay ? summary.content : "";
    expect(content.length).toBeLessThan(800);
    expect(content.endsWith(" · +35")).toBe(true);
  });
});
it("offers one-click resolution without a note only on eligible cards", () => {
  const card = (trigger: string) =>
    ticketCard(
      {
        title: "Acme #1",
        customer: "Jane",
        details: [],
        url: "https://example.org",
        status: "open",
        assignee: null,
        labels: ["technical"],
        waitingSince: null,
        snoozedUntil: null,
        note: null,
      },
      undefined,
      trigger,
    );
  expect(panelSelect(card("technical"), "ticket:resolve-without-note")).toBeDefined();
  expect(panelSelect(card("billing"), "ticket:resolve-without-note")).toBeUndefined();
});

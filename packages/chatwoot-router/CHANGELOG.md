# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Optional signed generic monitoring alerts with incident threads and guarded recovery (#137).

## [0.13.0] - 2026-11-03

### Added

- Optional `routing.fallbackOwners` maps each routed account to one of its owner routes. Unclear or low-confidence
  owners use the fallback on tickets going to people and snoozed kinds (after snoozing). Safe handoffs of bot-held
  tickets also assign the fallback, including empty input, reply/turn uncertainty, missing canned responses,
  processing failures, unavailable chosen agents, and disconnected inboxes. Fallbacks are validated against the
  account's agents; public human replies and existing owners are preserved. Resolved kinds and tickets still
  waiting for a request are unchanged. Accounts without a fallback keep the existing behavior.

## [0.12.0] - 2026-10-24

### Changed

- Snoozed kinds keep their confident owner and use the same topic-label rules as routed tickets. After the canned
  reply and before-handoff hook, snooze before assigning so Chatwoot does not mark the customer as waiting for a
  human. Resolved kinds still set the ticket aside without assigning an owner. Configuration is backward compatible.
- A snoozed kind with a canned response snoozes only after this routing attempt sends and confirms its reply.
  When the once-per-ticket guard finds an earlier reply, route to the confident owner or hand off so an unanswered
  follow-up stays open for people. Snoozed kinds without a canned response and resolved kinds keep their status behavior.

## [0.11.0] - 2026-10-22

### Added

- Optional `routing.identifiedOnlyInboxes` lists instance-wide inbox ids whose contacts must have an identifier.
  An explicit null or empty identifier is labeled `spam` and resolved without Jev, a reply, or an owner assignment,
  including after a customer reopens the ticket. The usual before-handoff hook and bot release still run.
  Missing/malformed identity data routes normally; conversation fetch failures retain the existing retry.
  Unset or empty, routing is unchanged.

## [0.10.0] - 2026-10-19

### Added

- An optional `routing.noRequest` replaces Jev's criterion for a ticket with no request yet, which waits for the
  customer to say more. A deployment can keep only greetings waiting, so a test that describes a problem is routed.
  Unset, the criterion is unchanged.

## [0.9.0] - 2026-10-18

### Added

- An optional signed `routing.beforeHandoff` hook lets a dependent service write context to Chatwoot before the router
  ends a pending bot turn. The hook is idempotent per conversation turn; failures leave the ticket pending for retry.

## [0.8.0] - 2026-10-08

### Changed

- Jev sees the contact's email domain on every channel (`Contact email domain: example.net`), not only an email's
  sender domain: a widget visitor who gives an address at a reserved test domain, as scripted probes do, is told
  from a person, so the spam kind can end the ticket. The address and name stay redacted.

## [0.7.0] - 2026-10-07

### Changed

- Jev sees an email's sender domain (`Email sender domain: mg1.substack.com`) before the customer's text, never the
  address or name: a newsletter or notification sent through a mailing service is told from a person, so the spam
  kind can end it. Other identifiers are redacted as before.

### Fixed

- A ticket with no request yet waits for the customer to say more for 30 minutes at most, then the sweep routes it on
  like any other ticket. An email that asked for nothing (a newsletter Jev did not call spam) stayed pending, with no
  post and no owner, until someone noticed it.

## [0.6.0] - 2026-10-05

### Added

- `routing.kinds.<id>.<name>.label` (default `true`): `false` handles the kind without giving the ticket its label,
  for a kind that is not a kind of ticket, such as a thank-you that is only resolved.

## [0.5.2] - 2026-10-05

### Fixed

- Clear a request's timeout once its response has been read. The pending `AbortSignal.timeout` timer kept a
  Durable Object invocation open until it fired, so most alarms were billed and reported at about 60 seconds.

## [0.5.1] - 2026-10-05

### Fixed

- Route on a customer's message as it arrives. Chatwoot's message webhook describes a contact without a `type`
  (`Contact#webhook_data`; users and bots have one), and the router required `type: "contact"`, so it ignored
  every customer message and a new ticket waited for the five-minute sweep.

## [0.5.0] - 2026-10-05

### Fixed

- Route a resolved ticket that a customer message reopens. Chatwoot reopens it as pending in a bot inbox and keeps
  its assignee, and the router left every pending ticket with a person assignee alone, so such a ticket stayed
  pending: off people's open view and never handed back. Its turn is now routed with its owner kept: a kind with a
  status still ends it (a thanks-only message can be resolved), and anything else, a greeting included, goes back
  to the owner as open. Only another bot's pending tickets are left alone.

## [0.4.0] - 2026-10-04

### Changed

- Route each conversation in a Durable Object of its own, named `<account>:<conversation>`; one sweeper object
  pages the accounts and hands each conversation to its object. This replaces 0.3.0's `Coordinator` class and
  bounded RPC machinery; a slow Jev or Chatwoot request still delays only its own conversation.

### Upgrade

- Declare only the `Router` Durable Object (remove `Coordinator`).

## [0.3.0] - 2026-10-03

### Fixed

- End a kind's turn with resolved/snoozed only after its canned reply is confirmed to exist in Chatwoot. Failed,
  unknown or malformed creation outcomes, incomplete history, and attempts without visible replies hand off to
  people without sending again. A reply seen as failed/deleted in the final fresh read also hands off.
- Recognize historical public outgoing messages from the account's exact brand bot, including the former relay's
  replies, without moving reply ledgers. Preserve the durable attempt/observed guard across turns and upgrades.
- Disconnecting an inbox hands its pending brand-bot leftovers to people with native bot `status=open`. The sweep
  reads pending/open account conversations, including old disconnected inboxes, and retries failed handoffs.
- Release the brand bot immediately after a kind's resolved/snoozed status using its standard unassignment API;
  durable retries finish failed releases. Preserve status, turn boundaries and other owners. The open sweep heals
  Chatwoot webhook-failure fallbacks without scanning resolved/snoozed history.

### Changed

- Partition routing by account and conversation, with a separate paged `Coordinator`. Each conversation owns its
  queue, decisions and reply/turn guards; slow conversations no longer occupy another conversation's executor.
- Bound webhook admission and sweep child RPC waits. Persist scan progress independently of failed child
  deliveries, so retries retain unavailable targets while later pages and healthy conversations continue.
- Reuse message pages only within one fresh phase, combine independent read-only preparation, and scope cached
  decisions to actual redacted input and routing configuration/model. Preserve fresh side-effect checks and the
  existing bounded history reads and 45-request budget; inbox-bot ownership is read fresh instead of cached.

### Upgrade

- This minor release changes deployment bindings. Export and declare SQLite `Router` and `Coordinator`, bound as
  `ROUTER` and `COORDINATOR`, and keep the five-minute reconciliation trigger. Conversation Router identities are
  now `<account>:<conversation>`; account for any existing global Router guards before enabling
  new owners. Keep Worker identities, namespaces/storage and immutable configuration keys.
- Deploy chatwoot-discord-relay 0.31.0 first, completing its separately authorized
  [partition adoption](https://github.com/Phala-Network/chatwoot-workers/blob/main/packages/chatwoot-discord-relay/docs/adoption.md)
  when upgrading an existing Hub. Verify the sole routing owner before connecting bots one account at a time;
  health checks and webhook acknowledgements do not establish successful routing or channel delivery.
- To stop routing, disconnect bots but retain credentials and keep this router running until pending/open account
  passes and durable ending retries clear all brand-bot ownership. Verify resolved/snoozed endings too, preserving
  human and other-bot owners. Only then stop ingress, cron, queued alarms and in-flight work.
- Preserve permanent reply attempts, observed/deleted-reply records, unknown guards and turn boundaries. Empty
  history cannot reconstruct lost guards or justify another send. The legacy relay's reply ledger is independent;
  restoring old code/configuration does not transfer Router-only replies or unknown attempts. Once new effects
  exist, use forward repair in the current namespaces; direct version rollback to relay 0.27 is not a safe handover
  and Cloudflare rollback cannot cross Durable Object class/lifecycle changes.

## [0.2.0] - 2026-10-03

### Changed

- The router is each routed inbox's Chatwoot agent bot (the account's brand bot). It works on `pending` conversations:
  it decides on the customer's first three messages of the bot's turn, adds the topic and kind labels, sends the kind's
  canned reply as the bot, and ends the turn with the kind's status, the owner's assignment, or a handoff to people.
  A person who takes, replies to, or reopens the ticket owns it; a resolved conversation the customer reopens comes
  back to the bot and is decided on its new messages (a snoozed one reopens for people). After three failed attempts,
  or when the kind's canned response does not exist, it hands the ticket to people. See "How it works" in the README.
- Replaces the `routing_*` conversation attributes, `startAfterConversationId`, the account webhook, `reconcile` (the
  sweep lists every `pending` conversation), and `routing.snoozeUnclear`: a greeting stays with the bot until the
  customer asks something or has sent three messages with text, then goes to people.

### Added

- `routing.endpoint`: the URL of TypeSafe's System One API (default `https://api.typesafe.ai/v1/systemone`), for
  example a proxy or gateway.

### Upgrade

- Deploy chatwoot-discord-relay 0.30.0 first. Raise `subrequestBudget` to at least 45 (was 20), remove `reconcile`
  and `routing.snoozeUnclear`, add `routing.botIds`, and replace `CHATWOOT_WEBHOOK_SECRETS` and
  `CHATWOOT_BOT_TOKENS` with `CHATWOOT_AGENT_BOT_SECRETS` and `CHATWOOT_AGENT_BOT_TOKENS`. Then set each bot's webhook
  URL to `/chatwoot/agent-bot` and connect it to the routed inboxes, one account at a time; existing `pending`
  conversations become the bot's. Roll back by disconnecting the bots ([Upgrade and rollback](https://github.com/Phala-Network/chatwoot-workers/blob/main/packages/chatwoot-router/README.md#upgrade-and-rollback)).

## [0.1.0] - 2026-10-02

### Added

- First release: the TypeSafe Jev routing of chatwoot-discord-relay 0.28.0 as its own Cloudflare Worker. A new ticket
  gets its owner, its topic label, and its kind (with a canned response and a status, if the kind has them), once per
  version of its first three customer messages; people own the ticket after that. See "How it works" in the README.
- Signed per-account Chatwoot webhooks and a five-minute sweep; per-account `startAfterConversationId` for a cutover.
- Coordination with chatwoot-discord-relay through the conversation attributes `routing_seen`, `routing_handled`, and
  `routing_kind`.
- The `chatwoot-router-store-config` command and `chatwoot-router/stored-config`, for a configuration in KV.

[Unreleased]: https://github.com/Phala-Network/chatwoot-workers/compare/chatwoot-router@0.13.0...HEAD
[0.13.0]: https://github.com/Phala-Network/chatwoot-workers/compare/chatwoot-router@0.12.0...chatwoot-router@0.13.0
[0.12.0]: https://github.com/Phala-Network/chatwoot-workers/compare/chatwoot-router@0.11.0...chatwoot-router@0.12.0
[0.11.0]: https://github.com/Phala-Network/chatwoot-workers/compare/chatwoot-router@0.10.0...chatwoot-router@0.11.0
[0.10.0]: https://github.com/Phala-Network/chatwoot-workers/compare/chatwoot-router@0.9.0...chatwoot-router@0.10.0
[0.9.0]: https://github.com/Phala-Network/chatwoot-workers/compare/chatwoot-router@0.8.0...chatwoot-router@0.9.0
[0.8.0]: https://github.com/Phala-Network/chatwoot-workers/compare/chatwoot-router@0.7.0...chatwoot-router@0.8.0
[0.6.0]: https://github.com/Phala-Network/chatwoot-workers/compare/chatwoot-router@0.5.2...chatwoot-router@0.6.0
[0.5.2]: https://github.com/Phala-Network/chatwoot-workers/compare/chatwoot-router@0.5.1...chatwoot-router@0.5.2
[0.5.1]: https://github.com/Phala-Network/chatwoot-workers/compare/chatwoot-router@0.5.0...chatwoot-router@0.5.1
[0.5.0]: https://github.com/Phala-Network/chatwoot-workers/compare/chatwoot-router@0.4.0...chatwoot-router@0.5.0
[0.4.0]: https://github.com/Phala-Network/chatwoot-workers/compare/chatwoot-router@0.3.0...chatwoot-router@0.4.0
[0.3.0]: https://github.com/Phala-Network/chatwoot-workers/compare/chatwoot-router@0.2.0...chatwoot-router@0.3.0
[0.2.0]: https://github.com/Phala-Network/chatwoot-workers/compare/chatwoot-router@0.1.0...chatwoot-router@0.2.0
[0.1.0]: https://github.com/Phala-Network/chatwoot-workers/releases/tag/chatwoot-router@0.1.0

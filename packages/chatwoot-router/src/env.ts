import type { ConfigEnv } from "../../../shared/settings.ts";
import type { Router } from "./router.ts";

export interface Env extends ConfigEnv {
  ROUTER: DurableObjectNamespace<Router>;
  ALERT_SOURCES?: string;
  CHATWOOT_TOKEN: string;
  CHATWOOT_AGENT_BOT_SECRETS: string;
  TYPESAFE_API_KEY: string;
  CHATWOOT_AGENT_BOT_TOKENS: string;
  BEFORE_HANDOFF_SECRET?: string;
}

// The server's admin pages (/admin: settings, their changelog, users, API
// keys, sign-in) and the layout they share. The rest of the app imports admin
// through this file. Each admin's agent is agents/person/.

export { ADMIN_PAGES, adminGate, isAdminPath } from "./layout.ts";
export { adminRoutes } from "./routes.ts";
export { aboutOf, aboutRead } from "./about.ts";
export { accessOrgRows, accessRows } from "./access.ts";
export { ACTIVE_DAYS, analytics, analyticsList, isSpan, SPANS } from "./analytics.ts";
export {
  agentsEmbeddedRows,
  agentsLlmModelsRows,
  agentsLlmOnRows,
  agentsLlmRows,
  agentsRows,
  agentsServiceRows,
  agentsVoiceRows,
} from "./agents.ts";
export { authRows, authSettingsRows } from "./auth.ts";
export { adminDocumentsRows, adminSitesRows } from "./documents.ts";
export { feedbackRows } from "./feedback.ts";
export { deployerNow, machineAuto } from "./deploy.ts";
export { changesRows } from "./changes.ts";
export { pageLlmUsage } from "./page-llm.ts";
export { adminsRows, peopleRows } from "./users.ts";

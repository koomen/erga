// Who is asking, and how they got here: the gate's caller and Erga's part around the gate (sign-in, agents' grants,
// the settings), in its two modes (mode.ts). The rest of the app imports identity through this file.

export { actingAdmin, needsSsoAccount, refusedAgent, sessionOf, signedOut, viewRequest } from "./admit.ts";
export { asking, SIGNED_OUT } from "./caller.ts";
export { gated } from "./mount.ts";
export { chooseSignIn, signedOutPage, signOut, ssoSignIn, SSO_PATH, startIssuerSignIn, startSignIn } from "./sign-in.ts";
export { devSignIn, usernameStep } from "./accounts.ts";
export { setupRoute, TOKEN_FIELD, tokenSteps } from "./setup.ts";
export {
  agentModeOf,
  allowsPrivateAgent,
  frontSignInDays,
  isAccessMode,
  isAlbMode,
  parseAgentMode,
  parsePrivateHost,
  parseRedirectList,
  pastedTokensOn,
  privateAgentOf,
  providersOf,
  type SignIn,
  signInOf,
  validRedirectUri,
} from "./mode.ts";
export { accountLookup, authOps, pendingForSkip, signInChoices, skipWarning } from "./settings.ts";
export { offered, RULE_ABOUT, RULE_ENDS, RULE_LABEL, ruleNow, usernameFacts, type UsernameFacts, whyNot } from "./usernames.ts";
export { DOMAIN_ERGA, DOMAIN_SIGN_OUT, domainPass, domainSignIn, domainVisitor } from "./domain-pass.ts";
export { authorize } from "./authorize.ts";
export { deviceDone } from "./device.ts";
export { tokensRoutes } from "./tokens-page.ts";
export { cookieName, cookies, setCookie } from "./cookies.ts";

export { type Grant, Grants, ScopeError } from "./grants.ts";
export { AuthError, type AuthOps, type AuthStatus, type AuthStorage, type ProvidersOn, type SignInStatus } from "./apps.ts";
export { type AppValues, type CheckState, type Provider, providerOf, PROVIDERS } from "./providers.ts";

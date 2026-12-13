// One refusal of every kind an operation can give (Refusal, server/operations/operation.ts), for the tests that hold
// each kind to its words. The record's type names every kind: a new one fails the typecheck here until it has its
// sample, and then each test that goes over the record checks it.

import { ConfigError, CredentialError, NotAllowed, NotFound } from "../../server/directory/index.ts";
import { AuthError } from "../../server/identity/index.ts";
import { OperationError, type Refusal } from "../../server/operations/index.ts";
import { DocumentBehind } from "../../server/platform.ts";

/** A refusal of each kind with `words` (a DocumentBehind's words are its own: `words` is the request it names). */
export const REFUSALS: { readonly [K in Refusal["_tag"]]: (words: string) => Extract<Refusal, { _tag: K }> } = {
  OperationError: (message) => new OperationError({ message, status: 409 }),
  NotAllowed: (message) => new NotAllowed({ message, offer: "request" }),
  NotFound: (message) => new NotFound({ message }),
  ConfigError: (message) => new ConfigError({ message }),
  CredentialError: (message) => new CredentialError({ message }),
  AuthError: (message) => new AuthError({ message }),
  DocumentBehind: (request) => new DocumentBehind(request),
};

/** The kinds' names. */
export const REFUSAL_KINDS = Object.keys(REFUSALS) as Refusal["_tag"][];

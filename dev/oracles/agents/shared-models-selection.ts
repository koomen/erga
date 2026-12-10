// Oracle for shared/models.ts (`agents.shared-models.selection`): which models a person can use with which keys and
// settings, which one their agent is on, which ones a document's author may choose, and what the provider is asked
// when an agent runs on a model it was offered: that model, at its own provider, with the key that opened it.
// Imported by dev/oracles/agents/agents-run-models.oracle.test.ts.
//
// Survivors: none. All 114 faults that gaps.ts plants in shared/models.ts are caught.

import { Arbitrary, Effect, Redacted, Schema } from "effect";
import { LanguageModel, Prompt } from "effect/ai";
import { type AgentConfig, languageModel } from "../../../agents/models.ts";
import { CREDENTIALS } from "../../../server/directory/index.ts";
import {
  DEFAULT_MODEL,
  DEFAULT_PAGE_LLM_MODEL,
  fitModel,
  isModelChoice,
  MODELS,
  MODELS_OFF_AT_FIRST,
  type ModelChoice,
  PROVIDER_LABEL,
  PROVIDERS,
  type Provider,
  pageLlmChoices,
  usableModels,
} from "../../../shared/models.ts";
import { defineOracle, differs, type Observation, pass, type Verdict, violation } from "../index.ts";

const LAW = "AGENTS-MODELS-SEL-01";

const ProviderSubset = Schema.Array(Schema.Literals([...PROVIDERS])).check(Schema.isMaxLength(4));
const ChoiceSchema = Schema.Literals(Object.keys(MODELS) as [ModelChoice, ...ModelChoice[]]);

const KeySetupPlanSchema = Schema.Struct({
  own: ProviderSubset,
  server: ProviderSubset,
  mode: Schema.Literals(["server", "own"]),
  off: Schema.Array(ChoiceSchema).check(Schema.isMaxLength(5)),
  wanted: Schema.NullOr(ChoiceSchema),
  pageOn: Schema.Array(ChoiceSchema).check(Schema.isMaxLength(5)),
});

type KeySetupPlan = typeof KeySetupPlanSchema.Type;

function modelExpected(p: KeySetupPlan) {
  const allChoices = Object.keys(MODELS) as ModelChoice[];
  const ownSet = new Set<Provider>(p.own);
  const srvSet = new Set<Provider>(p.server);
  const offSet = new Set<string>(p.off);
  const onSet = new Set<string>(p.pageOn);

  const usableList = allChoices.flatMap((choice): { choice: ModelChoice; provider: Provider; key: "own" | "server" }[] => {
    const info = MODELS[choice];
    if (ownSet.has(info.provider)) return [{ choice, provider: info.provider, key: "own" as const }];
    if (p.mode === "server" && srvSet.has(info.provider) && !offSet.has(choice)) {
      return [{ choice, provider: info.provider, key: "server" as const }];
    }
    return [];
  });
  const names = usableList.map((u) => u.choice);
  const fitted = p.wanted && names.includes(p.wanted) ? p.wanted : names.includes(DEFAULT_MODEL) ? DEFAULT_MODEL : (names[0] ?? null);
  const pageChoices = allChoices.filter((m) => p.mode === "server" && srvSet.has(MODELS[m].provider) && onSet.has(m));
  return { usableList, fitted, pageChoices };
}

/** What a provider is asked when an agent runs on a model: at which host, with which keys, for which model, fast or not. */
interface Sent {
  host: string;
  keys: string[];
  model: string;
  fast: boolean;
}

/** A model the person is offered, as they see it (its name, under its provider's name), and what running it sends. */
interface Offered {
  choice: ModelChoice;
  label: string;
  provider: Provider;
  group: string;
  key: "own" | "server";
  sent: Sent | null;
}

interface Seen {
  usableList: { choice: ModelChoice; provider: Provider; key: "own" | "server" }[];
  fitted: ModelChoice | null;
  pageChoices: ModelChoice[];
  offered: Offered[];
  offAtFirst: string[];
  defaultsAreModels: boolean;
}

/** The key the plan gives `whose` for a provider: it says whose it is and which provider's, so a request shows both. */
const keyOf = (whose: "own" | "server", provider: string) => `${whose}-key-${provider}`;
const keysOf = (whose: "own" | "server", providers: readonly Provider[]) =>
  Object.fromEntries(providers.map((q) => [q, Redacted.make(keyOf(whose, q))]));

/** Runs an agent's one request on each model offered, with the providers answering "no", and gives what each was asked. */
async function sentFor(cfg: AgentConfig, choices: readonly ModelChoice[]): Promise<(Sent | null)[]> {
  let sent: Sent | null = null;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = await request.text();
    const said = JSON.parse(body) as { model?: string; speed?: string; service_tier?: string };
    const whole = `${request.url} ${JSON.stringify([...request.headers])} ${body}`;
    sent = {
      host: new URL(request.url).host,
      keys: [...new Set(whole.match(/(?:own|server)-key-[a-z]*/g) ?? [])],
      model: said.model ?? "",
      fast: said.speed == "fast" || said.service_tier == "fast",
    };
    return new Response(JSON.stringify({ error: { type: "authentication_error", message: "No." } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  try {
    const all: (Sent | null)[] = [];
    for (const choice of choices) {
      sent = null;
      await Effect.runPromise(
        LanguageModel.generateText({ prompt: Prompt.make([{ role: "user", content: [{ type: "text", text: "Hi" }] }]) }).pipe(
          Effect.provide(languageModel(cfg, choice)),
          Effect.result
        )
      );
      all.push(sent);
    }
    return all;
  } finally {
    globalThis.fetch = realFetch;
  }
}

/** A name that says the model is its provider's fast mode, at two times the price: the name is all a person sees of it. */
const saysFast = (label: string) => / fast$/.test(label);

/** What holds of every setup, whatever the list of models says: the first rule broken, or null. */
function broken(p: KeySetupPlan, seen: Seen): string | null {
  // A key for every provider, with no model turned off, opens the whole list, in the list's order.
  const open = (q: Provider) => p.own.includes(q) || (p.mode == "server" && p.server.includes(q) && p.off.length == 0);
  const names = seen.offered.map((u) => u.choice);
  if (PROVIDERS.every(open) && JSON.stringify(names) != JSON.stringify(Object.keys(MODELS)))
    return `a key for every provider opens ${JSON.stringify(names)}, not the whole list`;
  if (!seen.defaultsAreModels) return "a default model (the agents', the documents') is not a model of the list";
  const labels = new Set<string>();
  const groups = new Map<string, Provider>();
  const asked = new Set<string>();
  for (const u of seen.offered) {
    // The picker shows each model under a name of its own, in its provider's group, which has a name of its own too.
    if (!u.label || labels.has(u.label)) return `${u.choice} has no name of its own: ${JSON.stringify(u.label)}`;
    labels.add(u.label);
    if (!u.group || (groups.get(u.group) ?? u.provider) != u.provider)
      return `${u.choice}'s provider ${u.provider} has no name of its own: ${JSON.stringify(u.group)}`;
    groups.set(u.group, u.provider);
    // A server key runs no fast mode until an admin turns it on, but the default model's own.
    if (seen.offAtFirst.includes(u.choice) != (saysFast(u.label) && u.choice != DEFAULT_MODEL))
      return `${u.choice} (${u.label}) is ${seen.offAtFirst.includes(u.choice) ? "" : "not "}off for server keys at first`;
    // The agent runs on the model offered: at its provider (the host that a pasted key is checked with), with the
    // key that opened it and no other, as a model of its own, and in the fast mode exactly when its name says so.
    if (!u.sent) return `${u.choice} is offered, but running it asks no provider`;
    const host = new URL(CREDENTIALS[u.provider].ask("").url).host;
    if (u.sent.host != host) return `${u.choice} runs at ${u.sent.host}, not at ${u.provider}'s ${host}`;
    if (JSON.stringify(u.sent.keys) != JSON.stringify([keyOf(u.key, u.provider)]))
      return `${u.choice} runs with ${JSON.stringify(u.sent.keys)}, not with ${keyOf(u.key, u.provider)} alone`;
    const what = `${u.sent.host} ${u.sent.model} ${u.sent.fast}`;
    if (!u.sent.model || asked.has(what)) return `${u.choice} runs as no model of its own: ${JSON.stringify(what)}`;
    asked.add(what);
    if (u.sent.fast != saysFast(u.label)) return `${u.choice} (${u.label}) runs ${u.sent.fast ? "in" : "out of"} the fast mode`;
  }
  return null;
}

const resultOf = (trace: readonly Observation[]) => trace.find((o) => o.checkpoint === "result")?.value as Seen;
/** The trace with its result changed: for the calibrations. */
function withResult(trace: Observation[], change: (seen: Seen) => Seen): Observation[] {
  return trace.map((o) => (o.checkpoint === "result" ? { checkpoint: "result", value: change(o.value as Seen) } : o));
}

defineOracle<KeySetupPlan>({
  id: "agents.shared-models.selection",
  owns: ["shared/models.ts"],
  law: {
    id: LAW,
    statement:
      "usableModels gives own keys precedence over server/off/mode, fitModel picks wanted > DEFAULT_MODEL > first usable > null, and pageLlmChoices requires server mode + server key + explicit allowlist (ignoring off and own keys). A key for every provider opens the whole list in its order; each model offered has a name of its own under its provider's name; the models off for server keys at first are the ones named fast, but the default; and an agent run on a model offered asks that model's provider (the host a pasted key is checked with) with the key that opened it and no other, for a model of its own, in the fast mode exactly when the name says fast.",
    authority: "shared/models.ts, agents/models.ts (`languageModel`, `keyFor`) and tests/unit/agents/model-keys.test.ts",
  },
  arbitrary: Arbitrary.schema(KeySetupPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "own-overrides-mode-and-off",
        enters: ["own-wins", "wanted-kept"],
        build: () => ({
          own: ["anthropic"],
          server: ["openai"],
          mode: "own",
          off: ["opus", "opus-fast"],
          wanted: "opus",
          pageOn: ["haiku"],
        }),
      },
      {
        name: "server-falls-back-to-default",
        enters: ["fallback-default", "page-choices"],
        build: () => ({
          own: [],
          server: ["anthropic"],
          mode: "server",
          off: ["haiku"],
          wanted: "gpt-6-luna",
          pageOn: ["haiku", "sonnet"],
        }),
      },
      {
        name: "server-falls-back-to-first",
        enters: ["fallback-first"],
        build: () => ({
          own: [],
          server: ["google"],
          mode: "server",
          off: [],
          wanted: "opus",
          pageOn: ["gemini-4-neon"],
        }),
      },
      {
        name: "no-keys-returns-null",
        enters: ["none-usable"],
        build: () => ({ own: [], server: [], mode: "server", off: [], wanted: "opus", pageOn: ["haiku"] }),
      },
      {
        // A person who brings a key for every provider has every model, whatever the admin chose for server keys.
        name: "own-key-for-every-provider",
        enters: ["whole-list", "own-wins", "fallback-default"],
        build: () => ({
          own: [...PROVIDERS],
          server: [],
          mode: "own",
          off: [...MODELS_OFF_AT_FIRST],
          wanted: null,
          pageOn: [DEFAULT_PAGE_LLM_MODEL],
        }),
      },
      {
        // A new server with a key for every provider: a person with no key has every model but the ones off at first.
        name: "server-keys-as-first-set",
        enters: ["servers-first-offer", "fallback-default", "page-choices"],
        build: () => ({
          own: [],
          server: [...PROVIDERS],
          mode: "server",
          off: [...MODELS_OFF_AT_FIRST],
          wanted: MODELS_OFF_AT_FIRST[0] ?? null,
          pageOn: [DEFAULT_PAGE_LLM_MODEL],
        }),
      },
    ],
  },
  states: [
    "own-wins",
    "wanted-kept",
    "fallback-default",
    "fallback-first",
    "none-usable",
    "page-choices",
    "whole-list",
    "servers-first-offer",
  ],
  model: modelExpected,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (p, observe) => {
        const list = usableModels(p);
        const fitted = fitModel(p, p.wanted);
        const pageChoices = pageLlmChoices(p, p.pageOn);
        const cfg: AgentConfig = {
          own: keysOf("own", p.own),
          server: keysOf("server", p.server),
          mode: p.mode,
          off: p.off,
          model: DEFAULT_MODEL,
          effort: "medium",
        };
        const sent = await sentFor(
          cfg,
          list.map((u) => u.choice)
        );
        const offered: Offered[] = list.map((u, i) => ({ ...u, group: PROVIDER_LABEL[u.provider], sent: sent[i] ?? null }));

        if (list.some((u) => u.key === "own")) observe("reach", "own-wins");
        if (p.wanted && fitted === p.wanted) observe("reach", "wanted-kept");
        else if (fitted === DEFAULT_MODEL) observe("reach", "fallback-default");
        else if (fitted !== null) observe("reach", "fallback-first");
        else observe("reach", "none-usable");
        if (pageChoices.length > 0) observe("reach", "page-choices");
        if (list.length == Object.keys(MODELS).length) observe("reach", "whole-list");
        const firstSet = p.mode == "server" && p.own.length == 0 && MODELS_OFF_AT_FIRST.every((m) => p.off.includes(m));
        if (firstSet && PROVIDERS.every((q) => p.server.includes(q))) observe("reach", "servers-first-offer");

        const seen: Seen = {
          usableList: list.map((u) => ({ choice: u.choice, provider: u.provider, key: u.key })),
          fitted,
          pageChoices,
          offered,
          offAtFirst: [...MODELS_OFF_AT_FIRST],
          defaultsAreModels: isModelChoice(DEFAULT_MODEL) && isModelChoice(DEFAULT_PAGE_LLM_MODEL) && !isModelChoice("no-such-model"),
        };
        observe("result", seen);
      },
    },
  ],
  check: (p, trace, exp): Verdict => {
    const seen = resultOf(trace);
    const why = broken(p, seen);
    if (why) return violation(LAW, "result", `shared/models offers or runs a model wrongly: ${why}`);
    return (
      differs(
        LAW,
        "result",
        { usableList: seen.usableList, fitted: seen.fitted, pageChoices: seen.pageChoices },
        exp,
        "shared/models selection differs from specification"
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "own-mode-leaks-page-choices",
      law: LAW,
      difference: "shared/models selection differs",
      history: "own-overrides-mode-and-off",
      corrupt: (trace) => withResult(trace, (seen) => ({ ...seen, pageChoices: ["haiku"] })),
    },
    {
      // A model that a person's own key opened, run with the server's key: the law must see whose key was sent.
      name: "own-model-runs-with-the-servers-key",
      law: LAW,
      difference: /runs with \["server-key-/,
      history: "own-key-for-every-provider",
      corrupt: (trace) =>
        withResult(trace, (seen) => ({
          ...seen,
          offered: seen.offered.map((u, i) => (i == 0 && u.sent ? { ...u, sent: { ...u.sent, keys: [keyOf("server", u.provider)] } } : u)),
        })),
    },
  ],
  determinism: true,
});

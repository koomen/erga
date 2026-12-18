// The steers waiting for their bridge's answer (agents/person/steers.ts, `Steers` and its `steerStep`): unconfirmed, a late `ok`
// or refusal, the limit on unconfirmed steers, a second steer of the same message, a bridge that drops or can't be sent to,
// and answers from another bridge.

import { expect, test } from "bun:test";
import { Steers } from "../../../agents/person/steers.ts";

const A = "pat\nbridge-a";
const B = "pat\nbridge-b";

/** A steer of message `id` to `bridge`, with how often `taken` ran, its late refusals, and whether it has its answer yet. */
function steer(steers: Steers, bridge: string, id: string, send = () => true) {
  const s = {
    taken: 0,
    refused: [] as string[],
    answered: false,
    answer: steers.wait(
      bridge,
      id,
      send,
      () => s.taken++,
      (reason) => s.refused.push(reason)
    ),
  };
  void s.answer.then(() => (s.answered = true));
  return s;
}

test("no answer in time is unconfirmed, not a refusal; the agent's late ok, at a long turn's end, records it once", async () => {
  // (Late time 1 ms: an unconfirmed steer has its own, longer wait for its bridge's answer.)
  const steers = new Steers(1, 1);
  const s = steer(steers, A, "m1");
  expect(await s.answer).toEqual({ ok: false, unconfirmed: true, reason: "the agent hasn't confirmed it yet" });
  await steer(steers, A, "m2").answer;
  expect(s.taken).toBe(0);
  steers.answer(B, "m1", { ok: true });
  expect(s.taken).toBe(0);
  steers.answer(A, "m1", { ok: true });
  steers.answer(A, "m1", { ok: true });
  expect(s.taken).toBe(1);
});

test("an unconfirmed steer refused late tells its pane once; the oldest unconfirmed, past the limit, is forgotten", async () => {
  const steers = new Steers(1, 1, 1_000);
  const s = steer(steers, A, "m1");
  await s.answer;
  steers.answer(A, "m1", { ok: false, unconfirmed: true });
  expect(s.refused).toEqual([]);
  steers.answer(A, "m1", { ok: false, reason: "no turn is running" });
  steers.answer(A, "m1", { ok: false, reason: "again" });
  steers.answer(A, "m1", { ok: true });
  expect([s.refused, s.taken]).toEqual([["no turn is running"], 0]);
  // (At most one unconfirmed, with no timer: a second unconfirmed steer forgets the first, whose late answer then finds
  // nothing, and its pane stays unconfirmed; the second still takes its late ok.)
  const quiet = new Steers(1, 1, 1);
  const q = steer(quiet, A, "m1");
  await q.answer;
  const q2 = steer(quiet, A, "m2");
  await q2.answer;
  quiet.answer(A, "m1", { ok: false, reason: "refused" });
  quiet.answer(A, "m1", { ok: true });
  expect([q.refused, q.taken]).toEqual([[], 0]);
  quiet.answer(A, "m2", { ok: true });
  expect(q2.taken).toBe(1);
});

test("a second steer of the same message replaces the first, and its answer counts once", async () => {
  const steers = new Steers(1_000, 1_000);
  const first = steer(steers, A, "m1");
  const second = steer(steers, A, "m1");
  expect(await first.answer).toEqual({ ok: false, reason: "steered again", unconfirmed: true });
  steers.answer(A, "m1", { ok: true });
  expect(await second.answer).toEqual({ ok: true });
  expect([first.taken, second.taken]).toEqual([0, 1]);
});

test("a dropped bridge settles only its own steers", async () => {
  const steers = new Steers(1_000, 1_000);
  const a = steer(steers, A, "m1");
  const b = steer(steers, B, "m1");
  steers.drop(B);
  expect(await b.answer).toMatchObject({ unconfirmed: true });
  expect(a.answered).toBe(false);
  steers.answer(A, "m1", { ok: false, reason: "no turn is running" });
  expect(await a.answer).toEqual({ ok: false, reason: "no turn is running" });
});

test("a steer that can't be sent is refused at once, and a late refusal ends its wait for an ok", async () => {
  const steers = new Steers(1_000, 1_000);
  const s = steer(steers, A, "m1", () => false);
  expect(await s.answer).toEqual({ ok: false, reason: "the agent is disconnected" });
  steers.answer(A, "m1", { ok: false, reason: "refused" });
  steers.answer(A, "m1", { ok: true });
  expect([s.taken, s.refused]).toEqual([0, []]);
});

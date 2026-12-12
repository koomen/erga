// A Promise-driven test waits for the Effect to actually start sleeping before it advances virtual time.
import { Clock, Duration, Effect } from "effect";
import { TestClock } from "effect/testing";
import { until } from "./until";

export const withTestTime = <A>(
  use: (time: { clock: Clock.Clock; sleeping: (ms: number) => Promise<void>; advance: (ms: number) => Promise<void> }) => Promise<A>
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const time = yield* TestClock.make();
        const waits: number[] = [];
        const clock = {
          ...time,
          sleep: (d: Duration.Duration) =>
            Effect.suspend(() => {
              waits.push(Duration.toMillis(d));
              return time.sleep(d);
            }),
        };
        const sleeping = async (ms: number) => {
          await until(() => waits.includes(ms));
          waits.splice(waits.indexOf(ms), 1);
        };
        return yield* Effect.promise(() => use({ clock, sleeping, advance: (ms) => Effect.runPromise(time.adjust(ms)) }));
      })
    )
  );

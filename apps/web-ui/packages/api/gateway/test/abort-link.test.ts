import assert from "node:assert/strict";
import { it } from "node:test";
import { composeAbortSignals } from "../src/client/abort-link.ts";
import { deadline, idleWatchdog, timeoutOf } from "../../../util/timeout/src/index.ts";

it("composeAbortSignals forwards first abort reason and stops listening after dispose", () => {
  const primary = new AbortController();
  const secondary = new AbortController();
  const composed = composeAbortSignals(primary.signal, secondary.signal);

  composed.dispose();
  primary.abort(new Error("late primary"));
  secondary.abort(new Error("late secondary"));
  assert.equal(composed.signal.aborted, false);

  const a = new AbortController();
  const b = new AbortController();
  const firstWins = composeAbortSignals(a.signal, b.signal);
  const reason = new Error("secondary won");
  b.abort(reason);
  a.abort(new Error("primary lost"));
  assert.equal(firstWins.signal.aborted, true);
  assert.equal(firstWins.signal.reason, reason);

  const already = new AbortController();
  const preReason = new Error("already aborted");
  already.abort(preReason);
  const immediate = composeAbortSignals(new AbortController().signal, already.signal);
  assert.equal(immediate.signal.aborted, true);
  assert.equal(immediate.signal.reason, preReason);
});

it("deadline and idleWatchdog detach upstream listeners on dispose while preserving timeoutOf semantics", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const upstream = new AbortController();
  const d = deadline(upstream.signal, 5_000, "test/timeout");
  d[Symbol.dispose]();
  upstream.abort(new Error("later upstream abort"));
  assert.equal(d.signal.aborted, false);

  const upstream2 = new AbortController();
  const d2 = deadline(upstream2.signal, 1_000, "test/timeout");
  t.mock.timers.tick(1_000);
  assert.equal(d2.signal.aborted, true);
  assert.equal(timeoutOf(d2.signal, "test/timeout")?.code, "test/timeout");
  d2[Symbol.dispose]();

  const upstream3 = new AbortController();
  const w = idleWatchdog(upstream3.signal, 2_000, "test/idle");
  w[Symbol.dispose]();
  upstream3.abort(new Error("later watchdog upstream abort"));
  assert.equal(w.signal.aborted, false);
});

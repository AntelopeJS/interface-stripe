import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as stripe from "../index.ts";

/** Builds the partial Stripe object a test needs. */
function fake<T extends Record<string, unknown>>(
  partial: T,
): Extract<T, never> {
  // SAFETY: each test sets every field the code under test reads.
  return partial as Extract<T, never>;
}

const client = {
  paymentIntents: {
    create: async (params: { metadata?: Record<string, string> }) => ({
      id: "pi_new",
      metadata: params.metadata,
    }),
    retrieve: async (id: string) => ({
      id,
      status: "processing",
      metadata: {},
    }),
  },
};
stripe.internal.SetClient(fake({ id: "client", ...client }));

void describe("payment contract", () => {
  void it("InitializePayment stores the id as metadata.payload", async () => {
    const intent = await stripe.InitializePayment("order_1", {
      amount: 100,
      currency: "usd",
      metadata: { keep: "me" },
    });
    assert.deepEqual(intent.metadata, { keep: "me", payload: "order_1" });
  });

  void it("WaitForPayment settles on the succeeded intent change", async () => {
    const waiting = stripe.WaitForPayment("pi_wait");
    await new Promise((resolve) => setImmediate(resolve));
    const done = fake({
      id: "pi_wait",
      status: "succeeded",
      metadata: {},
    });
    stripe.internal.intentChanges.emit(done, { local: true });
    assert.equal(await waiting, done);
  });

  void it("WaitForPayment rejects with the cancellation reason", async () => {
    const waiting = stripe.WaitForPayment("pi_cancel");
    await new Promise((resolve) => setImmediate(resolve));
    stripe.internal.intentChanges.emit(
      fake({
        id: "pi_cancel",
        status: "canceled",
        cancellation_reason: "abandoned",
        metadata: {},
      }),
      { local: false },
    );
    await assert.rejects(waiting, (reason) => reason === "abandoned");
  });

  void it("WatchAllPayments skips remote changes when onlyLocal", () => {
    const seen: string[] = [];
    stripe.WatchAllPayments((id) => seen.push(`local:${id}`), true);
    const intent = fake({
      id: "pi_w",
      status: "processing",
      metadata: { payload: "p" },
    });
    stripe.internal.intentChanges.emit(intent, { local: false });
    stripe.internal.intentChanges.emit(intent, { local: true });
    assert.deepEqual(seen, ["local:p"]);
  });

  void it("CompletePayment refuses a source that is not chargeable", async () => {
    await assert.rejects(
      stripe.CompletePayment("pi_1", fake({ id: "src_1", status: "pending" })),
      /not in chargeable state/,
    );
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as stripe from "../dist/index.js";

const client = {
  paymentIntents: {
    /** @param {{ metadata?: Record<string, string> }} params */
    create: async (params) => ({
      id: "pi_new",
      metadata: params.metadata,
    }),
    /** @param {string} id */
    retrieve: async (id) => ({
      id,
      status: "processing",
      metadata: {},
    }),
  },
};
stripe.internal.SetClient(client);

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
    const done = { id: "pi_wait", status: "succeeded", metadata: {} };
    stripe.internal.intentChanges.emit(done, { local: true });
    assert.equal(await waiting, done);
  });

  void it("WaitForPayment rejects with the cancellation reason", async () => {
    const waiting = stripe.WaitForPayment("pi_cancel");
    await new Promise((resolve) => setImmediate(resolve));
    stripe.internal.intentChanges.emit(
      {
        id: "pi_cancel",
        status: "canceled",
        cancellation_reason: "abandoned",
        metadata: {},
      },
      { local: false },
    );
    await assert.rejects(waiting, (reason) => reason === "abandoned");
  });

  void it("WatchAllPayments skips remote changes when onlyLocal", () => {
    const seen = [];
    stripe.WatchAllPayments((id) => seen.push(`local:${id}`), true);
    const intent = {
      id: "pi_w",
      status: "processing",
      metadata: { payload: "p" },
    };
    stripe.internal.intentChanges.emit(intent, { local: false });
    stripe.internal.intentChanges.emit(intent, { local: true });
    assert.deepEqual(seen, ["local:p"]);
  });

  void it("CompletePayment refuses a source that is not chargeable", async () => {
    await assert.rejects(
      stripe.CompletePayment("pi_1", {
        id: "src_1",
        status: "pending",
      }),
      /not in chargeable state/,
    );
  });
});

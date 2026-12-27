import type Stripe from "stripe";
import { EventProxy } from "@antelopejs/interface-core";

/**
 * Context information for payment intent change events
 * @property {boolean} local - Indicates if the event was triggered locally or received from another cluster instance
 */
export interface IntentChangeContext {
  local: boolean;
}
/**
 * @internal
 */
export namespace internal {
  export let client: Promise<Stripe>;
  export let SetClient: (client: Stripe) => void;
  export const UnsetClient = () => {
    client = new Promise((resolve) => {
      SetClient = resolve;
    });
    return client;
  };
  void UnsetClient();

  export const intentChanges = new EventProxy<
    (intent: Stripe.PaymentIntent, context: IntentChangeContext) => void
  >();
}

/**
 * Returns the Stripe client instance
 * @returns {Promise<Stripe>} A promise that resolves to the Stripe client
 */
export function GetClient(): Promise<Stripe> {
  return internal.client;
}

/**
 * Initializes a new payment intent
 * @param {string} id - The unique identifier for the payment
 * @param {Stripe.PaymentIntentCreateParams} params - Parameters for creating the payment intent
 * @param {Stripe.RequestOptions} [options] - Optional request options
 * @returns {Promise<Stripe.PaymentIntent>} The created payment intent
 * @example
 * // Initialize a payment intent for $25.00 USD
 * const paymentIntent = await InitializePayment('order_123', {
 *   amount: 2500,
 *   currency: 'usd',
 *   allowed_payment_method_types: ['card']
 * });
 */
export async function InitializePayment(
  id: string,
  params: Stripe.PaymentIntentCreateParams,
  options?: Stripe.RequestOptions,
): Promise<Stripe.Response<Stripe.PaymentIntent>> {
  const client = await GetClient();
  params.metadata = params.metadata || {};
  params.metadata.payload = id;
  return await client.paymentIntents.create(params, options);
}

type FinalChangeListener = (intent: Stripe.PaymentIntent) => void;
const waitingForFinalChange = new Map<string, Set<FinalChangeListener>>();

function isFinal(intent: Stripe.PaymentIntent): boolean {
  return intent.status === "succeeded" || intent.status === "canceled";
}

/**
 * Waits for a payment intent to reach a final state (succeeded or canceled)
 * @param {string} paymentIntentId - The ID of the payment intent to wait for
 * @returns {Promise<Stripe.PaymentIntent>} A promise that resolves when the payment succeeds or rejects when canceled
 * @example
 * // Wait for a payment to complete
 * try {
 *   const completedIntent = await WaitForPayment('pi_123456789');
 *   console.log('Payment successful!', completedIntent.id);
 * } catch (error) {
 *   console.error('Payment was canceled:', error);
 * }
 */
export async function WaitForPayment(
  paymentIntentId: string,
): Promise<Stripe.PaymentIntent> {
  const client = await GetClient();
  let listener!: FinalChangeListener;
  const finalChange = new Promise<Stripe.PaymentIntent>((resolve) => {
    listener = resolve;
  });
  const listeners = waitingForFinalChange.get(paymentIntentId) ?? new Set();
  waitingForFinalChange.set(paymentIntentId, listeners.add(listener));
  try {
    const intent = await Promise.race([
      finalChange,
      client.paymentIntents
        .retrieve(paymentIntentId)
        .then((current) => (isFinal(current) ? current : finalChange)),
    ]);
    if (intent.status === "canceled") {
      throw intent.cancellation_reason;
    }
    return intent;
  } finally {
    listeners.delete(listener);
    if (listeners.size === 0) {
      waitingForFinalChange.delete(paymentIntentId);
    }
  }
}

/**
 * Completes a payment using a chargeable source
 * @param {string} paymentIntentId - The ID of the payment intent to complete
 * @param {Stripe.Source} source - The source to use for the charge
 * @throws {Error} If the source is not in a chargeable state, or the intent is
 * canceled, succeeded or already charged
 * @example
 * // Complete a payment with a source
 * try {
 *   await CompletePayment('pi_123456789', source);
 *   console.log('Payment completed successfully');
 * } catch (error) {
 *   console.error('Failed to complete payment:', error.message);
 * }
 */
export async function CompletePayment(
  paymentIntentId: string,
  source: Stripe.Source,
) {
  if (source.status !== "chargeable") {
    throw new Error("Source is not in chargeable state");
  }

  const client = await GetClient();
  const paymentIntent = await client.paymentIntents.retrieve(paymentIntentId);
  if (
    paymentIntent.status === "canceled" ||
    paymentIntent.status === "succeeded" ||
    paymentIntent.metadata.charge
  ) {
    throw new Error(
      `Payment intent ${paymentIntentId} cannot be charged: it is canceled, succeeded or already charged`,
    );
  }

  const charge = await client.charges.create(
    {
      source: source.id,
      amount: paymentIntent.amount,
      currency: paymentIntent.currency,
      metadata: {
        paymentIntentId: paymentIntent.id,
      },
    },
    {
      idempotencyKey: paymentIntent.metadata.payload ?? paymentIntentId,
    },
  );
  await client.paymentIntents.update(paymentIntentId, {
    metadata: {
      charge: charge.id,
    },
  });
}

/**
 * Callback type for payment intent watchers
 * @callback IntentWatcher
 * @param {any} id - The ID from the payment intent's metadata.payload
 * @param {Stripe.PaymentIntent} intent - The payment intent object
 * @param {IntentChangeContext} context - The context of the intent change
 */
type PaymentPayloadId = string | undefined;
type IntentWatcher = (
  id: PaymentPayloadId,
  intent: Stripe.PaymentIntent,
  context: IntentChangeContext,
) => void;
type IntentHandler = (
  intent: Stripe.PaymentIntent,
  context: IntentChangeContext,
) => void;
/** One handler per watcher: a throw stays with its watcher, and a module's watchers leave with it. */
const allPaymentChanges = new EventProxy<IntentHandler>();
const watchedPaymentChanges = new EventProxy<IntentHandler>();
const allHandlers = new WeakMap<IntentWatcher, IntentHandler>();
const onlyLocalWatchers = new WeakSet<IntentWatcher>();
const intentHandlers = new WeakMap<IntentWatcher, Map<string, IntentHandler>>();
internal.intentChanges.register((intent, context) => {
  allPaymentChanges.emit(intent, context);
  watchedPaymentChanges.emit(intent, context);
  if (isFinal(intent)) {
    for (const listener of waitingForFinalChange.get(intent.id) ?? []) {
      listener(intent);
    }
  }
});

/**
 * Watch all payment intents for changes
 * @param {IntentWatcher} callback - Function to call when any payment intent changes
 * @param {boolean} [onlyLocal=false] - If true, only respond to local events, not cluster-wide events
 * @example
 * // Watch all payment intents and log their status changes
 * WatchAllPayments((id, intent, context) => {
 *   console.log(`Payment ${id} status changed to ${intent.status}`);
 *   console.log(`Event originated ${context.local ? 'locally' : 'from another cluster instance'}`);
 * });
 */
export function WatchAllPayments(callback: IntentWatcher, onlyLocal?: boolean) {
  if (onlyLocal) {
    onlyLocalWatchers.add(callback);
  } else {
    onlyLocalWatchers.delete(callback);
  }
  const handler: IntentHandler =
    allHandlers.get(callback) ??
    ((intent, context) => {
      if (context.local || !onlyLocalWatchers.has(callback)) {
        callback(intent.metadata.payload, intent, context);
      }
    });
  allHandlers.set(callback, handler);
  allPaymentChanges.register(handler);
}

/**
 * Watch a specific payment intent for changes
 * @param {string} paymentIntentId - The ID of the payment intent to watch
 * @param {IntentWatcher} callback - Function to call when the payment intent changes
 * @example
 * // Watch a specific payment intent
 * WatchPayment('pi_123456789', (id, intent, context) => {
 *   if (intent.status === 'succeeded') {
 *     console.log(`Payment ${id} completed successfully!`);
 *   } else if (intent.status === 'canceled') {
 *     console.log(`Payment ${id} was canceled: ${intent.cancellation_reason}`);
 *   } else {
 *     console.log(`Payment ${id} status: ${intent.status}`);
 *   }
 * });
 */
export function WatchPayment(paymentIntentId: string, callback: IntentWatcher) {
  const handlers =
    intentHandlers.get(callback) ?? new Map<string, IntentHandler>();
  intentHandlers.set(callback, handlers);
  const handler: IntentHandler =
    handlers.get(paymentIntentId) ??
    ((intent, context) => {
      if (intent.id !== paymentIntentId) {
        return;
      }
      if (isFinal(intent)) {
        watchedPaymentChanges.unregister(handler);
        handlers.delete(paymentIntentId);
      }
      callback(intent.metadata.payload, intent, context);
    });
  handlers.set(paymentIntentId, handler);
  watchedPaymentChanges.register(handler);
}

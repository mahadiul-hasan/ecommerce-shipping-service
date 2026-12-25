// Event consumer: RabbitMQ topic exchange -> durable queue -> handler.
//
// Started only when RABBITMQ_URL is set. Handler logic lives in the
// service layer / events/handlers.ts and is unit-tested with fake
// envelopes; this file is only the broker plumbing (not verified against
// a live broker in the sandbox).
//
// Delivery semantics: at-least-once. Envelopes are deduped on eventId in
// a bounded in-memory set, and handlers themselves must be idempotent
// (state checks), because the dedupe set does not survive restarts.
// A handler error nacks without requeue (poison messages must not loop);
// the failure is logged for manual follow-up.
import amqp from "amqplib";
import { EVENTS_EXCHANGE, type EventEnvelope } from "./publisher.js";

export type EventHandler = (envelope: EventEnvelope) => Promise<void>;

export class EventConsumer {
  private connection: amqp.ChannelModel | null = null;
  private channel: amqp.Channel | null = null;
  private readonly seen = new Set<string>();

  constructor(
    private readonly options: {
      url: string;
      queue: string;
      bindings: string[]; // routing keys, e.g. ["payment.confirmed"]
      handler: EventHandler;
    },
  ) {}

  /** Dedupe + dispatch one envelope. Exported for unit tests with fakes. */
  async dispatch(envelope: EventEnvelope): Promise<"handled" | "duplicate"> {
    if (this.seen.has(envelope.eventId)) return "duplicate";
    await this.options.handler(envelope);
    this.seen.add(envelope.eventId);
    if (this.seen.size > 10000) {
      // Bound memory: drop the oldest half (handlers stay idempotent).
      const keep = [...this.seen].slice(5000);
      this.seen.clear();
      for (const id of keep) this.seen.add(id);
    }
    return "handled";
  }

  async start(): Promise<void> {
    this.connection = await amqp.connect(this.options.url);
    this.connection.on("error", (err) =>
      console.error("[events] consumer connection error:", err.message),
    );
    this.channel = await this.connection.createChannel();
    await this.channel.assertExchange(EVENTS_EXCHANGE, "topic", { durable: true });
    await this.channel.assertQueue(this.options.queue, { durable: true });
    for (const binding of this.options.bindings) {
      await this.channel.bindQueue(this.options.queue, EVENTS_EXCHANGE, binding);
    }
    await this.channel.prefetch(10);
    await this.channel.consume(this.options.queue, (msg) => {
      if (!msg) return;
      void (async () => {
        try {
          const envelope = JSON.parse(msg.content.toString()) as EventEnvelope;
          await this.dispatch(envelope);
          this.channel?.ack(msg);
        } catch (err) {
          console.error(
            `[events] consumer handler failed for ${msg.fields.routingKey}; dropping message:`,
            err,
          );
          this.channel?.nack(msg, false, false);
        }
      })();
    });
    console.log(
      `[events] consumer started: queue ${this.options.queue} bound to ` +
        `${this.options.bindings.join(", ")} on ${EVENTS_EXCHANGE}`,
    );
  }

  async stop(): Promise<void> {
    try {
      await this.channel?.close();
    } catch { /* already closed */ }
    try {
      await this.connection?.close();
    } catch { /* already closed */ }
    this.channel = null;
    this.connection = null;
  }
}

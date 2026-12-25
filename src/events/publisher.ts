// Event publishing: transactional outbox -> RabbitMQ topic exchange.
//
// Envelope (per master/contracts/events/*.json schemas):
//   { eventId, eventType, occurredAt, version: 1, producer, payload }
// Routing key = event type, exchange = "platform.events" (topic),
// messages are persistent. Consumers must be idempotent (dedupe eventId).
//
// Modes:
// - Postgres: an outbox relay polls unpublished outbox_events rows
//   (OUTBOX_POLL_MS, default 2000) and marks them published after the
//   broker confirms. State change + event row commit atomically.
// - In-memory (no DATABASE_URL): the service layer hands events directly
//   to publish() after the in-memory write (see eventSink wiring).
// - No RABBITMQ_URL: publishing is a no-op logger; events are NOT lost
//   silently in Postgres mode (rows stay unpublished for a later relay),
//   but in in-memory mode they only exist in the log / repo outbox list.
//
// NOTE: this code is unit-tested with a fake transport. It has NOT been
// verified against a live RabbitMQ broker in the sandbox.
import { randomUUID } from "node:crypto";
import amqp from "amqplib";
import type pg from "pg";
import { fetchUnpublished, markPublished, type DomainEvent } from "./outbox.js";

export const EVENTS_EXCHANGE = "platform.events";

export interface EventEnvelope {
  eventId: string;
  eventType: string;
  occurredAt: string; // ISO date-time
  version: 1;
  producer: string;
  payload: Record<string, unknown>;
}

export interface EventTransport {
  publish(routingKey: string, envelope: EventEnvelope): Promise<void>;
  close(): Promise<void>;
}

/** Test transport: records everything, touches no broker. */
export class FakeEventTransport implements EventTransport {
  readonly published: Array<{ routingKey: string; envelope: EventEnvelope }> = [];
  failNext = false;
  async publish(routingKey: string, envelope: EventEnvelope): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("Fake transport failure (injected)");
    }
    this.published.push({ routingKey, envelope });
  }
  async close(): Promise<void> {}
}

/** No broker configured: log and drop (see header note). */
export class NoOpEventTransport implements EventTransport {
  constructor(private readonly producer: string) {}
  async publish(routingKey: string, envelope: EventEnvelope): Promise<void> {
    console.log(
      `[events] RABBITMQ_URL not set; ${this.producer} event ${routingKey} ` +
        `(${envelope.eventId}) not published`,
    );
  }
  async close(): Promise<void> {}
}

/** RabbitMQ transport with lazy connect + publisher confirms. */
export class AmqpEventTransport implements EventTransport {
  private connection: amqp.ChannelModel | null = null;
  private channel: amqp.ConfirmChannel | null = null;
  private connecting: Promise<amqp.ConfirmChannel> | null = null;

  constructor(private readonly url: string) {}

  private async ensureChannel(): Promise<amqp.ConfirmChannel> {
    if (this.channel) return this.channel;
    if (!this.connecting) {
      this.connecting = (async () => {
        this.connection = await amqp.connect(this.url);
        this.connection.on("error", (err) => {
          console.error("[events] RabbitMQ connection error:", err.message);
          this.channel = null;
          this.connection = null;
        });
        this.connection.on("close", () => {
          this.channel = null;
          this.connection = null;
        });
        const channel = await this.connection.createConfirmChannel();
        await channel.assertExchange(EVENTS_EXCHANGE, "topic", { durable: true });
        this.channel = channel;
        return channel;
      })().finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  async publish(routingKey: string, envelope: EventEnvelope): Promise<void> {
    const channel = await this.ensureChannel();
    const ok = channel.publish(
      EVENTS_EXCHANGE,
      routingKey,
      Buffer.from(JSON.stringify(envelope)),
      {
        persistent: true,
        contentType: "application/json",
        messageId: envelope.eventId,
        type: envelope.eventType,
        timestamp: Math.floor(Date.parse(envelope.occurredAt) / 1000),
      },
    );
    if (!ok) {
      await new Promise<void>((resolve) => channel.once("drain", resolve));
    }
    await channel.waitForConfirms();
  }

  async close(): Promise<void> {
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

// --- Payload normalization to the master event schemas ---------------------
// Domain code historically used customerId / fromStatus / totalMinor style
// names; the schemas require customerUserId / previousStatus /
// grandTotalMinor and forbid additional properties. Normalization happens
// here, at the publish boundary, whitelisting schema fields per event type.

function pick(payload: Record<string, unknown>, fields: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const value = payload[field];
    if (value !== undefined && value !== null && value !== "") out[field] = value;
  }
  return out;
}

export function normalizeEventPayload(
  eventType: string,
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const p: Record<string, unknown> = { ...raw };
  // Legacy aliases -> schema names.
  p.customerUserId ??= p.customerId;
  p.checkoutId ??= p.checkoutGroupId;
  p.grandTotalMinor ??= p.totalMinor;
  p.discountTotalMinor ??= p.discountMinor;
  p.previousStatus ??= p.fromStatus;
  p.newStatus ??= p.toStatus;
  p.actorUserId ??= p.actorId;
  p.collectedByUserId ??= p.collectedBy;
  p.deliveryPersonUserId ??= p.deliveryPersonId;

  switch (eventType) {
    case "order.placed": {
      const items = Array.isArray(p.items)
        ? (p.items as Array<Record<string, unknown>>).map((item) =>
            pick(item, ["productId", "variantId", "quantity", "unitPriceMinor"]),
          )
        : [];
      return {
        ...pick(p, [
          "orderId", "checkoutId", "customerUserId", "storeId", "status",
          "subtotalMinor", "deliveryChargeMinor", "discountTotalMinor",
          "grandTotalMinor", "currency", "paymentMethodCode",
        ]),
        items,
      };
    }
    case "order.status_changed":
      return pick(p, [
        "orderId", "storeId", "customerUserId", "previousStatus",
        "newStatus", "actorUserId", "reason",
      ]);
    case "payment.initiated": {
      const status = p.status === "pending_collection" ? "awaiting_collection" : p.status;
      return {
        ...pick(p, [
          "paymentId", "orderId", "storeId", "customerUserId", "methodCode",
          "amountMinor", "currency",
        ]),
        status,
      };
    }
    case "payment.confirmed":
      return pick(p, [
        "paymentId", "orderId", "storeId", "customerUserId", "methodCode",
        "amountMinor", "currency", "providerReference", "collectedByUserId",
        "confirmedAt",
      ]);
    case "shipment.created":
      return {
        ...pick(p, [
          "shipmentId", "orderId", "storeId", "customerUserId", "zoneId",
          "deliveryChargeMinor", "currency", "trackingCode",
        ]),
        status: "pending", // schema const; domain status is "created"
        deliveryChargeMinor: (p.deliveryChargeMinor as number) ?? 0,
      };
    case "shipment.status_changed": {
      const mapStatus = (s: unknown) =>
        s === "created" ? "pending" : s === "failed" ? "failed_attempt" : s;
      return {
        ...pick(p, ["shipmentId", "orderId", "storeId", "deliveryPersonUserId", "actorUserId", "note"]),
        previousStatus: mapStatus(p.previousStatus),
        newStatus: mapStatus(p.newStatus),
      };
    }
    default: {
      // Unknown / schema-less types (e.g. payment.refunded): strip legacy
      // aliases that were renamed above, keep the rest as-is.
      for (const legacy of [
        "customerId", "checkoutGroupId", "totalMinor", "discountMinor",
        "fromStatus", "toStatus", "actorId", "collectedBy", "deliveryPersonId",
      ]) {
        delete p[legacy];
      }
      return p;
    }
  }
}

export function buildEnvelope(
  event: DomainEvent & { id?: string },
  producer: string,
): EventEnvelope {
  return {
    eventId: event.id ?? randomUUID(),
    eventType: event.type,
    occurredAt: (event.occurredAt ?? new Date()).toISOString(),
    version: 1,
    producer,
    payload: normalizeEventPayload(event.type, event.payload ?? {}),
  };
}

// --- Publisher + outbox relay ------------------------------------------------

export class EventPublisher {
  private relayTimer: NodeJS.Timeout | null = null;
  private relayRunning = false;

  constructor(
    private readonly producer: string,
    private readonly transport: EventTransport,
  ) {}

  static fromEnv(producer: string, rabbitmqUrl: string | null): EventPublisher {
    return new EventPublisher(
      producer,
      rabbitmqUrl ? new AmqpEventTransport(rabbitmqUrl) : new NoOpEventTransport(producer),
    );
  }

  get hasBroker(): boolean {
    return this.transport instanceof AmqpEventTransport;
  }

  /** Direct publish (in-memory mode). Never throws into the caller path:
   *  a broker hiccup must not fail a completed checkout; it is logged. */
  async publish(event: DomainEvent & { id?: string }): Promise<void> {
    const envelope = buildEnvelope(event, this.producer);
    try {
      await this.transport.publish(envelope.eventType, envelope);
    } catch (err) {
      console.error(`[events] failed to publish ${envelope.eventType}:`, err);
    }
  }

  async publishAll(events: Array<DomainEvent & { id?: string }>): Promise<void> {
    for (const event of events) await this.publish(event);
  }

  /**
   * One relay pass: publish unpublished outbox rows oldest-first, marking
   * each published only after the transport accepts it. Stops the pass on
   * the first failure so ordering is preserved and rows are retried.
   */
  async relayOnce(pool: pg.Pool, limit = 100): Promise<number> {
    const rows = await fetchUnpublished(pool, limit);
    let published = 0;
    for (const row of rows) {
      const payload = (row.payload ?? {}) as Record<string, unknown>;
      const envelope: EventEnvelope = {
        eventId: row.id,
        eventType: row.eventType,
        occurredAt: (row.occurredAt ?? new Date()).toISOString(),
        version: 1,
        producer: this.producer,
        payload: normalizeEventPayload(row.eventType, payload),
      };
      await this.transport.publish(envelope.eventType, envelope);
      await markPublished(pool, row.id);
      published++;
    }
    return published;
  }

  /** Start the polling outbox relay (Postgres mode with a broker). */
  startOutboxRelay(pool: pg.Pool, pollMs = Number(process.env.OUTBOX_POLL_MS ?? 2000)): void {
    if (this.relayTimer) return;
    const tick = async () => {
      if (this.relayRunning) return;
      this.relayRunning = true;
      try {
        await this.relayOnce(pool);
      } catch (err) {
        console.error("[events] outbox relay pass failed (will retry):", err);
      } finally {
        this.relayRunning = false;
      }
    };
    this.relayTimer = setInterval(() => void tick(), Math.max(100, pollMs));
    this.relayTimer.unref();
    void tick();
    console.log(`[events] outbox relay started (poll ${pollMs}ms, exchange ${EVENTS_EXCHANGE})`);
  }

  async stop(): Promise<void> {
    if (this.relayTimer) clearInterval(this.relayTimer);
    this.relayTimer = null;
    await this.transport.close();
  }
}

import { Response } from "express";
import { Client } from "pg";
import { logger } from "../../utils/logger";
import { getEnv } from "../../config/env";
import { jsonSafe } from "../../utils/money";

export interface StreamEvent {
  type: "intent.updated" | "xray.trace" | "ledger.updated" | "invoice.updated" | "ops.solvency" | "ops.exception" | "agent.updated" | "credential.updated";
  userId?: string;
  workspaceId?: string;
  intentId?: string;
  publicSlug?: string;
  data: Record<string, unknown>;
  timestamp: string;
}

export interface SseClient {
  id: string;
  res: Response;
  userId?: string;
  role?: string;
  workspaceId?: string | null;
  publicSlug?: string;
}

/**
 * Pure event routing guard ensuring public invoice checkout subscribers
 * NEVER receive private user, workspace, ledger, or ops events.
 */
export function canClientReceiveEvent(
  client: Pick<SseClient, "userId" | "role" | "workspaceId" | "publicSlug">,
  event: Pick<StreamEvent, "type" | "userId" | "workspaceId" | "publicSlug">
): boolean {
  if (client.publicSlug) {
    return event.type === "invoice.updated" && event.publicSlug === client.publicSlug;
  }
  if (!client.userId) return false;
  return (
    !event.userId ||
    client.userId === event.userId ||
    client.role === "OPS_ADMIN" ||
    Boolean(event.workspaceId && client.workspaceId === event.workspaceId)
  );
}

const PG_CHANNEL = "iw3_events";

class EventHubImpl {
  private clients = new Map<string, SseClient>();
  private listenClient: Client | null = null;
  private pubClient: Client | null = null;
  private listening = false;

  async startPostgresListener(): Promise<void> {
    if (this.listening) return;
    const dbUrl = getEnv().DATABASE_URL;
    try {
      this.listenClient = new Client({ connectionString: dbUrl });
      await this.listenClient.connect();
      this.listenClient.on("notification", (msg) => {
        if (msg.channel !== PG_CHANNEL || !msg.payload) return;
        try {
          const evt = JSON.parse(msg.payload) as StreamEvent;
          this.dispatchLocal(evt);
        } catch (err) {
          logger.warn("Failed to parse PG NOTIFY event", { err });
        }
      });
      this.listenClient.on("error", (err) => {
        logger.error("PG LISTEN error", { err: err.message });
        this.listening = false;
      });
      await this.listenClient.query(`LISTEN ${PG_CHANNEL}`);
      this.listening = true;
      logger.info("EventHub connected to Postgres LISTEN/NOTIFY");
    } catch (err) {
      logger.warn("EventHub LISTEN unavailable — using local broadcast fallback", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  register(client: SseClient): () => void {
    this.clients.set(client.id, client);
    const keepAlive = setInterval(() => {
      try {
        client.res.write(": ping\n\n");
      } catch {
        clearInterval(keepAlive);
        this.clients.delete(client.id);
      }
    }, 20_000);

    return () => {
      clearInterval(keepAlive);
      this.clients.delete(client.id);
    };
  }

  async publish(event: Omit<StreamEvent, "timestamp">): Promise<void> {
    const fullEvent: StreamEvent = {
      ...(jsonSafe(event) as Omit<StreamEvent, "timestamp">),
      timestamp: new Date().toISOString(),
    };

    if (this.listening) {
      try {
        if (!this.pubClient) {
          this.pubClient = new Client({ connectionString: getEnv().DATABASE_URL });
          await this.pubClient.connect();
        }
        await this.pubClient.query("SELECT pg_notify($1, $2)", [
          PG_CHANNEL,
          JSON.stringify(fullEvent),
        ]);
        return;
      } catch (err) {
        logger.warn("PG NOTIFY failed, falling back to local dispatch", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.dispatchLocal(fullEvent);
  }

  private dispatchLocal(event: StreamEvent): void {
    const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of this.clients.values()) {
      if (!canClientReceiveEvent(client, event)) continue;
      try {
        client.res.write(payload);
      } catch {
        this.clients.delete(client.id);
      }
    }
  }

  async close(): Promise<void> {
    await this.listenClient?.end().catch(() => {});
    await this.pubClient?.end().catch(() => {});
    this.listening = false;
  }
}

export const EventHub = new EventHubImpl();

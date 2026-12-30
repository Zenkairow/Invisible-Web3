import { OutboxWorker } from "./modules/worker/OutboxWorker";
import { SolvencyReconciler } from "./modules/indexer/ChainIndexer";
import { EventHub } from "./modules/sse/EventHub";
import { logger } from "./utils/logger";

async function main() {
  logger.info("Starting standalone Invisible Web3 v2 Settlement Worker...");
  await EventHub.startPostgresListener();

  const worker = new OutboxWorker();
  const reconciler = new SolvencyReconciler();
  worker.start(700);
  reconciler.start(60_000);

  const shutdown = async () => {
    logger.info("Stopping settlement worker...");
    worker.stop();
    reconciler.stop();
    await EventHub.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  logger.error("Worker fatal error", { err: String(err) });
  process.exit(1);
});

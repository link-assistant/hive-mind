import { QueueItemStatus } from './queue.item.mjs';
export function freezeStarts(queue) {
  // No await between freezing selection and fencing the launcher. A
  // detached command may have produced effects even without a receipt.
  for (const item of queue.processing.values()) {
    if (item.status !== QueueItemStatus.STARTING) continue;
    if ((item.dispatchStarted && !item.beforeLaunch) || (item.beforeLaunch && !item.beforeLaunch())) {
      item.shutdownUnconfirmed = true;
      continue;
    }
    item.shutdownInterrupted = true;
    item.interruptedReservation = item.reservation;
    item.setWaiting('Bot shutdown before launch');
    queue.processing.delete(item.id);
    queue.getToolQueue(item.tool).unshift(item);
  }
}

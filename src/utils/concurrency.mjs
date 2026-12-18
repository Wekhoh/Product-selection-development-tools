// A batch shares one pool per resource. Check dispatch permission inside the slot.
export function resourcePool(slots) {
  const waiting = [];
  return async work => {
    if (slots > 0) slots--;
    else await new Promise(resolve => waiting.push(resolve));
    try {
      return await work();
    } finally {
      if (waiting.length) waiting.shift()();
      else slots++;
    }
  };
}

// Bound the outstanding work per card before reserving reads. Preserve evidence
// order and let already issued calls settle before handing a failed card back.
export async function mapConcurrent(items, width, work) {
  const results = new Array(items.length);
  let next = 0;
  async function consume() {
    try {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]);
      }
    } catch (error) {
      next = items.length;
      throw error;
    }
  }
  const workers = Array.from({ length: Math.min(width, items.length) }, consume);
  const failed = (await Promise.allSettled(workers)).find(job => job.status === 'rejected');
  if (failed) throw failed.reason;
  return results;
}

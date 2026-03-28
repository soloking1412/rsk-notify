export type ActivityType = "detected" | "triggered" | "settled" | "disputed" | "error" | "info";

export interface ActivityEntry {
  id: string;
  type: ActivityType;
  subscriptionId?: number;
  subscriptionLabel?: string;
  txHash?: string;
  blockNumber?: number;
  message: string;
  timestamp: string;
}

class ActivityStore {
  private entries: ActivityEntry[] = [];
  private readonly maxEntries = 100;
  private counter = 0;

  add(entry: Omit<ActivityEntry, "id" | "timestamp">): void {
    this.entries.unshift({
      ...entry,
      id: String(++this.counter),
      timestamp: new Date().toISOString(),
    });
    if (this.entries.length > this.maxEntries) {
      this.entries.pop();
    }
  }

  getAll(): ActivityEntry[] {
    return [...this.entries];
  }
}

export const activityStore = new ActivityStore();

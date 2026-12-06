/** Numbered model choices belong to the catalogue shown in one chat/session. */
export class ModelPicker {
  private readonly lists = new Map<string, { scope: string; values: string[]; shownAt: number }>();

  show(key: string, scope: string, values: readonly string[]): void {
    this.lists.set(key, { scope, values: [...values], shownAt: Date.now() });
  }

  resolveNumber(key: string, scope: string, raw: string): string | undefined {
    if (!/^\d+$/.test(raw.trim())) return undefined;
    const list = this.lists.get(key);
    if (!list || list.scope !== scope || Date.now() - list.shownAt > 30 * 60_000) {
      throw new Error("Run /model to show this session's current numbered catalogue, then use /model NUMBER.");
    }
    const index = Number(raw.trim()) - 1;
    if (!Number.isSafeInteger(index) || index < 0 || index >= list.values.length) {
      throw new Error(`Choose a model number from 1 to ${list.values.length}, or run /model to refresh the catalogue.`);
    }
    return list.values[index];
  }
}

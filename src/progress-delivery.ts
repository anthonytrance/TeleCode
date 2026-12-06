import type { ProgressDelivery } from "./config.js";

interface ProgressHooks {
  mode(): ProgressDelivery;
  send(text: string): Promise<unknown>;
  edit?(id: number, text: string): Promise<unknown>;
  log?(text: string): void;
}

/** One rolling message per turn. Read the chat preference at delivery time. */
export class ProgressDeliveryStream {
  private id?: number;
  private recent: string[] = [];
  private previousMode?: ProgressDelivery;
  private pending = Promise.resolve();

  constructor(private readonly hooks: ProgressHooks) {}

  deliver(text: string): Promise<void> {
    const task = this.pending.then(() => this.deliverNow(text.trim()));
    this.pending = task.catch(() => {});
    return task;
  }

  private async deliverNow(text: string): Promise<void> {
    if (!text) return;
    const mode = this.hooks.mode();
    if (mode !== this.previousMode) { this.id = undefined; this.recent = []; }
    this.previousMode = mode;
    if (mode === "none") { this.hooks.log?.(`suppressed chars=${text.length}`); return; }
    // Keep every oversized block, with a fresh rolling page when necessary.
    for (let offset = 0; offset < text.length; offset += 3400) {
      const block = text.slice(offset, offset + 3400);
      if (mode === "edit" && this.hooks.edit) {
        if (text.length > 3400) { this.id = undefined; this.recent = []; }
        this.recent.push(block);
        while (this.recent.length > 1 && this.recent.join("\n\n").length > 3400) this.recent.shift();
        const rendered = this.recent.join("\n\n");
        if (this.id !== undefined) {
          try { await this.hooks.edit(this.id, rendered); this.hooks.log?.(`edited chars=${block.length}`); continue; }
          catch (error) { this.hooks.log?.(`edit failed, sending replacement: ${String(error)}`); }
        }
        const result = await this.hooks.send(rendered) as { message_id?: number } | undefined;
        this.id = result?.message_id;
        // Freeze long blocks rather than overwriting their earlier pages.
        if (text.length > 3400) { this.id = undefined; this.recent = []; }
      } else await this.hooks.send(block);
      this.hooks.log?.(`sent chars=${block.length} mode=${mode}`);
    }
  }
}

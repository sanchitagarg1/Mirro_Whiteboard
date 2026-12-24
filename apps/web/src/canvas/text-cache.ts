import { wrapText } from '@mirro/shared';

/**
 * Wrapped lines per (font, width, text), so text is not re-measured on every frame (section 7: cache wrapped
 * text). A small LRU: the most recently used entries survive, old ones are dropped past `capacity`.
 */
export class TextCache {
  private readonly entries = new Map<string, string[]>();

  constructor(private readonly capacity = 4_000) {}

  lines(ctx: CanvasRenderingContext2D, font: string, maxWidth: number, text: string): string[] {
    const key = `${font}|${Math.round(maxWidth)}|${text}`;
    const cached = this.entries.get(key);
    if (cached) {
      this.entries.delete(key); // move to the newest position
      this.entries.set(key, cached);
      return cached;
    }
    ctx.font = font;
    const lines = wrapText(text, maxWidth, (value) => ctx.measureText(value).width);
    this.entries.set(key, lines);
    if (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return lines;
  }
}

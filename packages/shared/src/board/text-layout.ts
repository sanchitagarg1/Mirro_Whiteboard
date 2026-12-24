/**
 * Wraps text into lines no wider than `maxWidth`, using `measure` for widths (canvas measureText on screen, a font
 * metric table for SVG export later). Explicit newlines are kept; a word wider than the line is split by character.
 * Pure and deterministic, so the screen and exports wrap identically.
 */
export function wrapText(text: string, maxWidth: number, measure: (value: string) => number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(' ')) {
      const candidate = line === '' ? word : `${line} ${word}`;
      if (measure(candidate) <= maxWidth) {
        line = candidate;
        continue;
      }
      if (line !== '') lines.push(line);
      if (measure(word) <= maxWidth) {
        line = word;
        continue;
      }
      // A single word too long for the line: break it by character.
      let piece = '';
      for (const character of word) {
        if (piece !== '' && measure(piece + character) > maxWidth) {
          lines.push(piece);
          piece = '';
        }
        piece += character;
      }
      line = piece;
    }
    lines.push(line);
  }
  return lines;
}

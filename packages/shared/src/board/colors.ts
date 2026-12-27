/**
 * Object colours. Stored as a name ("yellow") or `#rrggbb`; resolved per theme when drawing, so the same board reads
 * well on the light and the dark canvas (section 7). Shared so exports (P8) use exactly the screen's colours.
 */
export const OBJECT_COLORS = ['yellow', 'orange', 'red', 'pink', 'purple', 'blue', 'teal', 'green', 'gray'] as const;
export type ObjectColor = (typeof OBJECT_COLORS)[number];
export type Theme = 'light' | 'dark';

export interface Paint {
  fill: string;
  stroke: string;
  text: string;
}

// [sticky fill light, sticky fill dark, stroke light, stroke dark]
const SWATCHES: Record<ObjectColor, [string, string, string, string]> = {
  yellow: ['#fff1a8', '#6b5d1c', '#c9a300', '#e8c63c'],
  orange: ['#ffd8b0', '#6e4320', '#d9771f', '#f0a25c'],
  red: ['#ffc9c4', '#6f2a26', '#d0443a', '#f08a82'],
  pink: ['#ffd0e8', '#6a2c4c', '#c94a8c', '#ee8ec0'],
  purple: ['#e3d6ff', '#463669', '#7d5ccc', '#b39cf2'],
  blue: ['#cfe5ff', '#21446b', '#2f7ad1', '#7fb6f2'],
  teal: ['#c6f0ea', '#1d5550', '#1f9d8f', '#6fd3c6'],
  green: ['#d4f2c8', '#2f5227', '#3c9a2e', '#87d27a'],
  gray: ['#e2e8f0', '#334155', '#64748b', '#94a3b8'],
};

const INK: Record<Theme, string> = { light: '#0f172a', dark: '#f1f5f9' };

export function isObjectColor(value: unknown): value is ObjectColor {
  return typeof value === 'string' && (OBJECT_COLORS as readonly string[]).includes(value);
}

/** Text colour that stays readable on `hex`. */
function inkOn(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 140 ? '#0f172a' : '#f8fafc';
}

export type PaintRole = 'sticky' | 'shape' | 'frame' | 'line';

/** Resolves an object's colour for its role and the theme. Unknown values fall back to the role's default. */
export function paintFor(color: string | null, role: PaintRole, theme: Theme): Paint {
  const dark = theme === 'dark';
  if (color && /^#[0-9a-fA-F]{6}$/.test(color)) {
    return role === 'sticky'
      ? { fill: color, stroke: color, text: inkOn(color) }
      : { fill: 'transparent', stroke: color, text: INK[theme] };
  }
  const name: ObjectColor = isObjectColor(color) ? color : role === 'sticky' ? 'yellow' : 'gray';
  const [fillLight, fillDark, strokeLight, strokeDark] = SWATCHES[name];
  const fill = dark ? fillDark : fillLight;
  const stroke = dark ? strokeDark : strokeLight;
  switch (role) {
    case 'sticky':
      return { fill, stroke, text: dark ? '#f8fafc' : '#0f172a' };
    case 'frame':
      return { fill: dark ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.025)', stroke, text: INK[theme] };
    case 'shape':
      return {
        fill: color === null ? 'transparent' : fill,
        stroke: color === null ? INK[theme] : stroke,
        text: INK[theme],
      };
    case 'line':
      return { fill: 'transparent', stroke: color === null ? INK[theme] : stroke, text: INK[theme] };
  }
}

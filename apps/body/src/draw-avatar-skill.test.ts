import { describe, expect, it } from 'vitest';
import { drawAvatarSkillMarkdown } from './draw-avatar-skill.js';

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

describe('draw-avatar plate palette', () => {
  const skill = drawAvatarSkillMarkdown('test');
  const plate = skill.match(/Plate: on every fresh drawing, set background to one plate from this palette[^:]*: ([^.]+)\./)?.[1] ?? '';
  const palette = [...plate.matchAll(/([A-Z]+) (#[0-9A-F]{6})/g)].map(([, name, hex]) => ({ name, hex }));

  it('tells fresh drawings to pick a soul-fitting plate from a varied palette', () => {
    expect(palette.map(c => c.name)).toEqual([
      'TEAL', 'OXBLOOD', 'FOREST', 'INDIGO', 'PLUM', 'SLATE', 'TERRACOTTA', 'OLIVE', 'ROSE', 'OCHRE', 'COBALT',
    ]);
    expect(skill).toContain('list order is not a preference. Do not choose a brass plate yourself.');
    expect(skill).toContain('If that plate is brass or close to it, redraw brass fills in bone and ink');
    expect(skill).toContain('When a person asks for a color, set background to that #RRGGBB solid color instead');
    expect(skill).toContain('Omit background on drawing-only refinements to preserve the current plate');
  });

  it('keeps the bone, ink and brass figure legible on every plate', () => {
    for (const { name, hex } of palette) {
      expect(contrast(hex, '#F2E9D8'), `${name} vs bone`).toBeGreaterThanOrEqual(3.5);
      expect(contrast(hex, '#14091A'), `${name} vs ink`).toBeGreaterThanOrEqual(2.4);
      expect(contrast(hex, '#E5A645'), `${name} vs brass`).toBeGreaterThanOrEqual(2.1);
    }
  });
});

import { describe, expect, it } from 'vitest';
// @ts-expect-error: a module of the page, without types
import { qr } from '../public/qr.js';

// What this code makes was read back by macOS. Here, one of those is kept as it was.
describe('QR codes', () => {
  it('have the size that the text needs', () => {
    const size = (text: string) => (qr(text) as boolean[][]).length;
    expect(size('A')).toBe(21);
    expect(size('W'.repeat(69))).toBe(33);
    expect(size('x'.repeat(200))).toBe(57);
    expect(() => qr('x'.repeat(300))).toThrow('too long');
  });

  it('are what they were when they were read', () => {
    const rows = (qr('MUXLEDGER') as boolean[][]).map((r) =>
      r.map((d) => (d ? '#' : '.')).join(''),
    );
    expect(rows).toMatchInlineSnapshot(`
      [
        "#######.#.###.#######",
        "#.....#.##.##.#.....#",
        "#.###.#.##.##.#.###.#",
        "#.###.#..##.#.#.###.#",
        "#.###.#.#.###.#.###.#",
        "#.....#..#....#.....#",
        "#######.#.#.#.#######",
        "..........#..........",
        "#..######.##.#..#.###",
        ".#####..##.###..#...#",
        "##.#..##.####..#...#.",
        "##.###..###.###.#..##",
        "#.###.#..#.########..",
        "........###.###.###..",
        "#######.##.#....#.###",
        "#.....#.##....##....#",
        "#.###.#.#.#..###.#.##",
        "#.###.#.#.#.####.##..",
        "#.###.#...####...####",
        "#.....#...###...##.#.",
        "#######.#...##..####.",
      ]
    `);
    for (const [x, y] of [
      [0, 0],
      [14, 0],
      [0, 14],
    ] as const) {
      const finder = rows.slice(y, y + 7).map((r) => r.slice(x, x + 7));
      expect(finder).toEqual([
        '#######',
        '#.....#',
        '#.###.#',
        '#.###.#',
        '#.###.#',
        '#.....#',
        '#######',
      ]);
    }
  });
});

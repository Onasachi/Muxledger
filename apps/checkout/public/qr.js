// A QR code as rows of booleans, for up to about 200 characters: error correction M, versions 1 to 10.

const ALPHANUMERIC = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
const CHECK_BYTES = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5];

/** @param {string} text @returns {boolean[][]} */
export function qr(text) {
  const dense = [...text].every((c) => ALPHANUMERIC.includes(c));
  const bytes = new TextEncoder().encode(text);
  const count = dense ? text.length : bytes.length;
  for (let version = 1; version <= 10; version++) {
    const capacity = 8 * (bytesIn(version) - checkBytes(version));
    const countBits = version < 10 ? (dense ? 9 : 8) : dense ? 11 : 16;
    const needed = 4 + countBits + (dense ? 11 * (count >> 1) + 6 * (count % 2) : 8 * count);
    if (needed > capacity) continue;
    const bits = [];
    const put = (value, length) => {
      for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
    };
    put(dense ? 2 : 4, 4);
    put(count, countBits);
    if (dense) {
      for (let i = 0; i + 1 < text.length; i += 2) {
        put(ALPHANUMERIC.indexOf(text[i]) * 45 + ALPHANUMERIC.indexOf(text[i + 1]), 11);
      }
      if (count % 2) put(ALPHANUMERIC.indexOf(text.at(-1)), 6);
    } else {
      for (const byte of bytes) put(byte, 8);
    }
    put(0, Math.min(4, capacity - bits.length));
    put(0, (8 - (bits.length % 8)) % 8);
    for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) {
      data.push(bits.slice(i, i + 8).reduce((byte, bit) => (byte << 1) | bit, 0));
    }
    return draw(version, withChecks(version, data));
  }
  throw new Error('too long for a QR code');
}

function bytesIn(version) {
  let modules = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const aligned = Math.floor(version / 7) + 2;
    modules -= (25 * aligned - 10) * aligned - 55;
    if (version >= 7) modules -= 36;
  }
  return modules >> 3;
}

const checkBytes = (version) => CHECK_BYTES[version - 1] * BLOCKS[version - 1];

function times(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function divisor(degree) {
  const result = new Array(degree).fill(0);
  result[degree - 1] = 1;
  for (let i = 0, root = 1; i < degree; i++, root = times(root, 2)) {
    for (let j = 0; j < degree; j++) {
      result[j] = times(result[j], root) ^ (j + 1 < degree ? result[j + 1] : 0);
    }
  }
  return result;
}

function remainder(data, by) {
  const result = by.map(() => 0);
  for (const byte of data) {
    const factor = byte ^ result.shift();
    result.push(0);
    for (let i = 0; i < by.length; i++) result[i] ^= times(by[i], factor);
  }
  return result;
}

function withChecks(version, data) {
  const blocks = BLOCKS[version - 1];
  const checks = CHECK_BYTES[version - 1];
  const total = bytesIn(version);
  const short = blocks - (total % blocks);
  const shortData = Math.floor(total / blocks) - checks;
  const by = divisor(checks);
  const parts = [];
  for (let i = 0, at = 0; i < blocks; i++) {
    const part = data.slice(at, at + shortData + (i < short ? 0 : 1));
    at += part.length;
    parts.push({ part, check: remainder(part, by) });
  }
  const result = [];
  for (let i = 0; i <= shortData; i++) {
    for (const { part } of parts) if (i < part.length) result.push(part[i]);
  }
  for (let i = 0; i < checks; i++) for (const { check } of parts) result.push(check[i]);
  return result;
}

function draw(version, bytes) {
  const size = 17 + 4 * version;
  const dark = Array.from({ length: size }, () => new Array(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (x, y, value) => {
    dark[y][x] = value;
    fixed[y][x] = true;
  };
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const [x, y, far] = [cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy))];
        if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, far !== 2 && far !== 4);
      }
    }
  }
  const centres = [];
  if (version > 1) {
    const aligned = Math.floor(version / 7) + 2;
    const step = Math.ceil((version * 4 + 4) / (aligned * 2 - 2)) * 2;
    for (let at = size - 7; centres.length < aligned - 1; at -= step) centres.unshift(at);
    centres.unshift(6);
  }
  for (const cx of centres) {
    for (const cy of centres) {
      const corner =
        (cx === 6 && cy === 6) || (cx === 6 && cy === size - 7) || (cx === size - 7 && cy === 6);
      if (corner) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }
  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const bits = (version << 12) | rest;
    for (let i = 0; i < 18; i++) {
      const [a, b, bit] = [size - 11 + (i % 3), Math.floor(i / 3), ((bits >>> i) & 1) === 1];
      set(a, b, bit);
      set(b, a, bit);
    }
  }
  const format = (mask) => {
    let rest = mask;
    for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
    const bits = ((mask << 10) | rest) ^ 0x5412;
    const bit = (i) => ((bits >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  format(0);

  let at = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      for (const x of [right, right - 1]) {
        const y = ((right + 1) & 2) === 0 ? size - 1 - step : step;
        if (fixed[y][x] || at >= bytes.length * 8) continue;
        dark[y][x] = ((bytes[at >>> 3] >>> (7 - (at & 7))) & 1) === 1;
        at += 1;
      }
    }
  }

  const invert = (mask) => {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (!fixed[y][x] && MASKS[mask](x, y)) dark[y][x] = !dark[y][x];
      }
    }
  };
  let best = { mask: 0, cost: Number.POSITIVE_INFINITY };
  for (let mask = 0; mask < 8; mask++) {
    invert(mask);
    format(mask);
    const price = cost(dark);
    if (price < best.cost) best = { mask, cost: price };
    invert(mask);
  }
  invert(best.mask);
  format(best.mask);
  return dark;
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (_, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** How hard it would be to read. */
function cost(dark) {
  const size = dark.length;
  const rows = dark.map((row) => row.map((d) => (d ? '1' : '0')).join(''));
  const columns = rows.map((_, x) => rows.map((row) => row[x]).join(''));
  let sum = 0;
  for (const line of [...rows, ...columns]) {
    for (const run of line.match(/1+|0+/g)) if (run.length >= 5) sum += run.length - 2;
    for (let i = 0; i + 11 <= size; i++) {
      const part = line.slice(i, i + 11);
      if (part === '10111010000' || part === '00001011101') sum += 40;
    }
  }
  for (let y = 0; y + 1 < size; y++) {
    for (let x = 0; x + 1 < size; x++) {
      const same = dark[y][x] === dark[y][x + 1];
      if (same && dark[y][x] === dark[y + 1][x] && dark[y][x] === dark[y + 1][x + 1]) sum += 3;
    }
  }
  const share = rows.join('').replaceAll('0', '').length / (size * size);
  return sum + 10 * Math.floor(Math.abs(share * 100 - 50) / 5);
}

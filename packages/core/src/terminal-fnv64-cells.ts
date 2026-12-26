/**
 * #1000: FNV-1a64 over canonical cell bytes, one step a cell instead of one a
 * byte, with the same digest.
 *
 * One byte takes the state h to (h ^ b)·P mod 2^64. The xor changes only the
 * low byte l of h, by an amount fixed by l and b, so a whole byte string of
 * length n takes h to h·P^n + T[l]: T has 256 entries, fixed by the bytes. A
 * cell's canonical encoding is about 67 bytes and a terminal shows few distinct
 * characters and styles, so each common one gets a table, filled one entry at a
 * time by the byte loop as states reach it. A run of 2^k equal cells is a byte
 * string too; its table is filled by applying the run of half its length twice.
 */

/** The most tables held; each is about 2.3 KiB when used. When full they start over. */
export const FNV64_CELL_TABLE_LIMIT = 1_024;

const PRIME_LOW = 0x1b3;

/** FNV-1a64 byte by byte, from a state given and returned as low and high words. */
export function fnv64Bytes(
  low: number,
  high: number,
  bytes: Uint8Array,
): [low: number, high: number] {
  for (let index = 0; index < bytes.length; index += 1) {
    const mixed = (low ^ bytes[index]!) >>> 0;
    const product = mixed * PRIME_LOW;
    high = (Math.imul(high, PRIME_LOW) + Math.floor(product / 0x1_0000_0000) + (mixed << 8)) >>> 0;
    low = product >>> 0;
  }
  return [low >>> 0, high >>> 0];
}

export class Fnv64CellTables {
  size = 0;
  /** P^n mod 2^64 for each table's byte count n, low then high word. */
  multipliers = new Uint32Array(2 * 64);
  /** T, low then high word, 256 pairs a table. */
  tables = new Uint32Array(512 * 64);
  filled = new Uint8Array(256 * 64);
  /** The table of twice as many equal cells, or -1. */
  doubled = new Int32Array(64).fill(-1);
  readonly #bytes: (Uint8Array | null)[] = [];
  readonly #half: number[] = [];

  /** No new strings then; doubling a table that exists may still go past it. */
  get full(): boolean {
    return this.size >= FNV64_CELL_TABLE_LIMIT;
  }

  clear(): void {
    this.filled.fill(0, 0, this.size * 256);
    this.doubled.fill(-1);
    this.#bytes.length = 0;
    this.#half.length = 0;
    this.size = 0;
  }

  add(bytes: Uint8Array): number {
    let low = 1;
    let high = 0;
    for (let index = 0; index < bytes.length; index += 1) {
      const product = low * PRIME_LOW;
      high = (Math.imul(high, PRIME_LOW) + Math.floor(product / 0x1_0000_0000) + (low << 8)) >>> 0;
      low = product >>> 0;
    }
    return this.#push(low, high, bytes, -1);
  }

  /** The table for two of `id`'s byte strings; made on first use. */
  double(id: number): number {
    const known = this.doubled[id]!;
    if (known >= 0) return known;
    const [low, high] = this.#product(
      this.multipliers[2 * id]!,
      this.multipliers[2 * id + 1]!,
      this.multipliers[2 * id]!,
      this.multipliers[2 * id + 1]!,
    );
    const next = this.#push(low, high, null, id);
    this.doubled[id] = next;
    return next;
  }

  /** Computes T[l] of a table: the string's result from state l, less l·P^n. */
  fill(id: number, l: number): void {
    let low = l;
    let high = 0;
    const bytes = this.#bytes[id];
    if (bytes) [low, high] = fnv64Bytes(low, high, bytes);
    else
      for (let pass = 0; pass < 2; pass += 1) [low, high] = this.apply(this.#half[id]!, low, high);
    const [baseLow, baseHigh] = this.#product(
      l,
      0,
      this.multipliers[2 * id]!,
      this.multipliers[2 * id + 1]!,
    );
    const at = 512 * id + 2 * l;
    this.tables[at] = low - baseLow;
    this.tables[at + 1] = high - baseHigh - (low < baseLow ? 1 : 0);
    this.filled[256 * id + l] = 1;
  }

  /** The state after one of `id`'s byte strings. The row reader inlines this. */
  apply(id: number, low: number, high: number): [number, number] {
    const l = low & 0xff;
    if (this.filled[256 * id + l] === 0) this.fill(id, l);
    const [productLow, productHigh] = this.#product(
      low,
      high,
      this.multipliers[2 * id]!,
      this.multipliers[2 * id + 1]!,
    );
    const at = 512 * id + 2 * l;
    const sum = productLow + this.tables[at]!;
    return [sum >>> 0, (productHigh + this.tables[at + 1]! + (sum > 0xffffffff ? 1 : 0)) >>> 0];
  }

  /** a·b mod 2^64, by 16-bit halves of the low words. */
  #product(aLow: number, aHigh: number, bLow: number, bHigh: number): [number, number] {
    const a0 = aLow & 0xffff;
    const a1 = aLow >>> 16;
    const b0 = bLow & 0xffff;
    const b1 = bLow >>> 16;
    const middle = a0 * b1 + a1 * b0 + ((a0 * b0) >>> 16);
    return [
      Math.imul(aLow, bLow) >>> 0,
      (a1 * b1 +
        Math.floor(middle / 0x1_0000) +
        (Math.imul(aHigh, bLow) >>> 0) +
        (Math.imul(aLow, bHigh) >>> 0)) >>>
        0,
    ];
  }

  #push(low: number, high: number, bytes: Uint8Array | null, half: number): number {
    const id = this.size;
    if (id === this.doubled.length) this.#grow();
    this.multipliers[2 * id] = low;
    this.multipliers[2 * id + 1] = high;
    this.doubled[id] = -1;
    this.#bytes[id] = bytes;
    this.#half[id] = half;
    this.size = id + 1;
    return id;
  }

  #grow(): void {
    const capacity = this.doubled.length * 2;
    const multipliers = new Uint32Array(2 * capacity);
    multipliers.set(this.multipliers);
    const tables = new Uint32Array(512 * capacity);
    tables.set(this.tables);
    const filled = new Uint8Array(256 * capacity);
    filled.set(this.filled);
    const doubled = new Int32Array(capacity).fill(-1);
    doubled.set(this.doubled);
    this.multipliers = multipliers;
    this.tables = tables;
    this.filled = filled;
    this.doubled = doubled;
  }
}

// T13 write claims (spec 4.1): the first iteration of a `parallel for` to write a workspace file claims it until
// the loop ends; a write by an iteration that is neither the holder, an ancestor nor a descendant conflicts.
// Keys are the guard's canonical path keys (paths.ts), so path variants map to one claim.

export type IterationPath = readonly number[];

/** True when `a` is a prefix of `b` (the same path counts). */
function isPrefix(a: IterationPath, b: IterationPath): boolean {
  if (a.length > b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export class WriteClaims {
  private readonly holders = new Map<string, number[]>();

  /** Number of claimed files. */
  get size(): number {
    return this.holders.size;
  }

  /** The iteration path holding `key`, if any (a copy). */
  holder(key: string): number[] | undefined {
    const h = this.holders.get(key);
    return h ? [...h] : undefined;
  }

  /** The keys held by exactly `path` (T17: the journal records them per effect so resume can claim them again). */
  heldBy(path: IterationPath): string[] {
    const out: string[] = [];
    for (const [key, h] of this.holders) {
      if (h.length === path.length && h.every((x, i) => x === path[i])) out.push(key);
    }
    return out;
  }

  /**
   * A write of `key` by iteration `path`. Returns null when allowed (claiming it, or moving the claim to the
   * deeper of two related paths), or the conflicting holder's path. An empty path never claims.
   */
  claim(key: string, path: IterationPath): number[] | null {
    if (path.length === 0) return null;
    const h = this.holders.get(key);
    if (!h) {
      this.holders.set(key, [...path]);
      return null;
    }
    if (isPrefix(h, path)) {
      if (path.length > h.length) this.holders.set(key, [...path]);
      return null;
    }
    if (isPrefix(path, h)) return null;
    return [...h];
  }

  /**
   * A `parallel for` ended. `parent` is the iteration path that holds the loop ([] = top level). Claims held by
   * descendants of `parent` pass up to `parent`; at top level ([]) they are dropped.
   */
  endLoop(parent: IterationPath): void {
    for (const [key, h] of [...this.holders]) {
      if (h.length <= parent.length || !isPrefix(parent, h)) continue;
      if (parent.length === 0) this.holders.delete(key);
      else this.holders.set(key, [...parent]);
    }
  }
}

export class WriteConflict extends Error {
  readonly kind = "WriteConflict" as const;
  constructor(detail: string) {
    super(detail.startsWith("WriteConflict") ? detail : `WriteConflict: ${detail}`);
    this.name = "WriteConflict";
  }
}

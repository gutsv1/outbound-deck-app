// CR-8: counts the D1 statements an invocation executes, the unit
// Cloudflare's "queries per Worker invocation" limit is assumed to count
// (each statement of a batch counted on its own -- the conservative
// reading of developers.cloudflare.com/d1/platform/limits/).

const REAL = Symbol("real");

type Wrapped = D1PreparedStatement & { [REAL]: D1PreparedStatement };

export interface D1Counter {
  db: D1Database;
  count: number;
  reset(): void;
}

export function countingD1(real: D1Database): D1Counter {
  const c: D1Counter = { db: undefined as unknown as D1Database, count: 0, reset: () => { c.count = 0; } };
  const wrap = (s: D1PreparedStatement): Wrapped => {
    const w = {
      [REAL]: s,
      bind: (...v: unknown[]) => wrap(s.bind(...v)),
      first: (col?: string) => { c.count += 1; return col === undefined ? s.first() : s.first(col); },
      run: () => { c.count += 1; return s.run(); },
      all: () => { c.count += 1; return s.all(); },
      raw: (o?: { columnNames?: boolean }) => { c.count += 1; return s.raw(o as never); },
    };
    return w as unknown as Wrapped;
  };
  c.db = {
    prepare: (q: string) => wrap(real.prepare(q)),
    batch: (stmts: D1PreparedStatement[]) => {
      c.count += stmts.length;
      return real.batch(stmts.map((s) => (s as Wrapped)[REAL] ?? s));
    },
    exec: (q: string) => { c.count += 1; return real.exec(q); },
    dump: () => real.dump(),
    withSession: (...a: unknown[]) => (real as unknown as { withSession: (...x: unknown[]) => unknown }).withSession(...a),
  } as unknown as D1Database;
  return c;
}

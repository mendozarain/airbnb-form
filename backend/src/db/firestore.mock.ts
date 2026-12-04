import { FirestoreDb } from "./firestore.js";

type StoredDoc = Record<string, unknown>;

export function createMemoryFirestoreDb() {
  const store = new Map<string, Map<string, StoredDoc>>();

  const getCol = (name: string) => {
    let col = store.get(name);
    if (!col) {
      col = new Map();
      store.set(name, col);
    }
    return col;
  };

  const makeDocRef = (colName: string, id: string) => ({
    id,
    path: `${colName}/${id}`,
    get() {
      const data = getCol(colName).get(id);
      return Promise.resolve({
        id,
        ref: makeDocRef(colName, id),
        exists: data !== undefined,
        data: () => (data ? structuredClone(data) : undefined)
      });
    },
    set(data: StoredDoc) {
      getCol(colName).set(id, structuredClone(data));
      return Promise.resolve();
    },
    create(data: StoredDoc) {
      const col = getCol(colName);
      if (col.has(id)) {
        const err = new Error("ALREADY_EXISTS") as Error & { code: number };
        err.code = 6;
        return Promise.reject(err);
      }
      col.set(id, structuredClone(data));
      return Promise.resolve();
    },
    update(patch: Record<string, unknown>) {
      const col = getCol(colName);
      const existing = col.get(id);
      if (!existing) return Promise.reject(new Error(`NOT_FOUND: ${colName}/${id}`));
      const next = structuredClone(existing);
      for (const [k, v] of Object.entries(patch)) {
        applyDotPath(next, k, v);
      }
      col.set(id, next);
      return Promise.resolve();
    },
    delete() {
      getCol(colName).delete(id);
      return Promise.resolve();
    }
  });

  type Filter = { field: string; op: string; value: unknown };
  const makeQuery = (
    colName: string,
    filters: Filter[] = [],
    order?: { field: string; dir: "asc" | "desc" },
    lim?: number
  ) => ({
    where(field: string, op: string, value: unknown) {
      return makeQuery(colName, [...filters, { field, op, value }], order, lim);
    },
    orderBy(field: string, dir: "asc" | "desc" = "asc") {
      return makeQuery(colName, filters, { field, dir }, lim);
    },
    limit(n: number) {
      return makeQuery(colName, filters, order, n);
    },
    get() {
      const col = getCol(colName);
      let entries = [...col.entries()].filter(([, doc]) =>
        filters.every((f) => matchesFilter(readDotPath(doc, f.field), f.op, f.value))
      );
      if (order) {
        entries.sort(([, a], [, b]) => {
          const av = readDotPath(a, order.field);
          const bv = readDotPath(b, order.field);
          const cmp = toComparable(av).localeCompare(toComparable(bv));
          return order.dir === "desc" ? -cmp : cmp;
        });
      }
      if (lim !== undefined) entries = entries.slice(0, lim);
      const docs = entries.map(([id, data]) => ({
        id,
        ref: makeDocRef(colName, id),
        exists: true,
        data: () => structuredClone(data)
      }));
      return Promise.resolve({ docs, empty: docs.length === 0, size: docs.length });
    }
  });

  const firestore = {
    collection(name: string) {
      return {
        doc: (id: string) => makeDocRef(name, id),
        ...makeQuery(name)
      };
    },
    async getAll(...refs: Array<ReturnType<typeof makeDocRef>>) {
      return Promise.all(refs.map((ref) => ref.get()));
    },
    batch() {
      const ops: Array<() => Promise<void>> = [];
      return {
        set(ref: ReturnType<typeof makeDocRef>, data: StoredDoc) {
          ops.push(() => ref.set(data));
        },
        update(ref: ReturnType<typeof makeDocRef>, patch: Record<string, unknown>) {
          ops.push(() => ref.update(patch));
        },
        delete(ref: ReturnType<typeof makeDocRef>) {
          ops.push(() => ref.delete());
        },
        async commit() {
          for (const op of ops) await op();
        }
      };
    },
    async runTransaction<T>(
      fn: (tx: {
        get: (ref: ReturnType<typeof makeDocRef>) => ReturnType<ReturnType<typeof makeDocRef>["get"]>;
        set: (ref: ReturnType<typeof makeDocRef>, data: StoredDoc) => void;
        update: (ref: ReturnType<typeof makeDocRef>, patch: Record<string, unknown>) => void;
        delete: (ref: ReturnType<typeof makeDocRef>) => void;
      }) => Promise<T>
    ) {
      const ops: Array<() => Promise<void>> = [];
      const tx = {
        get: (ref: ReturnType<typeof makeDocRef>) => ref.get(),
        set: (ref: ReturnType<typeof makeDocRef>, data: StoredDoc) => {
          ops.push(() => ref.set(data));
        },
        update: (ref: ReturnType<typeof makeDocRef>, patch: Record<string, unknown>) => {
          ops.push(() => ref.update(patch));
        },
        delete: (ref: ReturnType<typeof makeDocRef>) => {
          ops.push(() => ref.delete());
        }
      };
      const result = await fn(tx);
      for (const op of ops) await op();
      return result;
    }
  };

  return {
    db: new FirestoreDb(firestore as never),
    store
  };
}

function readDotPath(obj: Record<string, unknown>, path: string): unknown {
  return path.split(".").reduce<unknown>((acc, key) => {
    if (acc && typeof acc === "object") return (acc as Record<string, unknown>)[key];
    return undefined;
  }, obj);
}

function applyDotPath(obj: Record<string, unknown>, path: string, value: unknown) {
  const parts = path.split(".");
  let cursor = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    if (!cursor[key] || typeof cursor[key] !== "object") cursor[key] = {};
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]] = structuredClone(value);
}

function toComparable(value: unknown) {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return "";
}

function matchesFilter(actual: unknown, op: string, expected: unknown) {
  if (op === "==") return actual === expected;
  if (op === "in" && Array.isArray(expected)) return expected.includes(actual);
  if (op === "<") return String(actual) < String(expected);
  if (op === "<=") return String(actual) <= String(expected);
  if (op === ">") return String(actual) > String(expected);
  if (op === ">=") return String(actual) >= String(expected);
  return false;
}

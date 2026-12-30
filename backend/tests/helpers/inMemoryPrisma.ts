import crypto from "crypto";
import { Prisma } from "@prisma/client";

type Row = Record<string, any>;

function cuidLike(prefix = "c"): string {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

function makeP2002Error(target: string): Error & { code: string; meta: { target: string } } {
  const err = new Error(`Unique constraint failed on ${target}`) as Error & {
    code: string;
    meta: { target: string };
  };
  err.code = "P2002";
  err.meta = { target };
  return err;
}

function makeP2025Error(model: string): Error & { code: string } {
  const err = new Error(`Record not found in ${model}`) as Error & { code: string };
  err.code = "P2025";
  return err;
}

function cloneRow<T>(val: T): T {
  if (val === null || val === undefined) return val;
  if (typeof val === "bigint") return val;
  if (val instanceof Date) return new Date(val.getTime()) as unknown as T;
  if (Array.isArray(val)) return val.map(cloneRow) as unknown as T;
  if (typeof val === "object") {
    const out: Row = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = cloneRow(v);
    }
    return out as T;
  }
  return val;
}

function getByPath(obj: any, path: string[]): any {
  let cur = obj;
  for (const seg of path) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function matchCondition(value: any, cond: any): boolean {
  if (cond === undefined) return true;
  if (cond === null) return value === null || value === undefined;
  if (cond instanceof Date) {
    return value instanceof Date && value.getTime() === cond.getTime();
  }
  if (typeof cond !== "object" || typeof cond === "bigint") {
    return value === cond;
  }
  if ("equals" in cond) {
    if (Array.isArray(cond.path)) {
      return getByPath(value, cond.path) === cond.equals;
    }
    if (cond.mode === "insensitive" && typeof value === "string" && typeof cond.equals === "string") {
      return value.toLowerCase() === cond.equals.toLowerCase();
    }
    return value === cond.equals;
  }
  if ("in" in cond) {
    return Array.isArray(cond.in) && cond.in.includes(value);
  }
  if ("not" in cond) {
    if (cond.not === null) return value !== null && value !== undefined;
    return value !== cond.not;
  }
  if ("startsWith" in cond) {
    return typeof value === "string" && value.startsWith(cond.startsWith);
  }
  if ("contains" in cond) {
    return typeof value === "string" && value.includes(cond.contains);
  }
  if ("gte" in cond && !(value >= cond.gte)) return false;
  if ("gt" in cond && !(value > cond.gt)) return false;
  if ("lte" in cond && !(value <= cond.lte)) return false;
  if ("lt" in cond && !(value < cond.lt)) return false;
  if ("path" in cond) return true;
  return value === cond;
}

function matchesWhere(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if (v === undefined) continue;
    if (k === "OR") {
      if (!(v as Row[]).some((sub) => matchesWhere(row, sub))) return false;
      continue;
    }
    if (k === "AND") {
      if (!(v as Row[]).every((sub) => matchesWhere(row, sub))) return false;
      continue;
    }
    if (k === "NOT") {
      if (matchesWhere(row, v as Row)) return false;
      continue;
    }
    if (!matchCondition(row[k], v)) return false;
  }
  return true;
}

function sortRows(rows: Row[], orderBy: Row | Row[] | undefined): Row[] {
  if (!orderBy) return rows;
  const specs = Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((a, b) => {
    for (const spec of specs) {
      const [field, dir] = Object.entries(spec)[0];
      const av = a[field];
      const bv = b[field];
      if (av === bv) continue;
      const cmp =
        av instanceof Date && bv instanceof Date
          ? av.getTime() - bv.getTime()
          : av < bv
            ? -1
            : 1;
      return dir === "desc" ? -cmp : cmp;
    }
    return 0;
  });
}

function applySelect(row: Row | null, select?: Row): any {
  if (!row || !select) return row;
  const out: Row = {};
  for (const [k, v] of Object.entries(select)) {
    if (v) out[k] = cloneRow(row[k]);
  }
  return out;
}

function applyFieldUpdates(target: Row, data: Row): void {
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    if (v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v)) {
      if ("increment" in v) {
        const cur = target[k] ?? (typeof v.increment === "bigint" ? 0n : 0);
        target[k] = cur + v.increment;
        continue;
      }
      if ("decrement" in v) {
        const cur = target[k] ?? (typeof v.decrement === "bigint" ? 0n : 0);
        target[k] = cur - v.decrement;
        continue;
      }
      if ("set" in v) {
        target[k] = cloneRow(v.set);
        continue;
      }
    }
    target[k] = cloneRow(v);
  }
  target.updatedAt = new Date();
}

export interface RecordedRawQuery {
  sql: string;
  values: unknown[];
}

export class InMemoryPrisma {
  tables: Record<string, Row[]> = {};
  rawQueries: RecordedRawQuery[] = [];
  failNextRaw = false;
  private locks = new Map<string, Promise<void>>();

  user = this.makeDelegate("User", {
    uniques: [["id"], ["email"], ["handle"], ["smartWalletAddress"], ["phone"]],
    defaults: () => ({
      role: "USER",
      kycTier: "TIER_1",
      isEmailVerified: false,
      isSandbox: false,
      walletDeployed: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
  });

  refreshSession = this.makeDelegate("RefreshSession", {
    uniques: [["id"], ["tokenHash"]],
    defaults: () => ({ revokedAt: null, createdAt: new Date() }),
    include: (row, inc) => {
      if (inc?.user) {
        row.user = cloneRow(this.findIn("User", (r) => r.id === row.userId));
      }
    },
  });

  otpChallenge = this.makeDelegate("OtpChallenge", {
    uniques: [["id"]],
    defaults: () => ({ attempts: 0, maxAttempts: 5, consumedAt: null, createdAt: new Date() }),
  });

  ledgerAccount = this.makeDelegate("LedgerAccount", {
    uniques: [["id"], ["code"]],
    defaults: () => ({
      ownerUserId: null,
      allowNegative: false,
      cachedBalance: 0n,
      version: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
  });

  journalEntry = this.makeDelegate("JournalEntry", {
    uniques: [["id"], ["idempotencyKey"]],
    defaults: () => ({ intentId: null, txHash: null, createdAt: new Date() }),
    onCreate: (row, data) => {
      const nested = data?.lines?.create;
      if (Array.isArray(nested)) {
        for (const l of nested) {
          this.rows("JournalLine").push({
            id: cuidLike("jl"),
            entryId: row.id,
            accountId: l.accountId,
            direction: l.direction,
            amount: l.amount,
            currency: l.currency,
            createdAt: new Date(),
          });
        }
      }
    },
    include: (row, inc) => {
      if (inc?.lines) {
        const lines = this.rows("JournalLine")
          .filter((l) => l.entryId === row.id)
          .map((l) => {
            const copy = cloneRow(l);
            if (typeof inc.lines === "object" && inc.lines.include?.account) {
              copy.account = cloneRow(this.findIn("LedgerAccount", (a) => a.id === l.accountId));
            }
            return copy;
          });
        row.lines = lines;
      }
    },
  });

  journalLine = this.makeDelegate("JournalLine", {
    uniques: [["id"]],
    defaults: () => ({ createdAt: new Date() }),
    include: (row, inc) => {
      if (inc?.entry) {
        row.entry = cloneRow(this.findIn("JournalEntry", (e) => e.id === row.entryId)) ?? null;
      }
      if (inc?.account) {
        row.account = cloneRow(this.findIn("LedgerAccount", (a) => a.id === row.accountId)) ?? null;
      }
    },
  });

  paymentIntent = this.makeDelegate("PaymentIntent", {
    uniques: [["id"], ["idempotencyKey"], ["providerRef"]],
    defaults: () => ({
      status: "INITIATED",
      feeUsdc: 0n,
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
    include: (row, inc) => {
      if (inc?.timelineEvents) {
        let events = this.rows("IntentTimelineEvent")
          .filter((e) => e.intentId === row.id)
          .map(cloneRow);
        if (typeof inc.timelineEvents === "object" && inc.timelineEvents.orderBy) {
          events = sortRows(events, inc.timelineEvents.orderBy);
        }
        row.timelineEvents = events;
      }
      if (inc?.exception) {
        row.exception = cloneRow(this.findIn("OpsException", (e) => e.intentId === row.id)) ?? null;
      }
      if (inc?.user) {
        const u = cloneRow(this.findIn("User", (x) => x.id === row.userId));
        row.user = typeof inc.user === "object" && inc.user.select ? applySelect(u, inc.user.select) : u;
      }
    },
  });

  intentTimelineEvent = this.makeDelegate("IntentTimelineEvent", {
    uniques: [["id"]],
    defaults: () => ({ createdAt: new Date() }),
  });

  outboxEvent = this.makeDelegate("OutboxEvent", {
    uniques: [["id"], ["dedupeKey"]],
    defaults: () => ({
      status: "PENDING",
      attempts: 0,
      maxAttempts: 5,
      nextRunAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
  });

  webhookReceipt = this.makeDelegate("WebhookReceipt", {
    uniques: [["id"], ["provider", "externalEventId"]],
    defaults: () => ({ createdAt: new Date() }),
  });

  invoice = this.makeDelegate("Invoice", {
    uniques: [["id"], ["slug"], ["chainInvoiceId"]],
    defaults: () => ({
      status: "OPEN",
      feeUsdc: 0n,
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
    include: (row, inc) => {
      if (inc?.payeeUser) {
        const u = cloneRow(this.findIn("User", (x) => x.id === row.payeeUserId));
        row.payeeUser =
          typeof inc.payeeUser === "object" && inc.payeeUser.select
            ? applySelect(u, inc.payeeUser.select)
            : u;
      }
    },
  });

  aIAgent = this.makeDelegate("AIAgent", {
    uniques: [["id"], ["sessionKeyAddress"]],
    defaults: () => ({
      spentTodayUsdc: 0n,
      windowResetAt: new Date(),
      active: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
  });

  credential = this.makeDelegate("Credential", {
    uniques: [["id"], ["tokenId"]],
    defaults: () => ({
      isSoulbound: true,
      revoked: false,
      createdAt: new Date(),
    }),
    include: (row, inc) => {
      if (inc?.user) {
        const u = cloneRow(this.findIn("User", (x) => x.id === row.userId));
        row.user = typeof inc.user === "object" && inc.user.select ? applySelect(u, inc.user.select) : u;
      }
    },
  });

  opsException = this.makeDelegate("OpsException", {
    uniques: [["id"], ["intentId"]],
    defaults: () => ({
      severity: "MEDIUM",
      status: "OPEN",
      createdAt: new Date(),
    }),
    include: (row, inc) => {
      if (inc?.intent) {
        const i = cloneRow(this.findIn("PaymentIntent", (x) => x.id === row.intentId));
        row.intent =
          typeof inc.intent === "object" && inc.intent.select ? applySelect(i, inc.intent.select) : i;
      }
    },
  });

  systemConfig = this.makeDelegate("SystemConfig", {
    uniques: [["key"]],
    defaults: () => ({ updatedAt: new Date() }),
    idField: "key",
  });

  auditLog = this.makeDelegate("AuditLog", {
    uniques: [["id"]],
    defaults: () => ({ createdAt: new Date() }),
    include: (row, inc) => {
      if (inc?.actor) {
        const u = cloneRow(this.findIn("User", (x) => x.id === row.actorId));
        row.actor =
          typeof inc.actor === "object" && inc.actor.select ? applySelect(u, inc.actor.select) : u;
      }
    },
  });

  indexerCursor = this.makeDelegate("IndexerCursor", {
    uniques: [["id"], ["chainId", "contractName"]],
    defaults: () => ({ updatedAt: new Date() }),
  });

  solvencySnapshot = this.makeDelegate("SolvencySnapshot", {
    uniques: [["id"]],
    defaults: () => ({ createdAt: new Date() }),
  });

  reset(): void {
    this.tables = {};
    this.rawQueries = [];
    this.failNextRaw = false;
    this.locks.clear();
  }

  rows(model: string): Row[] {
    if (!this.tables[model]) this.tables[model] = [];
    return this.tables[model];
  }

  private findIn(model: string, pred: (r: Row) => boolean): Row | undefined {
    return this.rows(model).find(pred);
  }

  private checkUniques(model: string, uniques: string[][], candidate: Row, ignoreRef?: Row): void {
    const existingRows = this.rows(model);
    for (const cols of uniques) {
      const vals = cols.map((c) => candidate[c]);
      if (vals.some((v) => v === undefined || v === null)) continue;
      for (const other of existingRows) {
        if (other === ignoreRef) continue;
        if (cols.every((c, idx) => other[c] === vals[idx])) {
          throw makeP2002Error(cols.join(","));
        }
      }
    }
  }

  private normalizeUniqueWhere(where: Row): Row {
    const out: Row = {};
    for (const [k, v] of Object.entries(where)) {
      if (v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v)) {
        Object.assign(out, v);
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  private makeDelegate(
    model: string,
    cfg: {
      uniques: string[][];
      defaults: () => Row;
      idField?: string;
      onCreate?: (row: Row, rawData: Row) => void;
      include?: (row: Row, inc: Row) => void;
    }
  ) {
    const idField = cfg.idField ?? "id";
    const format = (row: Row | null, args?: Row) => {
      if (!row) return null;
      const copy = cloneRow(row);
      if (args?.include && cfg.include) cfg.include(copy, args.include);
      if (args?.select) return applySelect(copy, args.select);
      return copy;
    };

    const createRow = (data: Row) => {
      const row: Row = { ...cfg.defaults() };
      if (idField === "id" && !data.id) row.id = cuidLike(model.slice(0, 2).toLowerCase());
      for (const [k, v] of Object.entries(data)) {
        if (k === "lines" && v && typeof v === "object" && "create" in v) continue;
        row[k] = cloneRow(v);
      }
      this.checkUniques(model, cfg.uniques, row);
      this.rows(model).push(row);
      cfg.onCreate?.(row, data);
      return row;
    };

    return {
      create: async (args: Row) => format(createRow(args.data), args),
      createMany: async (args: { data: Row[] }) => {
        for (const d of args.data) createRow(d);
        return { count: args.data.length };
      },
      findUnique: async (args: Row) => {
        const w = this.normalizeUniqueWhere(args.where);
        const found = this.findIn(model, (r) => matchesWhere(r, w)) ?? null;
        return format(found, args);
      },
      findUniqueOrThrow: async (args: Row) => {
        const w = this.normalizeUniqueWhere(args.where);
        const found = this.findIn(model, (r) => matchesWhere(r, w));
        if (!found) throw makeP2025Error(model);
        return format(found, args);
      },
      findFirst: async (args: Row = {}) => {
        let list = this.rows(model).filter((r) => matchesWhere(r, args.where));
        list = sortRows(list, args.orderBy);
        return format(list[0] ?? null, args);
      },
      findMany: async (args: Row = {}) => {
        let list = this.rows(model).filter((r) => matchesWhere(r, args.where));
        list = sortRows(list, args.orderBy);
        if (typeof args.skip === "number") list = list.slice(args.skip);
        if (typeof args.take === "number") list = list.slice(0, args.take);
        return list.map((r) => format(r, args));
      },
      update: async (args: Row) => {
        const w = this.normalizeUniqueWhere(args.where);
        const found = this.findIn(model, (r) => matchesWhere(r, w));
        if (!found) throw makeP2025Error(model);
        const trial = cloneRow(found);
        applyFieldUpdates(trial, args.data);
        this.checkUniques(model, cfg.uniques, trial, found);
        applyFieldUpdates(found, args.data);
        return format(found, args);
      },
      updateMany: async (args: Row) => {
        const list = this.rows(model).filter((r) => matchesWhere(r, args.where));
        for (const r of list) applyFieldUpdates(r, args.data);
        return { count: list.length };
      },
      upsert: async (args: Row) => {
        const w = this.normalizeUniqueWhere(args.where);
        const found = this.findIn(model, (r) => matchesWhere(r, w));
        if (found) {
          applyFieldUpdates(found, args.update);
          return format(found, args);
        }
        return format(createRow(args.create), args);
      },
      delete: async (args: Row) => {
        const w = this.normalizeUniqueWhere(args.where);
        const idx = this.rows(model).findIndex((r) => matchesWhere(r, w));
        if (idx === -1) throw makeP2025Error(model);
        const [removed] = this.rows(model).splice(idx, 1);
        return format(removed, args);
      },
      deleteMany: async (args: Row = {}) => {
        const removed = this.rows(model).filter((r) => matchesWhere(r, args.where));
        this.tables[model] = this.rows(model).filter((r) => !matchesWhere(r, args.where));
        if (model === "JournalEntry" && removed.length > 0) {
          const ids = new Set(removed.map((r) => r.id));
          this.tables["JournalLine"] = this.rows("JournalLine").filter((l) => !ids.has(l.entryId));
        }
        return { count: removed.length };
      },
      count: async (args: Row = {}) => {
        return this.rows(model).filter((r) => matchesWhere(r, args.where)).length;
      },
      aggregate: async (args: Row = {}) => {
        const list = this.rows(model).filter((r) => matchesWhere(r, args.where));
        const res: Row = {};
        if (args._sum) {
          res._sum = {};
          for (const f of Object.keys(args._sum)) {
            let acc: bigint | number | null = null;
            for (const r of list) {
              const v = r[f];
              if (v === null || v === undefined) continue;
              if (acc === null) acc = v;
              else acc = (acc as any) + v;
            }
            res._sum[f] = acc;
          }
        }
        if (args._max) {
          res._max = {};
          for (const f of Object.keys(args._max)) {
            let maxVal: any = null;
            for (const r of list) {
              const v = r[f];
              if (v === null || v === undefined) continue;
              if (maxVal === null || v > maxVal) maxVal = v;
            }
            res._max[f] = maxVal;
          }
        }
        if (args._count) {
          res._count = {};
          for (const f of Object.keys(args._count)) {
            res._count[f] = list.filter((r) => r[f] !== null && r[f] !== undefined).length;
          }
        }
        return res;
      },
    };
  }

  async $queryRaw(strings: TemplateStringsArray | Prisma.Sql, ...values: unknown[]): Promise<any> {
    if (this.failNextRaw) {
      throw new Error("Simulated Postgres connection failure");
    }
    const sqlText = Array.isArray(strings)
      ? strings.join("?")
      : String((strings as Prisma.Sql).sql ?? strings);
    const expandedValues: unknown[] = [];
    for (const v of values) {
      if (v && typeof v === "object" && "values" in (v as any) && Array.isArray((v as any).values)) {
        expandedValues.push(...(v as any).values);
      } else {
        expandedValues.push(v);
      }
    }
    this.rawQueries.push({ sql: sqlText, values: expandedValues });
    if (/SELECT\s+1/i.test(sqlText)) {
      return [{ "?column?": 1 }];
    }
    return [];
  }

  private txChain: Promise<void> = Promise.resolve();

  async $transaction<T>(input: ((tx: this) => Promise<T>) | Array<Promise<T>>): Promise<T | T[]> {
    if (Array.isArray(input)) {
      return Promise.all(input);
    }
    // Snapshot for rollback on error + serialize critical sections like Postgres row locks
    const run = async () => {
      const snapshot = cloneRow(this.tables);
      try {
        return await input(this);
      } catch (err) {
        this.tables = snapshot;
        throw err;
      }
    };
    const prev = this.txChain;
    let release!: () => void;
    this.txChain = new Promise<void>((res) => {
      release = res;
    });
    await prev;
    try {
      return await run();
    } finally {
      release();
    }
  }
}

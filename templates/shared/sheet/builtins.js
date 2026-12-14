// sheet/builtins.js: the functions that every sheet has (formula.js calls them). An argument is one value or a range: a list of rows, each a
// list of values. A function answers a value, or an error. IF, IFS and IFERROR are in formula.js: they work out only
// the branch that they take. A document adds its own functions in its functions.js; a name there wins over one here.

import { E, isErr, literal, lookFrom, format, num, serial, dateOf, text } from "./core.js";

const isRange = Array.isArray;
/** Every value of the arguments, ranges opened. */
const flat = (args) => args.flatMap((a) => (isRange(a) ? a.flat() : [a]));
/** The numbers of the arguments: a range gives only its numbers; a single value must read as a number. */
function nums(args) {
  const out = [];
  for (const a of args) {
    if (isRange(a)) {
      for (const row of a)
        for (const v of row) {
          if (isErr(v)) return v;
          if (typeof v == "number") out.push(v);
        }
    } else if (a != null && a !== "") {
      const n = num(a);
      if (isErr(n)) return n;
      out.push(n);
    }
  }
  return out;
}
const one = (v) => (isRange(v) ? (v[0]?.[0] ?? null) : v);
const sum = (n) => n.reduce((a, b) => a + b, 0);
/** A function of the arguments' numbers. */
const agg =
  (f) =>
  (...args) => {
    const n = nums(args);
    return isErr(n) ? n : f(n);
  };
/** A function of numbers, one for each argument: an error in one is the answer. */
const math =
  (f, defaults = []) =>
  (...args) => {
    const n = [];
    for (let i = 0; i < Math.max(args.length, f.length); i++) {
      // (An argument left out, or left empty where there is a default, takes the default.)
      const v = args[i] === undefined || (args[i] === null && defaults[i] !== undefined) ? defaults[i] : num(one(args[i]));
      if (v === undefined) return E("#VALUE!", "An argument is missing.");
      if (isErr(v)) return v;
      n.push(v);
    }
    return f(...n);
  };
/** A function of texts. */
const str =
  (f) =>
  (...args) => {
    const vals = args.map(one);
    return vals.find(isErr) ?? f(...vals);
  };
const round = (v, places, how) => {
  const p = 10 ** Math.trunc(places);
  const x = v * p;
  return (
    (how == "up"
      ? Math.sign(x) * Math.ceil(Math.abs(x) - 1e-9)
      : how == "down"
        ? Math.trunc(x + Math.sign(x) * 1e-9)
        : Math.sign(x) * Math.round(Math.abs(x) + 1e-9)) / p
  );
};
const NA = () => E("#N/A", "No match was found.");
/** AND and OR: of the true-or-false values and numbers of the arguments. A range's empty cells and texts do not count. */
function logic(args, f) {
  const all = flat(args);
  const bad = all.find(isErr);
  if (bad) return bad;
  const vals = all.filter((v) => typeof v == "boolean" || typeof v == "number");
  return vals.length ? f(vals) : E("#VALUE!", "There is no true or false value.");
}

/** Whether two values are the same for a lookup or a condition: texts without regard to capitals. */
const same = (a, b) =>
  typeof a == "string" && typeof b == "string"
    ? a.toLowerCase() == b.toLowerCase()
    : a === b || (a == null && b === "") || (a === "" && b == null);
const order = (a, b) =>
  typeof a == "number" && typeof b == "number"
    ? a - b
    : text(a).toLowerCase() < text(b).toLowerCase()
      ? -1
      : text(a).toLowerCase() > text(b).toLowerCase()
        ? 1
        : 0;

/** A condition of SUMIF and COUNTIF as a test: ">5", "<=3", "<>x", "ap*", or a value to equal. */
function test(crit) {
  crit = one(crit);
  if (typeof crit != "string") return (v) => same(v, crit) || (crit == null && v == null);
  const m = /^(<=|>=|<>|<|>|=)?(.*)$/s.exec(crit);
  const op = m[1] || "=",
    want = literal(m[2]).v;
  if (op == "=" || op == "<>") {
    const wild = typeof want == "string" && /[*?]/.test(want);
    const re =
      wild &&
      new RegExp(
        "^" +
          want
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replace(/\*/g, ".*")
            .replace(/\?/g, ".") +
          "$",
        "is"
      );
    const eq = (v) => (wild ? typeof v == "string" && re.test(v) : want == null ? v == null || v === "" : same(v, want));
    return op == "=" ? eq : (v) => !eq(v);
  }
  return (v) => {
    if (v == null || typeof v != typeof want) return false;
    const d = order(v, want);
    return op == "<" ? d < 0 : op == ">" ? d > 0 : op == "<=" ? d <= 0 : d >= 0;
  };
}
const sameSize = (a, b) => a.length == b.length && (a[0]?.length ?? 0) == (b[0]?.length ?? 0);
/**
 * The cells of ranges of one size, side by side: SUMIFS's rows. `pairs` is [range, condition, range, condition, …];
 * `sums`: the range to add up, of the same size. A condition that is an error is the answer.
 */
function matches(pairs, sums) {
  const ranges = [],
    tests = [];
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    if (!isRange(pairs[i])) return E("#VALUE!", "A condition needs a range.");
    if (isErr(one(pairs[i + 1]))) return one(pairs[i + 1]);
    if (!sameSize(pairs[i], isRange(sums) ? sums : pairs[0])) return E("#VALUE!", "The ranges are not the same size.");
    ranges.push(pairs[i].flat());
    tests.push(test(pairs[i + 1]));
  }
  const hit = [];
  for (let k = 0; k < (ranges[0]?.length ?? 0); k++) if (tests.every((t, i) => t(ranges[i][k]))) hit.push(k);
  return hit;
}
/** The sum and the count of the numbers at the places that met the conditions; an error there is the answer. */
const sumAt = (range, hit, f) => {
  if (isErr(hit)) return hit;
  const cells = (isRange(range) ? range.flat() : [range]).filter((_, k) => hit.includes(k));
  const n = cells.filter((v) => typeof v == "number");
  return cells.find(isErr) ?? f(sum(n), n.length);
};

/** The place of a key in a list (from 0), or -1. how 0: equal; 1: else the last that is not larger; -1: else the first that is not smaller. */
function find(key, list, how) {
  const exact = list.findIndex((v) => same(v, key));
  if (exact >= 0 || how == 0 || key == null) return exact;
  let best = -1;
  list.forEach((v, i) => {
    if (v == null || typeof v != typeof key) return;
    const d = order(v, key);
    if (how > 0 ? d <= 0 && (best < 0 || order(v, list[best]) >= 0) : d >= 0 && (best < 0 || order(v, list[best]) < 0)) best = i;
  });
  return best;
}
const column = (range, c) => range.map((row) => row[c] ?? null);
/** A range as one list, if it is one row or one column. */
const line = (range) => (!isRange(range) ? [range] : range.length == 1 ? range[0] : range.map((row) => row[0] ?? null));

const today = () => {
  const d = new Date();
  return serial(d.getFullYear(), d.getMonth() + 1, d.getDate());
};
/** A table or nothing: a function's rows as its answer (formula.js puts them in the cells to the right and below). */
const table = (rows) => (rows.length ? rows : null);
const rowsOf = (v) => (isRange(v) ? v : [[v]]);
/** The order of two values in a sorted table: numbers, then texts, then true and false (`way` -1: each kind from its end); empty cells come last, both ways. */
const sortOrder = (a, b, way) => {
  const rank = (v) => (v == null || v === "" ? 3 : typeof v == "number" ? 0 : typeof v == "string" ? 1 : 2);
  if (rank(a) == 3 || rank(b) == 3) return rank(a) - rank(b);
  return way * (rank(a) - rank(b) || (typeof a == "boolean" ? +a - +b : order(a, b)));
};
/** A function of a date's parts. */
const date = (f) => math((n) => f(dateOf(Math.floor(n))));

export const FN = {
  SUM: agg(sum),
  AVERAGE: agg((n) => (n.length ? sum(n) / n.length : E("#DIV/0!", "There are no numbers to average."))),
  MIN: agg((n) => (n.length ? Math.min(...n) : 0)),
  MAX: agg((n) => (n.length ? Math.max(...n) : 0)),
  // (COUNT takes the numbers and passes by all the rest: a text among its arguments is no error.)
  COUNT: (...a) =>
    a.reduce(
      (n, v) =>
        n +
        (isRange(v)
          ? v.flat().filter((x) => typeof x == "number").length
          : +(typeof v == "boolean" || (v != null && v !== "" && !isErr(num(v))))),
      0
    ),
  COUNTA: (...a) => flat(a).filter((v) => v != null && v !== "").length,
  COUNTBLANK: (...a) => flat(a).filter((v) => v == null || v === "").length,
  PRODUCT: agg((n) => n.reduce((a, b) => a * b, 1)),
  MEDIAN: agg((n) => {
    if (!n.length) return E("#NUM!", "There are no numbers.");
    const s = [...n].sort((a, b) => a - b),
      h = s.length >> 1;
    return s.length & 1 ? s[h] : (s[h - 1] + s[h]) / 2;
  }),
  ROUND: math((v, places) => round(v, places), [undefined, 0]),
  ROUNDUP: math((v, places) => round(v, places, "up"), [undefined, 0]),
  ROUNDDOWN: math((v, places) => round(v, places, "down"), [undefined, 0]),
  INT: math((v) => Math.floor(v)),
  ABS: math((v) => Math.abs(v)),
  SIGN: math((v) => Math.sign(v)),
  SQRT: math((v) => (v < 0 ? E("#NUM!", "The root of a negative number.") : Math.sqrt(v))),
  POWER: math((v, p) => v ** p),
  MOD: math((v, d) => (d == 0 ? E("#DIV/0!", "Division by zero.") : v - d * Math.floor(v / d))),
  FLOOR: math((v, step) => (step == 0 ? 0 : Math.floor(v / step + 1e-9) * step), [undefined, 1]),
  CEILING: math((v, step) => (step == 0 ? 0 : Math.ceil(v / step - 1e-9) * step), [undefined, 1]),

  AND: (...a) => logic(a, (v) => v.every(Boolean)),
  OR: (...a) => logic(a, (v) => v.some(Boolean)),
  // (IFNA takes only "no match": another error stays, as a wrong reference should.)
  IFNA: (v, other = "") =>
    isRange(v) ? v.map((row) => row.map((x) => (x?.err == "#N/A" ? one(other) : x))) : v?.err == "#N/A" ? one(other) : v,
  NOT: (v) => (isErr(one(v)) ? one(v) : !one(v)),
  ISBLANK: (v) => one(v) == null || one(v) === "",
  ISNUMBER: (v) => typeof one(v) == "number",
  ISTEXT: (v) => typeof one(v) == "string" && one(v) !== "",
  ISERROR: (v) => isErr(one(v)),

  SUMIF: (range, crit, sums = range) => sumAt(sums, matches([range, crit], sums), (total) => total),
  COUNTIF(range, crit) {
    const hit = matches([range, crit]);
    return isErr(hit) ? hit : hit.length;
  },
  AVERAGEIF: (range, crit, sums = range) =>
    sumAt(sums, matches([range, crit], sums), (total, count) => (count ? total / count : E("#DIV/0!", "No cell meets the condition."))),
  SUMIFS: (sums, ...pairs) => sumAt(sums, matches(pairs, sums), (total) => total),
  COUNTIFS(...pairs) {
    const hit = matches(pairs);
    return isErr(hit) ? hit : hit.length;
  },

  VLOOKUP(key, table, col, sorted = true) {
    if (!isRange(table)) return E("#VALUE!", "VLOOKUP needs a range to look in.");
    const c = num(one(col));
    if (isErr(c) || c < 1 || c > (table[0]?.length ?? 0)) return E("#REF!", "The column is outside the range.");
    const i = find(one(key), column(table, 0), one(sorted) ? 1 : 0);
    return i < 0 ? NA() : (table[i][c - 1] ?? null);
  },
  HLOOKUP(key, table, row, sorted = true) {
    if (!isRange(table)) return E("#VALUE!", "HLOOKUP needs a range to look in.");
    const r = num(one(row));
    if (isErr(r) || r < 1 || r > table.length) return E("#REF!", "The row is outside the range.");
    const i = find(one(key), table[0] ?? [], one(sorted) ? 1 : 0);
    return i < 0 ? NA() : (table[r - 1][i] ?? null);
  },
  XLOOKUP(key, keys, values, missing) {
    const i = find(one(key), line(keys), 0);
    if (i < 0) return missing === undefined ? NA() : one(missing);
    if (!isRange(values)) return values;
    // (Keys in a column: the values' row at that place, all its columns. Keys in a row: the values' column.)
    const across = isRange(keys) && keys.length == 1 && keys[0].length > 1;
    const out = across ? values.map((row) => [row[i] ?? null]) : [values[i] ?? []];
    return out.length == 1 && out[0].length <= 1 ? (out[0][0] ?? null) : out;
  },
  MATCH(key, range, how = 1) {
    const i = find(one(key), line(range), Math.sign(num(one(how)) || 0));
    return i < 0 ? NA() : i + 1;
  },
  INDEX(range, ...at) {
    if (!isRange(range)) return range;
    let r = at[0] == null ? 1 : num(one(at[0])),
      c = at[1] == null ? 1 : num(one(at[1]));
    if (isErr(r)) return r;
    if (isErr(c)) return c;
    // (One row and one number: the number is the column.)
    if (range.length == 1 && at.length == 1) [r, c] = [1, r];
    return r < 1 || c < 1 || r > range.length || c > (range[0]?.length ?? 0)
      ? E("#REF!", "The place is outside the range.")
      : (range[r - 1][c - 1] ?? null);
  },
  UNIQUE(range) {
    const seen = [];
    for (const row of rowsOf(range))
      if (!seen.some((had) => had.length == row.length && had.every((v, j) => same(v, row[j])))) seen.push(row);
    return table(seen);
  },
  SORT(range, col = 1, up = true) {
    const c = num(one(col)),
      rows = rowsOf(range);
    if (isErr(c) || c < 1 || c > (rows[0]?.length ?? 0)) return E("#VALUE!", "SORT's column is a number from 1, inside the range.");
    const way = [false, 0, -1].includes(one(up)) ? -1 : 1;
    // (Rows with the same value keep their order.)
    return table(
      rows
        .map((row, i) => [row, i])
        .sort((a, b) => sortOrder(a[0][c - 1], b[0][c - 1], way) || a[1] - b[1])
        .map((x) => x[0])
    );
  },
  FILTER(range, keep, none) {
    const rows = rowsOf(range),
      tests = line(keep);
    const bad = tests.find(isErr);
    if (bad) return bad;
    // (A column of tests, one for each row: the rows that pass. A row of tests, one for each column: the columns.)
    const across = isRange(keep) && keep.length == 1 && keep[0].length > 1;
    const out =
      !across && tests.length == rows.length
        ? rows.filter((_, i) => tests[i])
        : across && tests.length == (rows[0]?.length ?? 0)
          ? rows.map((row) => row.filter((_, j) => tests[j]))
          : E("#VALUE!", "FILTER's tests are a column with a test for each row of the range, or a row with one for each column.");
    if (isErr(out)) return out;
    return out.length && out[0].length ? out : none === undefined ? E("#N/A", "Nothing passes FILTER's tests.") : none;
  },
  SUMPRODUCT(...a) {
    const lists = a.map(rowsOf);
    if (a.some((v) => !isRange(v) && isErr(v))) return a.find((v) => !isRange(v) && isErr(v));
    if (lists.some((l) => !sameSize(l, lists[0]))) return E("#VALUE!", "The ranges are not the same size.");
    const all = lists.map((l) => l.flat());
    let total = 0;
    for (let k = 0; k < (all[0]?.length ?? 0); k++) {
      const bad = all.map((l) => l[k]).find(isErr);
      if (bad) return bad;
      total += all.reduce((p, l) => p * (typeof l[k] == "number" ? l[k] : l[k] === true ? 1 : 0), 1);
    }
    return total;
  },
  ROWS: (range) => (isRange(range) ? range.length : 1),
  COLUMNS: (range) => (isRange(range) ? (range[0]?.length ?? 0) : 1),

  CONCAT: (...a) => flat(a).find(isErr) ?? flat(a).map(text).join(""),
  TEXTJOIN: (sep, skip, ...a) =>
    flat(a).find(isErr) ??
    flat(a)
      .filter((v) => !one(skip) || (v != null && v !== ""))
      .map(text)
      .join(text(one(sep))),
  LEN: str((v) => text(v).length),
  UPPER: str((v) => text(v).toUpperCase()),
  LOWER: str((v) => text(v).toLowerCase()),
  PROPER: str((v) =>
    text(v)
      .toLowerCase()
      .replace(/(^|[^\p{L}\p{N}'])(\p{L})/gu, (m, a, b) => a + b.toUpperCase())
  ),
  TRIM: str((v) => text(v).trim().replace(/ +/g, " ")),
  LEFT: str((v, n = 1) => text(v).slice(0, Math.max(0, +n || 0))),
  RIGHT: str((v, n = 1) => (+n > 0 ? text(v).slice(-n) : "")),
  MID: str((v, from, n) => text(v).substr(Math.max(0, (+from || 1) - 1), Math.max(0, +n || 0))),
  FIND: str((part, v, from = 1) => {
    const i = text(v).indexOf(text(part), Math.max(0, from - 1));
    return i < 0 ? E("#VALUE!", `"${text(part)}" is not in the text.`) : i + 1;
  }),
  SUBSTITUTE: str((v, old, by) => (text(old) ? text(v).split(text(old)).join(text(by)) : text(v))),
  VALUE: str((v) => num(v)),
  TEXT: str((v, pattern) => {
    const look = lookFrom(text(pattern)),
      n = num(v);
    if (!look)
      return E("#VALUE!", `TEXT has no format "${text(pattern)}". It has those of a cell: "0.00", "$#,##0.00", "0%", "mmm d, yyyy".`);
    return isErr(n) ? n : format(n, look);
  }),
  HYPERLINK: str((url, label) => (label == null || label === "" ? text(url) : label)),

  TODAY: today,
  NOW: () => {
    const d = new Date();
    return today() + (d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()) / 86400;
  },
  RAND: () => Math.random(),
  DATE: math((y, m, d) => serial(Math.trunc(y), Math.trunc(m), Math.trunc(d))),
  YEAR: date((d) => d.getUTCFullYear()),
  MONTH: date((d) => d.getUTCMonth() + 1),
  DAY: date((d) => d.getUTCDate()),
  WEEKDAY: date((d) => d.getUTCDay() + 1),
  DAYS: math((end, start) => Math.floor(end) - Math.floor(start)),
  EDATE: math((start, months) => {
    const d = dateOf(Math.floor(start)),
      m = d.getUTCMonth() + Math.trunc(months);
    const last = new Date(Date.UTC(d.getUTCFullYear(), m + 1, 0)).getUTCDate();
    return serial(d.getUTCFullYear(), m + 1, Math.min(d.getUTCDate(), last));
  }),
  EOMONTH: math((start, months) => {
    const d = dateOf(Math.floor(start));
    return serial(d.getUTCFullYear(), d.getUTCMonth() + Math.trunc(months) + 2, 0);
  }),
};
FN.CONCATENATE = FN.CONCAT;

/** What the hint says of each function. */
export const SIG = {
  SUM: "SUM(value, …)",
  AVERAGE: "AVERAGE(value, …)",
  MIN: "MIN(value, …)",
  MAX: "MAX(value, …)",
  COUNT: "COUNT(value, …)",
  COUNTA: "COUNTA(value, …)",
  COUNTBLANK: "COUNTBLANK(range)",
  PRODUCT: "PRODUCT(value, …)",
  MEDIAN: "MEDIAN(value, …)",
  ROUND: "ROUND(value, places)",
  ROUNDUP: "ROUNDUP(value, places)",
  ROUNDDOWN: "ROUNDDOWN(value, places)",
  INT: "INT(value)",
  ABS: "ABS(value)",
  SIGN: "SIGN(value)",
  SQRT: "SQRT(value)",
  POWER: "POWER(value, power)",
  MOD: "MOD(value, divisor)",
  FLOOR: "FLOOR(value, step)",
  CEILING: "CEILING(value, step)",
  IF: "IF(test, then, else)",
  IFS: "IFS(test, value, test, value, …)",
  IFERROR: "IFERROR(value, fallback)",
  AND: "AND(test, …)",
  OR: "OR(test, …)",
  NOT: "NOT(test)",
  ISBLANK: "ISBLANK(value)",
  ISNUMBER: "ISNUMBER(value)",
  ISTEXT: "ISTEXT(value)",
  ISERROR: "ISERROR(value)",
  IFNA: "IFNA(value, if_no_match)",
  SUMIF: "SUMIF(range, condition, sum_range)",
  COUNTIF: "COUNTIF(range, condition)",
  AVERAGEIF: "AVERAGEIF(range, condition, average_range)",
  SUMIFS: "SUMIFS(sum_range, range, condition, …)",
  COUNTIFS: "COUNTIFS(range, condition, …)",
  VLOOKUP: "VLOOKUP(key, range, column, sorted)",
  HLOOKUP: "HLOOKUP(key, range, row, sorted)",
  XLOOKUP: "XLOOKUP(key, keys, values, if_missing)",
  MATCH: "MATCH(key, range, type)",
  INDEX: "INDEX(range, row, column)",
  UNIQUE: "UNIQUE(range)",
  SORT: "SORT(range, column, ascending)",
  FILTER: "FILTER(range, tests, if_none)",
  SUMPRODUCT: "SUMPRODUCT(range, range, …)",
  ROWS: "ROWS(range)",
  COLUMNS: "COLUMNS(range)",
  CONCAT: "CONCAT(text, …)",
  CONCATENATE: "CONCATENATE(text, …)",
  TEXTJOIN: "TEXTJOIN(separator, skip_empty, text, …)",
  LEN: "LEN(text)",
  UPPER: "UPPER(text)",
  LOWER: "LOWER(text)",
  PROPER: "PROPER(text)",
  TRIM: "TRIM(text)",
  LEFT: "LEFT(text, count)",
  RIGHT: "RIGHT(text, count)",
  MID: "MID(text, start, count)",
  FIND: "FIND(part, text, start)",
  SUBSTITUTE: "SUBSTITUTE(text, old, new)",
  VALUE: "VALUE(text)",
  TEXT: "TEXT(value, format)",
  HYPERLINK: "HYPERLINK(address, label)",
  TODAY: "TODAY()",
  NOW: "NOW()",
  RAND: "RAND()",
  DATE: "DATE(year, month, day)",
  YEAR: "YEAR(date)",
  MONTH: "MONTH(date)",
  DAY: "DAY(date)",
  WEEKDAY: "WEEKDAY(date)",
  DAYS: "DAYS(end, start)",
  EDATE: "EDATE(start, months)",
  EOMONTH: "EOMONTH(start, months)",
};

const DATE_LOOK = { k: "date", style: "iso" };
/**
 * Where a function's result gets its look: the arguments to read it from, in order ("*": each), or a look itself.
 * A function that is not here gives a plain result (COUNT, LEN, MATCH).
 */
export const LOOK = {
  SUM: "*",
  AVERAGE: "*",
  MIN: "*",
  MAX: "*",
  MEDIAN: "*",
  ROUND: [0],
  ROUNDUP: [0],
  ROUNDDOWN: [0],
  INT: [0],
  ABS: [0],
  MOD: [0],
  FLOOR: [0],
  CEILING: [0],
  IF: [1, 2],
  IFS: [1, 3, 5, 7],
  IFERROR: [0, 1],
  SUMIF: [2, 0],
  AVERAGEIF: [2, 0],
  SUMIFS: [0],
  IFNA: [0, 1],
  XLOOKUP: [2],
  INDEX: [0],
  SUMPRODUCT: "*",
  TODAY: DATE_LOOK,
  NOW: { k: "date", style: "isot" },
  DATE: DATE_LOOK,
  EDATE: [0],
  EOMONTH: [0],
};
/**
 * The functions that answer a table with the columns of one of their arguments (which one): each column of the
 * answer has the look of that column (a sorted Price is still money).
 */
export const COLUMNS_OF = { SORT: 0, FILTER: 0, UNIQUE: 0, XLOOKUP: 2 };

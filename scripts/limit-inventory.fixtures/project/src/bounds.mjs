// Detection fixtures for scripts/limit-inventory.mjs: every positive here must be inventoried, keyed by this file and the
// symbol, with exactly the expression written below. Nothing here is imported by production code.
import { MAX_STEER_TEXT } from './base.mjs';

const MAX_BASE = 7;
// A plain declaration whose initializer is an expression.
export const MAX_INTEGER = MAX_BASE * 2;
export const MAX_WINDOW = 2 ** 3;
// A limit table: the binding is a container, every member is a bound of its own. Any object literal on a limit-named
// binding is a table, not only one called LIMITS.
const MAX_LIMITS = Object.freeze({ queue: 3, other: MAX_BASE });
const MAX_QUEUE = { depth: 3, adopt: MAX_LIMITS.other };
// A bound declared inside an arrow function is still a bound.
const MAX_ARROW = () => {
  const MAX_ROWS_QUEUE = 5;
  return `${MAX_ROWS_QUEUE}`;
};
// A semicolonless declaration is a declaration.
const MAX_NO_SEMI = 6
// An initializer that is exactly another inventoried limit is an alias, not a bound.
export const MAX_ALIAS = MAX_BASE;
export const MAX_IMPORTED = MAX_STEER_TEXT;
// `rows` is not a limit, so this is not an alias: it is a new bound that must be classified.
export const rows = 4;
export const MAX_ROWS = rows;

void MAX_ARROW;
void MAX_NO_SEMI;

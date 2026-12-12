// The same file+symbol as the project fixture, but `MAX_INTEGER` is now an alias rather than a declared bound: a
// classification written against the old ownership is stale.
const MAX_BASE = 5;
export const MAX_INTEGER = MAX_BASE;
void MAX_BASE;

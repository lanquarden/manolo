// Two different bounds sharing one name in one file. `file::symbol` must name exactly one bound, so the inventory reports
// an ambiguous key and asks for a rename instead of silently keeping one of them.
export function first() {
  const MAX_TWICE = 1;
  return MAX_TWICE;
}

export function second() {
  const MAX_TWICE = 2;
  return MAX_TWICE;
}

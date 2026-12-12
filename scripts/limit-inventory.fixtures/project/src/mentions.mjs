// Every entry is a near miss of the documented detection scope. If any is inventoried, the scope has widened by accident:
// `MAXIMUM` is not `MAX`, `NO_CAPTION` is not a cap, a lower-case name is not a limit constant, and a name inside a string,
// a template, a regular expression or a comment is text rather than a binding.
export const MAXIMUM = 5;
export const NO_CAPTION = 'MAX_TOOLS is not a cap';
export const max_lower = 4;
const pattern = /const MAX_EXAMPLE = 4;/;
const text = 'const MAX_STRING = 1;';
// const MAX_COMMENTED = 999;
const explanation = `MAX_TEMPLATE = 1`;
export function decorate(value) {
  const maxNote = 10;
  return `${value} ${pattern.source} ${text} ${explanation} ${maxNote}`;
}

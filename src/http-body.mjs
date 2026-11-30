const utf8 = new TextDecoder('utf-8', { fatal: true });

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const ownFields = (value, ...fields) => isObject(value) && Object.keys(value).length === fields.length &&
  fields.every(field => Object.hasOwn(value, field));
export const hasBody = req => req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0;
export const parseUtf8Json = bytes => JSON.parse(utf8.decode(bytes));

export function matchingContentType(req, expected, { single = false } = {}) {
  const types = single ? req.headersDistinct['content-type'] : [req.headers['content-type']];
  const type = types?.length === 1 ? types[0] : undefined;
  if (type?.split(';')[0].trim().toLowerCase() === expected) return type;
}

// Undefined means oversized; I/O failures still throw. By default leave the socket available to send the 413.
export async function readBoundedBody(req, maxBytes, { destroyOnReturn = false } = {}) {
  if (Number(req.headers['content-length']) > maxBytes) return;
  let size = 0;
  const chunks = [];
  for await (const chunk of destroyOnReturn ? req : req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
// An optional upgrade: Markdown always emits the fenced source first. Pele's SVG is untrusted markup; only freshly
// created, allowlisted SVG nodes and bounded diagram-local references cross into the page.
export const PELE_VENDOR_PATH = "/vendor/pele.js";
export const MAX_DIAGRAMS = 8;
export const MERMAID_MAX_SOURCE = 12_000;
export const MERMAID_MAX_SVG = 500_000;
const MAX_SVG_ELEMENTS = 10_000;
const SVG_NS = "http://www.w3.org/2000/svg";
const SVG_DATA_NS = "urn:manolo:mermaid:svg-data";

// Match the legacy drawing vocabulary. In particular no links, images, HTML, animation, or style-bearing elements;
// neither href nor xlink:href is allowed (even on `use`).
const SVG_ELEMENTS = new Set([
  "svg", "g", "defs", "title", "desc", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan",
  "marker", "clipPath", "mask", "pattern", "linearGradient", "radialGradient", "stop", "symbol", "use",
]);
const GEOMETRY_ATTRIBUTES = new Set([
  "aria-label", "viewBox", "width", "height", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "d",
  "points", "transform", "fill-opacity", "fill-rule", "stroke-width", "stroke-dasharray", "stroke-linecap", "stroke-linejoin",
  "stroke-opacity", "opacity", "font-size", "text-anchor", "dominant-baseline", "offset", "stop-opacity", "gradientUnits",
  "patternUnits", "preserveAspectRatio",
]);
const PAINT_ATTRIBUTES = new Set(["fill", "stroke", "stop-color"]);
const REFERENCE_ATTRIBUTES = new Set(["marker-end", "marker-start", "marker-mid", "clip-path", "mask"]);
const SHAPES = new Set(["path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text"]);
const DEFINITIONS = new Set(["defs", "marker", "clipPath", "mask", "pattern", "linearGradient", "radialGradient", "symbol"]);

// Pele 1.13.0 defines these private aliases in inline styles. Don't read those styles (including model-defined
// overrides). Use only our CSS's public theme tokens and fixed fallbacks, so a diagram follows theme switches under CSP.
const PALETTE = new Map([
  ["--_bg", "var(--pele-bg,#fff)"],
  ["--_fg", "var(--pele-fg,#1f1f1f)"],
  ["--_m", "var(--pele-muted,#6e6e6e)"],
  ["--_l", "var(--pele-line,#1f1f1f)"],
  ["--_s", "var(--pele-surface,#f3f3f3)"],
  ["--_a", "var(--pele-surface-alt,#e6e6e6)"],
  ["--_b", "var(--pele-border,#8a8a8a)"],
  ["--_c", "var(--pele-accent,#5b7bd5)"],
]);
const PUBLIC_PALETTE = /^--pele-(?:bg|fg|muted|line|surface|surface-alt|border|accent|fg-on-light|fg-on-dark|error|critical|series-[1-8])$/;
const COLOR_FUNCTIONS = new Set([
  "rgb", "rgba", "hsl", "hsla", "hwb", "lab", "lch", "oklab", "oklch", "color", "color-mix", "light-dark",
]);
const LOCAL_REFERENCE = /^url\(\s*(['"]?)#([\w.:-]+)\1\s*\)(?:\s+(.+))?$/i;
const THEME_VALUE = /^var\(\s*(--[\w-]+)\s*(?:,\s*(.+))?\)$/;

function isColor(value: string): boolean {
  // No CSS escapes, comments, URL functions, or arbitrary CSS variable substitutions. Let the browser validate
  // the remainder (colors with numeric components, named colors, etc.).
  return /^[\w#.,+%/\s()-]+$/.test(value) &&
    [...value.toLowerCase().matchAll(/([\w-]+)\(/g)].every(match => COLOR_FUNCTIONS.has(match[1])) &&
    CSS.supports("color", value);
}

function cleanPaint(value: string): string | undefined {
  const theme = THEME_VALUE.exec(value);
  if (theme) {
    const [, name, fallback] = theme;
    if (!fallback) return PALETTE.get(name);
    if (PUBLIC_PALETTE.test(name) && isColor(fallback)) return `var(${name},${fallback})`;
    return;
  }
  if (value === "none" || isColor(value)) return value;
}

function cleanAttribute(name: string, value: string, ids: Map<string, string>): string | undefined {
  const trimmed = value.trim();
  if (PAINT_ATTRIBUTES.has(name) || REFERENCE_ATTRIBUTES.has(name)) {
    // Only the complete local reference grammar may carry a URL, optionally followed by safe fallback paint.
    const local = LOCAL_REFERENCE.exec(trimmed);
    if (local) {
      const target = ids.get(local[2]);
      const fallback = local[3] && PAINT_ATTRIBUTES.has(name) ? cleanPaint(local[3].trim()) : undefined;
      if (!target || (local[3] && !fallback)) return;
      return `url(#${target})${fallback ? ` ${fallback}` : ""}`;
    }
    return PAINT_ATTRIBUTES.has(name) ? cleanPaint(trimmed) : trimmed === "none" ? trimmed : undefined;
  }
  if (name === "class") return trimmed.split(/\s+/).filter(part => /^pele(?:-[\w-]+)?$/.test(part)).join(" ") || undefined;
  if (name === "font-weight") {
    if (/^var\(--_(?:tw|hw|w)\)$/.test(trimmed)) return "bold";
    if (/^(?:normal|bold|[1-9]\d{0,2}|1000)$/.test(trimmed)) return trimmed;
  }
  if (name === "font-family" && trimmed === "var(--_fm)") return "var(--pele-font-mono,monospace)";
  if (GEOMETRY_ATTRIBUTES.has(name)) return value;
}

// XML parsing alone is not inert for namespaced elements: Chromium can dispatch SVG load events before we get to
// the tree. Before parsing, lex the pinned vendor's restricted XML syntax and map every namespace to a data-only URI.
// This also rejects DTDs (and thus entity declarations) and strips processing instructions before parsing.
function inertXml(svg: string): string | null {
  const tokens = /[^<]+|<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/[a-z_][\w.:-]*\s*>|<([a-z_][\w.:-]*)((?:\s+[a-z_][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/giy;
  const attributes = /(\s+)([a-z_][\w.:-]*)\s*=\s*("[^"<]*"|'[^'<]*')/gi;
  const parts: string[] = [];
  let otherNamespace = 0;
  let cursor = 0;
  for (const [token, tag, attrs, close] of svg.matchAll(tokens)) {
    cursor += token.length;
    if (token.startsWith("<?")) continue;
    if (!tag) {
      parts.push(token);
      continue;
    }
    const mapped = attrs.replace(attributes, (match: string, space: string, name: string, quoted: string) => {
      if (name !== "xmlns" && !name.startsWith("xmlns:")) return match;
      const uri = quoted.slice(1, -1);
      const inert = uri === SVG_NS ? SVG_DATA_NS : uri ? `urn:manolo:mermaid:other:${++otherNamespace}` : "";
      return `${space}${name}="${inert}"`;
    });
    parts.push(`<${tag}${mapped}${close}>`);
  }
  return cursor === svg.length ? parts.join("") : null;
}

let diagramSequence = 0;

export function sanitizeMermaidSvg(svg: string, document: Document): SVGSVGElement | null {
  if (svg.length > MERMAID_MAX_SVG) return null;
  const xml = inertXml(svg);
  if (!xml) return null;
  const parsed = new DOMParser().parseFromString(xml, "application/xml");
  const original = parsed.documentElement;
  if (original.localName !== "svg" || original.namespaceURI !== SVG_DATA_NS || parsed.querySelector("parsererror")) return null;

  const root = document.createElementNS(SVG_NS, "svg");
  // First build the allowed structure and identify surviving IDs. No untrusted XML node is imported or attached.
  const entries: { original: Element; clean: SVGElement; insideDefinition: boolean }[] = [
    { original, clean: root, insideDefinition: false },
  ];
  const ids = new Map<string, string>();
  const prefix = `md-mermaid-${++diagramSequence}`;
  let hasShapes = false;
  for (let i = 0; i < entries.length; i++) {
    const { original, clean, insideDefinition } = entries[i];
    const id = original.getAttribute("id");
    if (id) {
      const next = `${prefix}-${i}`;
      // All output IDs are unique, even when Pele's IDs weren't. References keep first-match semantics.
      if (!ids.has(id)) ids.set(id, next);
      clean.setAttribute("id", next);
    }
    for (const child of original.childNodes) {
      if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) {
        clean.append(document.createTextNode(child.nodeValue ?? ""));
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const element = child as Element;
        const name = element.localName;
        if (element.namespaceURI !== SVG_DATA_NS || !SVG_ELEMENTS.has(name)) continue;
        if (entries.length >= MAX_SVG_ELEMENTS) return null;
        const elementClean = document.createElementNS(SVG_NS, name);
        clean.append(elementClean);
        entries.push({ original: element, clean: elementClean, insideDefinition: insideDefinition || DEFINITIONS.has(name) });
        if (!insideDefinition && SHAPES.has(name)) hasShapes = true;
      }
    }
  }
  if (!hasShapes) return null;

  // Now copy allowlisted, unnamespaced attributes, rewriting paint references against the survived IDs only.
  for (const { original, clean } of entries) {
    for (const attribute of original.attributes) {
      if (attribute.namespaceURI !== null) continue;
      const value = cleanAttribute(attribute.name, attribute.value, ids);
      if (value !== undefined) clean.setAttribute(attribute.name, value);
    }
  }
  root.setAttribute("role", "img");
  if (!root.getAttribute("aria-label") && !root.querySelector(":scope > title")) root.setAttribute("aria-label", "Mermaid diagram");
  return root;
}

type PeleOptions = {
  links: false;
  images: false;
  limit: number;
  outputLimit: number;
  maxEdges: number;
};
type PeleRenderer = (source: string, options: PeleOptions) => { svg: unknown };

export function renderMermaidSource(source: string, render: PeleRenderer): string | null {
  if (source.length > MERMAID_MAX_SOURCE || !source.trim()) return null;
  try {
    const { svg } = render(source, {
      links: false, images: false, limit: MERMAID_MAX_SOURCE, outputLimit: MERMAID_MAX_SVG, maxEdges: 400,
    });
    return typeof svg === "string" && svg.length <= MERMAID_MAX_SVG ? svg : null;
  } catch {
    return null;
  }
}

let pendingRenderer: Promise<PeleRenderer | null> | undefined;

export function loadMermaidRenderer(): Promise<PeleRenderer | null> {
  // A native browser import from the relay, not a Next dependency/chunk or a CDN URL. Both bundlers must preserve it.
  pendingRenderer ??= import(/* webpackIgnore: true */ /* turbopackIgnore: true */ PELE_VENDOR_PATH)
    .then(({ render }) => typeof render === "function" ? render as PeleRenderer : null)
    .catch(() => null);
  return pendingRenderer;
}

export async function enhanceMermaid(
  container: HTMLElement,
  signal?: AbortSignal,
  loadRenderer = loadMermaidRenderer,
): Promise<void> {
  const blocks = [...container.querySelectorAll("pre > code.language-mermaid")].slice(0, MAX_DIAGRAMS);
  if (signal?.aborted || !blocks.length) return;
  let render: PeleRenderer | null;
  try {
    render = await loadRenderer();
  } catch {
    return;
  }
  if (!render || signal?.aborted) return;
  const document = container.ownerDocument;
  for (const block of blocks) {
    // A container that was switched away, unmounted or cleared while the renderer was being loaded leaves its fence alone.
    if (signal?.aborted) return;
    const pre = block.parentElement;
    if (!pre || !container.contains(pre)) continue;
    try {
      const svg = renderMermaidSource(block.textContent ?? "", render);
      const clean = svg && sanitizeMermaidSvg(svg, document);
      if (!clean) continue;
      const wrapper = document.createElement("div");
      wrapper.className = "md-diagram";
      const details = document.createElement("details");
      details.className = "md-diagram-source";
      const summary = document.createElement("summary");
      summary.textContent = "Mermaid source";
      details.append(summary, pre.cloneNode(true));
      wrapper.append(clean, details);
      pre.replaceWith(wrapper);
    } catch {
      // A missed diagram is still ordinary, visible source. Never replace the fence until the whole upgrade succeeds.
    }
  }
}

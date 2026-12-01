// Model answers are Markdown in practice (headings, lists, tables, fenced code). Rendering has to be safe: the text comes
// from a model, so raw HTML is never interpreted, links are restricted to http(s) and mailto, and an image is text rather
// than a fetch to a model-chosen origin.
//
// The engine is the same pinned markdown-it 14.1.0 build the legacy workspace uses, served by the relay from
// `/vendor/markdown-it.min.js`. Loading it on first use keeps a ~124 KB script out of the critical path, stays inside
// `script-src 'self'` (no CDN, no inline script, no CSP change), and means both UIs render with one engine.
//
// Everything here is DOM-free apart from `loadMarkdownEngine`, so the safety rules can be tested in Node against the very
// build the relay serves (`markdown.test.mjs`).

export const MARKDOWN_VENDOR_PATH = "/vendor/markdown-it.min.js";
export const MAX_MARKDOWN = 200_000;

// The relay's own schemes. Anything else — `javascript:`, `data:`, `vbscript:`, a protocol-relative URL, a relative path
// into this origin's API — is not a link markdown-it will render.
export const LINK_SCHEME = /^(https?:|mailto:)/i;

export type MarkdownOptions = {
  html: boolean;
  linkify: boolean;
  breaks: boolean;
  typographer?: boolean;
};

export type MarkdownToken = {
  content: string;
  attrGet: (name: string) => string | null;
  attrSet: (name: string, value: string) => void;
};

type RenderToken = (tokens: MarkdownToken[], index: number, options: unknown) => string;

export type MarkdownRule = (
  tokens: MarkdownToken[],
  index: number,
  options: unknown,
  env: unknown,
  self: { renderToken: RenderToken }
) => string;

// The slice of markdown-it this file uses. Typing it structurally keeps `@types/markdown-it` out of the isolated web
// lockfile while the vendor bundle stays the one implementation.
export type MarkdownInstance = {
  render: (source: string) => string;
  renderer: { rules: Record<string, MarkdownRule | undefined> };
  utils: { escapeHtml: (value: string) => string };
  // markdown-it reads this from the instance, not from the option bag.
  validateLink: (url: string) => boolean;
};

export type MarkdownItFactory = (options: MarkdownOptions) => MarkdownInstance;

// The engine as the view sees it: bounded input in, HTML out.
export type MarkdownEngine = {
  render: (source: string) => string;
};

// A reply is bounded before it reaches the parser, exactly as the legacy renderer bounds it. A non-string (an older
// relay's row) renders as nothing instead of throwing inside a transcript.
export function normalizeMarkdownSource(value: unknown): string {
  return typeof value === "string" ? value.slice(0, MAX_MARKDOWN) : "";
}

// The legacy configuration, unchanged: raw HTML off, bare URLs linkified, single newlines kept as breaks, no typographic
// substitution.
export const MARKDOWN_OPTIONS: MarkdownOptions = {
  html: false,
  linkify: true,
  breaks: true,
  typographer: false,
};

export function createMarkdownEngine(factory: MarkdownItFactory): MarkdownEngine {
  const markdown = factory(MARKDOWN_OPTIONS);
  const escape = (value: string) => markdown.utils.escapeHtml(value);

  // markdown-it 14 takes `validateLink` from the instance and ignores the key in the option bag (the legacy workspace passes
  // it as an option, where it is inert). Assigning the instance property is what actually holds every link — inline,
  // reference, autolink and linkified — to http(s) and mailto. A refused destination keeps its text and never becomes a
  // link, because markdown-it falls back to the literal source when validation fails.
  markdown.validateLink = (url: string) => LINK_SCHEME.test(url);

  // An image would be a network fetch to a model-chosen origin. Keep the alt text and the URL readable instead; both are
  // escaped, so an alt or a source carrying markup stays text.
  markdown.renderer.rules.image = (tokens, index) => {
    const token = tokens[index];
    const alt = token.content || "image";
    const href = escape(token.attrGet("src") ?? "");
    return `<span class="md-image">${escape(alt)}${href ? ` <span class="md-image-url">${href}</span>` : ""}</span>`;
  };

  // Every link opens in a new tab and cannot reach back into the page.
  const open =
    markdown.renderer.rules.link_open ??
    ((tokens, index, options, _env, self) => self.renderToken(tokens, index, options));
  markdown.renderer.rules.link_open = (tokens, index, options, env, self) => {
    tokens[index].attrSet("target", "_blank");
    tokens[index].attrSet("rel", "noopener noreferrer");
    return open(tokens, index, options, env, self);
  };

  return {
    render: (source: string) => markdown.render(normalizeMarkdownSource(source)),
  };
}

type MarkdownGlobal = { markdownit?: MarkdownItFactory };

// One engine per page, built on first use. A null result is not cached: the vendor script may still be arriving, and the
// next caller has to see it.
let engine: MarkdownEngine | null = null;

// The engine if the vendor script has already run; the initial render uses this so an answer is plain text until the
// engine is there, never blank.
export function existingMarkdownEngine(): MarkdownEngine | null {
  if (engine) return engine;
  const factory = (globalThis as MarkdownGlobal).markdownit;
  if (typeof factory !== "function") return null;
  engine = createMarkdownEngine(factory);
  return engine;
}

let pendingEngine: Promise<MarkdownEngine | null> | undefined;

// Load the pinned vendor bundle once per page. A missing or broken bundle resolves to null and the caller keeps the plain
// text it already rendered: a rendering failure must never hide the answer.
export function loadMarkdownEngine(): Promise<MarkdownEngine | null> {
  if (typeof document === "undefined") return Promise.resolve(existingMarkdownEngine());
  pendingEngine ??= (async () => {
    const ready = existingMarkdownEngine();
    if (ready) return ready;
    try {
      await new Promise<void>((resolve, reject) => {
        const script = document.createElement("script");
        script.src = MARKDOWN_VENDOR_PATH;
        script.async = true;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error("markdown-it unavailable"));
        document.head.append(script);
      });
    } catch {
      return null;
    }
    return existingMarkdownEngine();
  })();
  return pendingEngine;
}

// Model answers are Markdown in practice (headings, lists, tables, fenced code). Rendering has to be safe: the text comes
// from a model, so raw HTML is never interpreted, links are restricted to http(s) and mailto, and an image is text rather
// than a fetch to a model-chosen origin.
//
// The engine is the same pinned markdown-it 14.1.0 build the legacy workspace uses, served by the relay from
// `/vendor/markdown-it.min.js`. Loading it on first use keeps a ~124 KB script out of the critical path, stays inside
// `script-src 'self'` (no CDN, no inline script, no CSP change), and means both UIs render with one engine.
//
// The Inbox's optional rich body uses that same build through a second, deliberately *inert* profile
// (`createInboxMarkdownEngine` below): a Task child's Markdown never becomes an active document, so its links have no
// destination, an image is a placeholder the workspace fills only from ids the item's own payload named, and every text run
// is escaped exactly as Chat's is. Chat's own options and rules are unchanged - this file adds a profile, it does not widen
// one.
//
// Everything here is DOM-free apart from the script loaders, so the safety rules can be tested in Node against the very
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
  // The fence's info string (the word after the backticks and anything after it), which the Inbox profile reads for a
  // diagram's language and title. Absent on every other token.
  info?: string;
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
  // `env` is the caller's own object, passed to every rule: it is how the Inbox profile carries the pictures a render may
  // draw and collects the pictures and diagrams it actually placed.
  render: (source: string, env?: unknown) => string;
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

// ---------------------------------------------------------------------------------------------------------------------
// The Inbox's inert profile.
//
// An Inbox item's optional rich body is Markdown written by a Task child, so it is drawn by the same pinned build as Chat
// and by a profile that can only ever produce text:
//
//  - `html: false`, so a tag in the body is the characters it was written with - exactly like a Task title.
//  - no link destination and no automatic link: a link is drawn as its own label text and the link rules emit no `<a>` at
//    all, so nothing here can be followed, focused as a destination, or resolved against this origin. The parser is left
//    permissive on purpose - markdown-it validates a link and an image source through the same hook, and refusing every
//    destination there would also refuse every image source, which has to be parsed to become an inert placeholder. The
//    destination is therefore never emitted anywhere: the two link rules below produce nothing, and the image rule produces
//    no `src`.
//  - an image is a placeholder carrying its position, its alt text and its source. `InboxBody` (`inbox-body.tsx`) fills one
//    only when the item's payload named that exact source with an asset id, only while the body is under its picture bound
//    (`MAX_INBOX_PICTURES`), and only from the delegated scoped read - never from the local path in the Markdown and never
//    from a remote origin. Every other occurrence is inert text.
//  - every block carries one inert `data-review-block` id (`body:<n>`, `body:image:<n>`, `body:diagram:<n>`), so the report
//    review outside the body can quote text a person selected inside one block. The ids are positions in what this build
//    drew, never anything the Task wrote, and nothing here is focusable or operable.
//
// The render result is the HTML plus the two lists the caller needs to fill the placeholders and to offer a whole-picture or
// whole-diagram note: the pictures and diagrams in the order they were drawn.

export const INBOX_MARKDOWN_OPTIONS: MarkdownOptions = {
  html: false,
  linkify: false,
  breaks: true,
  typographer: false,
};

// The prefix of every review id the profile mints, and the two positions that carry a label instead of a text range.
export const INBOX_BLOCK_PREFIX = "body:";
export const MAX_INBOX_IMAGE_ALT = 200;
export const MAX_INBOX_DIAGRAM_TITLE = 120;
// The most pictures one body may make paintable. The payload bounds *sources*, not occurrences: the same named source can be
// written as often as the Markdown likes, and every picture this build draws is another decoded bitmap in memory. So the
// render itself stops naming pictures after this many, and the rest stay inert text. The picture painter applies the same
// bound again, so a caller that hands it a longer list still cannot allocate more than this.
export const MAX_INBOX_PICTURES = 8;
// An asset id is the only thing that can become a request, and only this shape can be one. The engine checks it as well as
// the parser that produced the batch, so a malformed batch reaching the render directly cannot name a picture at all.
const INBOX_ASSET_ID = /^[0-9a-f]{32}$/;

export const inboxBlockId = (index: number) => `${INBOX_BLOCK_PREFIX}${index}`;
export const inboxPictureId = (index: number) => `${INBOX_BLOCK_PREFIX}image:${index}`;
export const inboxDiagramId = (index: number) => `${INBOX_BLOCK_PREFIX}diagram:${index}`;

// One picture the body named: the exact source markdown-it reported, the alt text, and the asset id when the item's payload
// matched that source. A picture without an asset is inert text and is never requested.
export type InboxMarkdownPicture = { index: number; source: string; alt: string; asset?: string };

export type InboxMarkdownDiagram = { index: number; title?: string; blockId: string };

export type InboxMarkdownImage = { source: string; asset: string };

export type InboxMarkdownRender = {
  html: string;
  pictures: InboxMarkdownPicture[];
  diagrams: InboxMarkdownDiagram[];
};

export type InboxMarkdownEngine = {
  render: (source: string, images?: readonly InboxMarkdownImage[]) => InboxMarkdownRender;
};

type InboxEnv = {
  assets: ReadonlyMap<string, string>;
  pictures: InboxMarkdownPicture[];
  diagrams: InboxMarkdownDiagram[];
  blocks: number;
  // How many pictures this render has already named. Bounded by `MAX_INBOX_PICTURES`.
  painted: number;
};

// The block-level opens whose rendered element is the one a selection inside it belongs to. Assigning the id on the token is
// enough: `renderToken` writes an attribute set here, and the order the rules run in is the order the tokens appear.
const INBOX_BLOCK_RULES = [
  "paragraph_open",
  "heading_open",
  "blockquote_open",
  "list_item_open",
  "th_open",
  "td_open",
] as const;

const cleanText = (value: string, max: number) =>
  value.toWellFormed().replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Bidi_Control}/gu, "").slice(0, max);

function nextBlockId(env: unknown): string {
  const state = env as InboxEnv;
  const id = inboxBlockId(state.blocks);
  state.blocks += 1;
  return id;
}

export function createInboxMarkdownEngine(factory: MarkdownItFactory): InboxMarkdownEngine {
  const markdown = factory(INBOX_MARKDOWN_OPTIONS);
  const escape = (value: string) => markdown.utils.escapeHtml(value);

  // No link destination is ever emitted. markdown-it asks `validateLink` for a link *and* for an image source, so refusing
  // everything here would also turn every body image into literal text - and the body needs its images parsed to draw them as
  // inert placeholders. The parser therefore accepts the destination and the two rules below discard it: a link token emits
  // no `<a>` and the label it wrapped stays a text run, so no `href` exists in this document to follow. The image rule emits
  // no `src`, and only the asset id of a picture the payload named can become a request.
  markdown.validateLink = () => true;
  markdown.renderer.rules.link_open = () => "";
  markdown.renderer.rules.link_close = () => "";

  // An image is a placeholder, looked up by its exact source. `token.content` is the alt text markdown-it read, which is
  // escaped here like every other run; the source is escaped into an inert `data-inbox-image-name` attribute for a reader
  // who cannot see the picture, and is never a URL this document follows.
  //
  // A placeholder becomes a picture only when the item's own payload named that source *and* this body is still under its
  // picture bound. Everything else - an unnamed local path, a remote origin, an occurrence past the bound - stays exactly what
  // an image is elsewhere in the workspace: its alt text and its source, as characters. Nothing here reads the source to
  // build a request; only the asset id can, and `paintInboxPictures` builds it from the id alone.
  markdown.renderer.rules.image = (tokens, index, _options, env) => {
    const token = tokens[index];
    const source = token.attrGet("src") ?? "";
    const alt = cleanText(token.content || "image", MAX_INBOX_IMAGE_ALT) || "image";
    const state = env as InboxEnv;
    const named = state.assets.get(source);
    const asset = named !== undefined && state.painted < MAX_INBOX_PICTURES ? named : undefined;
    const picture: InboxMarkdownPicture = {
      index: state.pictures.length,
      source,
      alt,
      ...(asset !== undefined && { asset }),
    };
    if (asset !== undefined) state.painted += 1;
    state.pictures.push(picture);
    const blockId = inboxPictureId(picture.index);
    const holder = `<span class="inbox-md-image" data-review-block="${blockId}" data-inbox-picture="${picture.index}"` +
      ` data-inbox-image-name="${escape(source)}">`;
    // A named picture is drawn into this placeholder, so the alt text it will show is the caption the picture gets. An
    // unnamed one - and every occurrence past the bound - keeps the alt text and the source as characters, which is also
    // what Chat's image rule makes of an image it will not load.
    return asset === undefined
      ? `${holder}${escape(alt)} <span class="inbox-md-image-source">${escape(source)}</span></span>`
      : `${holder}</span>`;
  };

  for (const name of INBOX_BLOCK_RULES) {
    const base = markdown.renderer.rules[name] ??
      ((tokens, index, options, _env, self) => self.renderToken(tokens, index, options));
    markdown.renderer.rules[name] = (tokens, index, options, env, self) => {
      tokens[index].attrSet("data-review-block", nextBlockId(env));
      return base(tokens, index, options, env, self);
    };
  }

  // A fence is drawn inside its own block so the review id survives the Mermaid upgrade: `enhanceMermaid` replaces the
  // `<pre>` it finds with a drawing and its source disclosure, so the id lives on a wrapper around that `<pre>` and cannot be
  // replaced with it. A `mermaid` fence additionally gets a stable diagram position, and its title is the rest of the info
  // string - the words the Task wrote after the language.
  markdown.renderer.rules.fence = (tokens, index, _options, env) => {
    const token = tokens[index];
    const info = token.info ? token.info.trim() : "";
    const language = info.split(/\s+/)[0] ?? "";
    // The class is what the shared renderer upgrades, so a recognised Mermaid language is emitted in the one spelling it looks
    // for: `` ```Mermaid `` is a diagram, and the fence it becomes is the same `code.language-mermaid` Chat emits.
    const diagram = language.toLowerCase() === "mermaid";
    const emitted = diagram ? "mermaid" : language;
    const className = emitted ? ` class="language-${escape(emitted)}"` : "";
    const code = `<pre><code${className}>${escape(token.content)}</code></pre>`;
    if (!diagram) {
      return `<div class="inbox-md-code" data-review-block="${nextBlockId(env)}">${code}</div>\n`;
    }
    const state = env as InboxEnv;
    const diagramIndex = state.diagrams.length;
    const blockId = inboxDiagramId(diagramIndex);
    const title = cleanText(info.slice(language.length).trim(), MAX_INBOX_DIAGRAM_TITLE);
    state.diagrams.push({ index: diagramIndex, ...(title.length > 0 && { title }), blockId });
    return `<div class="inbox-md-diagram" data-review-block="${blockId}" data-inbox-diagram="${diagramIndex}">` +
      `${code}</div>\n`;
  };

  markdown.renderer.rules.code_block = (tokens, index, _options, env) =>
    `<div class="inbox-md-code" data-review-block="${nextBlockId(env)}">` +
    `<pre><code>${escape(tokens[index].content)}</code></pre></div>\n`;

  return {
    render: (source: string, images: readonly InboxMarkdownImage[] = []) => {
      const env: InboxEnv = {
        // Only a batch entry whose asset is the shape an id has can name a picture. The parser already refused anything else,
        // so this is the render's own gate: a malformed batch cannot make this document request anything, whatever the
        // Markdown's own sources look like.
        assets: new Map(
          images.filter((image) => INBOX_ASSET_ID.test(image.asset)).map((image) => [image.source, image.asset] as const),
        ),
        pictures: [],
        diagrams: [],
        blocks: 0,
        painted: 0,
      };
      const html = markdown.render(normalizeMarkdownSource(source), env);
      return { html, pictures: env.pictures, diagrams: env.diagrams };
    },
  };
}

// One engine per page, built on first use. A null result is not cached: the vendor script may still be arriving, and the
// next caller has to see it.
let engine: MarkdownEngine | null = null;
let inboxEngine: InboxMarkdownEngine | null = null;

const vendorFactory = () => {
  const factory = (globalThis as MarkdownGlobal).markdownit;
  return typeof factory === "function" ? factory : null;
};

// The engines if the vendor script has already run; the initial render uses this so an answer is plain text until the
// engine is there, never blank.
export function existingMarkdownEngine(): MarkdownEngine | null {
  if (engine) return engine;
  const factory = vendorFactory();
  if (!factory) return null;
  engine = createMarkdownEngine(factory);
  return engine;
}

export function existingInboxMarkdownEngine(): InboxMarkdownEngine | null {
  if (inboxEngine) return inboxEngine;
  const factory = vendorFactory();
  if (!factory) return null;
  inboxEngine = createInboxMarkdownEngine(factory);
  return inboxEngine;
}

let pendingVendor: Promise<boolean> | undefined;

// The pinned vendor bundle, once per page. A missing or broken bundle resolves false and every caller keeps the plain text
// it already rendered: a rendering failure must never hide the text it failed on.
function loadVendorScript(): Promise<boolean> {
  if (typeof document === "undefined") return Promise.resolve(vendorFactory() !== null);
  if (vendorFactory()) return Promise.resolve(true);
  pendingVendor ??= new Promise<boolean>((resolve) => {
    const script = document.createElement("script");
    script.src = MARKDOWN_VENDOR_PATH;
    script.async = true;
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.head.append(script);
  });
  return pendingVendor;
}

let pendingEngine: Promise<MarkdownEngine | null> | undefined;

// Load the pinned vendor bundle once per page. A missing or broken bundle resolves to null and the caller keeps the plain
// text it already rendered: a rendering failure must never hide the answer.
export function loadMarkdownEngine(): Promise<MarkdownEngine | null> {
  if (typeof document === "undefined") return Promise.resolve(existingMarkdownEngine());
  pendingEngine ??= (async () => {
    const ready = existingMarkdownEngine();
    if (ready) return ready;
    if (!(await loadVendorScript())) return null;
    return existingMarkdownEngine();
  })();
  return pendingEngine;
}

let pendingInboxEngine: Promise<InboxMarkdownEngine | null> | undefined;

// The same bundle, for the Inbox's rich body. It shares the one script load and a missing bundle resolves null, which the
// caller words as "the item's plain text is the whole item" - the body never becomes blank.
export function loadInboxMarkdownEngine(): Promise<InboxMarkdownEngine | null> {
  if (typeof document === "undefined") return Promise.resolve(existingInboxMarkdownEngine());
  pendingInboxEngine ??= (async () => {
    const ready = existingInboxMarkdownEngine();
    if (ready) return ready;
    if (!(await loadVendorScript())) return null;
    return existingInboxMarkdownEngine();
  })();
  return pendingInboxEngine;
}

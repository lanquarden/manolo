// What the composer may attach, held to the same bounds the turn store enforces: four of the types the image route serves,
// base64 within its per-image characters and its per-turn bytes. The browser refuses here so the owner is told why, not so
// the bounds are enforced: the relay and the pod check them again.
//
// The bytes live in this page only until the turn is submitted. Nothing is written to storage, history or a transcript,
// and the relay answers a stored turn with `{mimeType, index}` references served by `/api/turn-image/:id/:index`.

export type PromptImage = {
  mimeType: string;
  // The base64 the relay accepts on submit. Absent on an image read back from history, which is a reference instead.
  data?: string;
  name?: string;
  bytes?: number;
  // The index the turn store filed a stored image under; what the transcript renders.
  index?: number;
};

export const PROMPT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

const TYPE_LABEL: Record<string, string> = {
  "image/png": "PNG",
  "image/jpeg": "JPEG",
  "image/gif": "GIF",
  "image/webp": "WebP",
};

const SUPPORTED = new Set<string>(PROMPT_IMAGE_TYPES);

export const MAX_PROMPT_IMAGES = 4;
export const MAX_PROMPT_IMAGE_CHARS = 4_500_000;
export const MAX_PROMPT_IMAGE_BYTES = 8_000_000;

export const imageTypeLabel = (mimeType: string): string => TYPE_LABEL[mimeType] ?? "Image";

const base64Chars = (bytes: number) => Math.ceil(bytes / 3) * 4;
const heldBytes = (held: PromptImage[]) => held.reduce((total, image) => total + (image.bytes ?? 0), 0);

// Why an image cannot be attached, or nothing when it can. One plain sentence for the owner, never silence.
export function attachmentRefusal(file: File, held: PromptImage[]): string {
  if (!SUPPORTED.has(file.type)) {
    return `That image is not supported. Attach a ${PROMPT_IMAGE_TYPES.map(imageTypeLabel).join(", ")}.`;
  }
  if (file.size === 0) return "That image is empty.";
  if (base64Chars(file.size) > MAX_PROMPT_IMAGE_CHARS) return "That image is too large. Attach an image under about 3 MB.";
  if (heldBytes(held) + file.size > MAX_PROMPT_IMAGE_BYTES) {
    return "Those images are too large together. Attach fewer or smaller images.";
  }
  if (held.length >= MAX_PROMPT_IMAGES) return `You can attach up to ${MAX_PROMPT_IMAGES} images to one message.`;
  return "";
}

// The base64 a pasted image's data URL carries. Anything that is not a base64 data URL is refused, not silently dropped.
export function readImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = typeof reader.result === "string" ? reader.result : "";
      const separator = url.indexOf(",");
      if (separator < 0 || !url.slice(0, separator).endsWith(";base64")) {
        reject(new Error("Unreadable image"));
        return;
      }
      resolve(url.slice(separator + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Unreadable image"));
    reader.readAsDataURL(file);
  });
}

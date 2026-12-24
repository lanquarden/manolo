// Match stock Roam 1.11's four-image mention expansion budget. Keep uploads smaller
// than its file expander's 20 MiB limit, including on clipboard sources with no filename.
export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const formats = new Map<string, { extension: string; matches: (bytes: Uint8Array) => boolean }>([
	[
		"image/png",
		{
			extension: "png",
			matches: (b) => starts(b, [137, 80, 78, 71, 13, 10, 26, 10]),
		},
	],
	["image/jpeg", { extension: "jpg", matches: (b) => starts(b, [255, 216, 255]) }],
	[
		"image/webp",
		{
			extension: "webp",
			matches: (b) => starts(b, [82, 73, 70, 70]) && starts(b, [87, 69, 66, 80], 8),
		},
	],
]);

function starts(bytes: Uint8Array, signature: number[], at = 0) {
	return signature.every((v, i) => bytes[at + i] === v);
}

// Items and files describe the same paste in Chromium. Prefer files, falling back to items rather than duplicating.
export function clipboardFiles(data: DataTransfer): File[] {
	if (data.files.length) return Array.from(data.files);
	return Array.from(data.items).flatMap((item) => {
		const file = item.kind === "file" ? item.getAsFile() : null;
		return file ? [file] : [];
	});
}

export async function clipboardImage(file: File, id: string, decode: (file: File) => Promise<void>) {
	const format = formats.get(file.type);
	if (!format) return { error: "Paste a PNG, JPEG or WebP image." } as const;
	if (file.size > MAX_IMAGE_BYTES) return { error: "Each pasted image must be at most 8 MiB." } as const;
	try {
		if (format.matches(new Uint8Array(await file.slice(0, 12).arrayBuffer()))) {
			await decode(file);
			// Use a generated, safe filename and extension for Roam's picture viewer. Don't expose clipboard filenames.
			return {
				file: new File([file], `pasted-${id}.${format.extension}`, {
					type: file.type,
				}),
			} as const;
		}
	} catch {
		// Don't include browser errors or any of the pasted data in notices or logs.
	}
	return {
		error: "A pasted image was damaged or did not match its format.",
	} as const;
}

export function takesImages(definition: unknown): boolean {
	if (typeof definition !== "object" || !definition || !("input" in definition)) return false;
	return Array.isArray(definition.input) && definition.input.includes("image");
}

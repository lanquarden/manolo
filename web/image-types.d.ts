/// <reference types="next/image-types/global" />

// `next build` writes `next-env.d.ts`, and that file is what pulls in Next's module declarations for image imports.
// It is generated and gitignored, so on a clean checkout `tsc --noEmit` — which CI runs before any build — has no idea
// what `import icon from "../assets/x.png"` means: without this, the only import of an image in the app fails to
// resolve. This repeats the one directive rather than the whole generated file, so it adds the declarations without
// racing the file Next owns; both references resolve to the same types, so it is harmless once `next-env.d.ts` exists.

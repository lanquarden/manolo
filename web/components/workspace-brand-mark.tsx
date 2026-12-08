import { MANOLO_GLYPH } from "@/components/manolo-glyph";

export function WorkspaceBrandMark({ hero = false }: { hero?: boolean }) {
  return <span className={hero ? "workspace-brand-mark workspace-brand-mark-hero" : "workspace-brand-mark"} aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="currentColor" fillRule="nonzero">
      <path d={MANOLO_GLYPH} />
    </svg>
  </span>;
}

export function WorkspaceBrandMark({ hero = false }: { hero?: boolean }) {
  return <span className={hero ? "workspace-brand-mark workspace-brand-mark-hero" : "workspace-brand-mark"} aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 18V6l8 7 8-7v12" />
    </svg>
  </span>;
}

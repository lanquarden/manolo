"use client";

import { useEffect, useState } from "react";
import { workspaceFetch } from "@/lib/workspace-api";

export type ArtifactErrorState = "loading-status" | "expired" | "forbidden" | "unavailable";

function artifactFallbackText(state: ArtifactErrorState, label: string): string {
  if (state === "expired") return `${label} expired or no longer available.`;
  if (state === "forbidden") return `Access denied: ${label.toLowerCase()} cannot be viewed.`;
  if (state === "unavailable") return `Worker unavailable: ${label.toLowerCase()} could not be loaded right now.`;
  return `Checking ${label.toLowerCase()} availability…`;
}

type ArtifactImageProps = {
  src: string;
  alt: string;
  className?: string;
  label?: string;
};

export function ArtifactImage(props: ArtifactImageProps) {
  // Key by `src` so a new URL clears any prior error fallback and unmounts/aborts any in-flight status probe.
  return <ArtifactImageView key={props.src} {...props} />;
}

function ArtifactImageView({
  src,
  alt,
  className,
  label = "Artifact",
}: ArtifactImageProps) {
  const [failedState, setFailedState] = useState<ArtifactErrorState | undefined>(undefined);

  useEffect(() => {
    if (failedState !== "loading-status") return undefined;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await workspaceFetch(src, { signal: controller.signal, timeoutMs: 5_000 });
        if (controller.signal.aborted) return;
        if (response.status === 404 || response.status === 410) {
          setFailedState("expired");
        } else if (response.status === 403) {
          setFailedState("forbidden");
        } else if (response.status === 502 || response.status === 503) {
          setFailedState("unavailable");
        } else {
          setFailedState("unavailable");
        }
      } catch {
        if (!controller.signal.aborted) setFailedState("unavailable");
      }
    })();
    return () => controller.abort();
  }, [failedState, src]);

  if (failedState !== undefined) {
    return (
      <p
        className="text-xs text-muted-foreground"
        data-artifact-state={failedState === "loading-status" ? "unavailable" : failedState}
        role="status"
      >
        {artifactFallbackText(failedState, label)}
      </p>
    );
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element -- load the owner-authenticated relay image directly from the static export
    <img
      alt={alt}
      className={className}
      loading="lazy"
      onError={() => setFailedState("loading-status")}
      src={src}
    />
  );
}

export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-xl flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="text-2xl font-semibold tracking-tight">This page does not exist</h1>
      <p className="text-sm text-muted-foreground">The Next workspace has one screen: the chat.</p>
      {/*
        A plain anchor: this export has one page, so it never needs the client router or its prefetch requests. The href is
        relative on purpose - the demo export is served at /next-workspace/ and a packaged export has no path of its own, so
        a literal /next-workspace/ would carry the demo namespace into a signed artifact.
      */}
      <a className="text-sm underline underline-offset-4" href="./">
        Back to the chat
      </a>
    </main>
  );
}

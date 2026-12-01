export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-xl flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="text-2xl font-semibold tracking-tight">This page does not exist</h1>
      <p className="text-sm text-muted-foreground">
        The Next workspace has one screen, served under /next-workspace/.
      </p>
      {/* A plain anchor: this export has one page, so it never needs the client router or its prefetch requests. */}
      <a className="text-sm underline underline-offset-4" href="/next-workspace/">
        Back to the chat
      </a>
    </main>
  );
}

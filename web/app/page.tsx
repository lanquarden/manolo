import { Chat } from "@/components/chat";

// One page, no client routing. The relay serves this export at /next-workspace/ and answers /api/* itself.
export default function Page() {
  return (
    <main className="mx-auto flex h-dvh w-full max-w-3xl flex-col gap-4 p-4 sm:p-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold tracking-tight">Manolo</h1>
        <p className="text-sm text-muted-foreground">
          A Next.js static export, served by the relay beside the existing workspace.
        </p>
      </header>
      <Chat />
    </main>
  );
}

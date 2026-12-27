import { ThemeToggle } from "@/components/theme-toggle";
import { HomeActions } from "@/features/auth/home-actions";
import { ApiStatus } from "@/features/system/api-status";

export default function HomePage() {
  return (
    <div className="mx-auto flex min-h-dvh max-w-5xl flex-col px-6">
      <header className="flex h-16 items-center justify-between">
        <span className="font-semibold tracking-tight">PDF Chat</span>
        <ThemeToggle />
      </header>

      <main className="flex flex-1 flex-col justify-center gap-12 py-16">
        <div className="space-y-5">
          <h1 className="max-w-2xl text-4xl font-semibold tracking-tight text-balance sm:text-6xl leading-[1.18] sm:leading-[1.18]">
            Ask your PDFs. See{" "}
            <mark className="text-highlight-foreground box-decoration-clone bg-transparent bg-linear-to-b from-transparent from-12% via-highlight via-12% to-highlight px-1.5">
              the exact passage
            </mark>{" "}
            behind the answer.
          </h1>
          <p className="text-muted-foreground max-w-xl text-lg text-pretty">
            Accounts work. PDF uploads and chat arrive in the next phases.
          </p>
          <HomeActions />
        </div>
        <ApiStatus />
      </main>
    </div>
  );
}

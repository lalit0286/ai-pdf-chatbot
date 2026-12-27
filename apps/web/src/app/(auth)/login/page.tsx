import type { Metadata } from "next";
import { Suspense } from "react";
import { LoginForm } from "@/features/auth/login-form";

export const metadata: Metadata = { title: "Sign in · PDF Chat" };

export default function LoginPage() {
  return (
    <div className="space-y-8">
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">Sign in</h1>
        <p className="text-muted-foreground">Welcome back. Your documents are waiting.</p>
      </div>
      {/* The form reads ?next=, which is only known in the browser. */}
      <Suspense>
        <LoginForm />
      </Suspense>
    </div>
  );
}

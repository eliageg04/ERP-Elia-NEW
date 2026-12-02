"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { ArrowLeft } from "lucide-react";

const KEY = "erpVerlauf";

function readStack(): string[] {
  try {
    return JSON.parse(sessionStorage.getItem(KEY) ?? "[]") as string[];
  } catch {
    return [];
  }
}

function writeStack(stack: string[]) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(stack.slice(-50)));
  } catch {
    // ohne Speicher: Zurück führt dann zum Dashboard
  }
}

/**
 * Zurück innerhalb des ERP – ohne Browser-Knopf und ohne Neuladen.
 * Merkt sich die besuchten ERP-Seiten; gibt es keine, geht es zum Dashboard.
 */
export function BackButton() {
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    const stack = readStack();
    if (stack[stack.length - 1] === pathname) return;
    if (stack[stack.length - 2] === pathname) stack.pop(); // zurückgegangen
    else stack.push(pathname);
    writeStack(stack);
  }, [pathname]);

  if (pathname === "/") return null;
  return (
    <button
      type="button"
      onClick={() => {
        const stack = readStack();
        if (stack.length > 1) router.back();
        else router.push("/");
      }}
      title="Zurück"
      className="flex h-9 shrink-0 items-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 text-sm font-medium text-ink-secondary hover:bg-canvas hover:text-ink"
    >
      <ArrowLeft className="h-4 w-4" />
      <span className="hidden sm:inline">Zurück</span>
    </button>
  );
}

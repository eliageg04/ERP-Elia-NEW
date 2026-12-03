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
    // ohne Speicher: Zurück führt dann in den übergeordneten Bereich
  }
}

/** Übergeordneter Bereich einer Seite – nie das Dashboard. */
export function parentOf(path: string): string | null {
  if (path === "/products/new") return "/products";
  if (path.startsWith("/products")) return "/inventory";
  const parts = path.split("/").filter(Boolean);
  if (parts.length < 2) return null; // Bereichsseite: Menü links genügt
  return `/${parts[0]}`;
}

/**
 * Zurück innerhalb des ERP: zur vorigen Seite – kam man vom Dashboard (oder
 * ohne Verlauf), in den passenden Bereich (Produkt → Bestand usw.).
 * Auf Bereichsseiten (Bestand, Vorbestellungen …) gibt es keinen Zurück-Knopf,
 * dort reicht das Menü. Ohne Zustand gerendert, damit Server und Browser gleich sind.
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

  const parent = parentOf(pathname);
  if (!parent) return null;
  return (
    <button
      type="button"
      onClick={() => {
        const stack = readStack();
        const prev = stack[stack.length - 2];
        if (prev && prev !== "/" && prev !== pathname) {
          router.back();
          return;
        }
        // In den Bereich springen, ohne dass „Zurück“ danach wieder hierher führt
        if (stack[stack.length - 1] === pathname) stack.pop();
        writeStack(stack);
        router.replace(parent);
      }}
      title="Zurück"
      className="flex h-9 shrink-0 items-center gap-1.5 rounded-md border border-border-strong bg-surface px-2.5 text-sm font-medium text-ink-secondary hover:bg-canvas hover:text-ink"
    >
      <ArrowLeft className="h-4 w-4" />
      <span className="hidden sm:inline">Zurück</span>
    </button>
  );
}

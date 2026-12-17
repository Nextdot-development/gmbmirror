"use client";
import { useEffect } from "react";
import { logOutAction } from "@/app/actions";
import { clearLists } from "@/lib/review-list";

/** Deletes customer lists of earlier days and of other accounts from this browser. Without an account: all of them. */
export function ReviewListGuard({ userId }: { userId?: string }) {
  useEffect(() => {
    const clean = () => { if (document.visibilityState === "visible") clearLists(userId); };
    clean();
    document.addEventListener("visibilitychange", clean);
    return () => document.removeEventListener("visibilitychange", clean);
  }, [userId]);
  return null;
}

/** Log out, which also deletes the customer list kept in this browser (Review Requests). */
export function LogOutForm({ className, children }: { className?: string; children: React.ReactNode }) {
  return <form action={logOutAction} onSubmit={() => clearLists()} className={className}>{children}</form>;
}

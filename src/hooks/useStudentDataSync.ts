import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";

export interface StudentSyncResult {
  ok: boolean;
  synced?: boolean;
  student_id?: string;
  roll_number?: string;
  counts?: {
    medical_leaves: number;
    health_visits: number;
    prescriptions: number;
    lab_reports: number;
    appointments: number;
  };
  issues?: string[];
  repairs?: string[];
  error?: string;
}

// Share in-flight work across dashboard/profile mounts so navigation cannot
// start overlapping repairs for the same authenticated account.
const inFlightByUser = new Map<string, Promise<StudentSyncResult>>();

function clearStudentSyncCache() {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i -= 1) {
      const key = sessionStorage.key(i);
      if (key?.startsWith("student-sync-cache:")) sessionStorage.removeItem(key);
    }
  } catch {
    // Storage may be unavailable; synchronization remains functional.
  }
}

export function useStudentDataSync(opts?: { rollNumberHint?: string; auto?: boolean }) {
  const { auto = true } = opts || {};
  const queryClient = useQueryClient();
  const [result, setResult] = useState<StudentSyncResult | null>(null);
  const [loading, setLoading] = useState(false);
  const userIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  const run = useCallback(async () => {
    setLoading(true);
    try {
      const { data: authData, error: authError } = await supabase.auth.getUser();
      if (authError) throw authError;
      const user = authData.user;
      if (!user) {
        clearStudentSyncCache();
        userIdRef.current = null;
        const unauthenticated = { ok: false, error: "Your session has expired. Please sign in again." };
        if (mountedRef.current) setResult(unauthenticated);
        return unauthenticated;
      }

      const userId = user.id;
      const previousUserId = userIdRef.current;
      if (previousUserId && previousUserId !== userId) {
        clearStudentSyncCache();
        queryClient.removeQueries({
          predicate: (query) => query.queryKey.some((part) =>
            typeof part === "string" && part.toLowerCase().includes("student")
          ),
        });
      }
      userIdRef.current = userId;

      let task = inFlightByUser.get(userId);
      if (!task) {
        task = (async () => {
          const { data, error } = await supabase.functions.invoke("student-data-sync", { body: {} });
          if (error) throw error;
          const response = data as StudentSyncResult;
          if (!response?.ok) {
            throw new Error(response?.error || response?.issues?.join("; ") || "Student data synchronization failed.");
          }
          return response;
        })();
        inFlightByUser.set(userId, task);
      }

      try {
        const response = await task;
        if (mountedRef.current) setResult(response);
        try {
          sessionStorage.setItem(
            `student-sync-cache:${userId}`,
            JSON.stringify({ ts: Date.now(), data: response })
          );
        } catch {
          // Cache is an optimization only; database reads remain authoritative.
        }
        await queryClient.invalidateQueries({
          predicate: (query) => query.queryKey.some((part) =>
            typeof part === "string" && (
              part.toLowerCase().includes("student") ||
              part.toLowerCase().includes("appointment") ||
              part.toLowerCase().includes("prescription") ||
              part.toLowerCase().includes("lab") ||
              part.toLowerCase().includes("leave") ||
              part.toLowerCase().includes("health")
            )
          ),
        });
        return response;
      } finally {
        if (inFlightByUser.get(userId) === task) inFlightByUser.delete(userId);
      }
    } catch (err) {
      const failure = {
        ok: false,
        error: err instanceof Error ? err.message : "Student data synchronization failed.",
      };
      if (mountedRef.current) setResult(failure);
      return failure;
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [queryClient]);

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    const refresh = () => {
      if (active && document.visibilityState !== "hidden") void run();
    };

    void supabase.auth.getUser().then(({ data }) => {
      if (active) userIdRef.current = data.user?.id ?? null;
    });

    const { data: authListener } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "SIGNED_OUT" || !session?.user) {
        clearStudentSyncCache();
        userIdRef.current = null;
        queryClient.removeQueries({
          predicate: (query) => query.queryKey.some((part) =>
            typeof part === "string" && part.toLowerCase().includes("student")
          ),
        });
        if (active) setResult(null);
        return;
      }
      if (event === "SIGNED_IN" || event === "TOKEN_REFRESHED" || userIdRef.current !== session.user.id) {
        userIdRef.current = session.user.id;
        refresh();
      }
    });

    if (auto) refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      mountedRef.current = false;
      authListener.subscription.unsubscribe();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [auto, queryClient, run]);

  return { result, loading, run };
}

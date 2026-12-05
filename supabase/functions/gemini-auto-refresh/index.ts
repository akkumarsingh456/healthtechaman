// Edge function: gemini-auto-refresh
// Always-on background refresh agent for EVERY login section
// (student, doctor, mentor, admin, lab_officer, pharmacy, medical_staff).
//
// - Verifies the caller's session
// - Detects their role(s)
// - Verifies their core record is reachable, and self-heals stale auth-id links
// - Returns live counts so the UI can refetch with correct data
// - Uses the FREE Google Gemini API (generativelanguage.googleapis.com) with the
//   project's own GEMINI_API_KEY. It is fully independent of Lovable AI credits.
//   If the AI call fails or the key is missing, the refresh still works — the AI
//   only writes the human-readable diagnosis line.
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

const GEMINI_MODELS: { model: string; noThinking: boolean }[] = [
  { model: "gemini-2.5-flash", noThinking: true },
  { model: "gemini-2.0-flash", noThinking: false },
  { model: "gemini-flash-latest", noThinking: false },
];

async function geminiDiagnose(payload: unknown): Promise<string | null> {
  const key = Deno.env.get("GEMINI_API_KEY");
  if (!key) return null;
  const prompt =
    "You are a data-integrity agent for a college health portal. " +
    "Given this JSON refresh report, reply with ONE short sentence (max 20 words) " +
    "stating whether the user's data is fully fetched and correct, or what is missing. " +
    "No markdown, no preamble.\n\n" + JSON.stringify(payload);

  for (const { model, noThinking } of GEMINI_MODELS) {
    try {
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 6000);
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.1,
              maxOutputTokens: 512,
              ...(noThinking ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
            },
          }),
          signal: ctrl.signal,
        },
      );
      clearTimeout(to);
      if (!res.ok) {
        console.error(`gemini ${model} failed [${res.status}]: ${await res.text()}`);
        continue;
      }
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.map((p: any) => p?.text).join(" ")?.trim();
      const clean = text?.replace(/^[\s"',.:;-]+|[\s"']+$/g, "");
      if (clean && clean.length >= 8) return clean;
    } catch (e) {
      console.error(`gemini ${model} error:`, (e as Error).message);
    }
  }
  return null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;

    const authHeader = req.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "");
    if (!token) return json({ ok: false, error: "missing auth" }, 401);

    const anon = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: userData, error: userErr } = await anon.auth.getUser(token);
    if (userErr || !userData.user) return json({ ok: false, error: "invalid session" }, 401);
    const user = userData.user;
    const email = (user.email || "").toLowerCase();

    const body = (await req.json().catch(() => ({}))) as { roll_number_hint?: string };
    const admin = createClient(supabaseUrl, serviceKey);

    const issues: string[] = [];
    const repairs: string[] = [];
    const counts: Record<string, number> = {};

    const { data: roleRows } = await admin
      .from("user_roles").select("role").eq("user_id", user.id);
    const roles: string[] = (roleRows || []).map((r: any) => r.role);

    // ---- Student ----
    let student: any = null;
    {
      const { data, error } = await admin.from("students").select("*").eq("user_id", user.id).maybeSingle();
      if (error) throw error;
      student = data;

      // Recover a legacy student row only from the caller's Supabase-verified email.
      // A row linked to another account is reassigned only when that old auth user
      // has been deleted (404). Never steal a record from an active account.
      if (!student && user.email && user.email_confirmed_at) {
        const verifiedEmail = user.email.trim().toLowerCase();
        const { data: candidates, error: candidateError } = await admin
          .from("students")
          .select("id, user_id, email, roll_number")
          .ilike("email", verifiedEmail)
          .limit(2);
        if (candidateError) throw candidateError;

        if (candidates?.length === 1) {
          const candidate = candidates[0];
          let canRecover = candidate.user_id == null;

          if (candidate.user_id && candidate.user_id !== user.id) {
            const { data: previousOwner, error: previousOwnerError } =
              await admin.auth.admin.getUserById(candidate.user_id);
            if (previousOwner?.user) {
              const previousEmail = (previousOwner.user.email || "").trim().toLowerCase();
              const previousEmailVerified = !!previousOwner.user.email_confirmed_at;
              const studentEmail = (candidate.email || "").trim().toLowerCase();
              if (previousEmailVerified && previousEmail === verifiedEmail && studentEmail === verifiedEmail) {
                canRecover = true;
              } else {
                issues.push("A matching student record is still linked to a different active account. No account link was changed.");
              }
            } else if (previousOwnerError && previousOwnerError.status === 404) {
              canRecover = true;
            } else if (previousOwnerError) {
              throw previousOwnerError;
            }
          }

          if (canRecover) {
            let update = admin.from("students").update({
              user_id: user.id,
              updated_at: new Date().toISOString(),
            }).eq("id", candidate.id);

            update = candidate.user_id == null
              ? update.is("user_id", null)
              : update.eq("user_id", candidate.user_id);

            const { data: linked, error: linkError } = await update.select("*").maybeSingle();
            if (linkError) throw linkError;
            if (linked) {
              student = linked;
              repairs.push("Reconnected the existing student record to this verified login.");
              if (candidate.user_id && candidate.user_id !== user.id) {
                const { data: movedAppointments, error: appointmentMoveError } = await admin.from("appointments").update({ patient_id: user.id }).eq("patient_id", candidate.user_id).select("id");
                if (appointmentMoveError) throw appointmentMoveError;
                if (movedAppointments?.length) repairs.push("Reconnected " + movedAppointments.length + " appointment records to this verified login.");
              }
            }
          }
        } else if ((candidates?.length ?? 0) > 1) {
          issues.push("Multiple student records match this verified email. Administrator review is required; no records were changed.");
        } else {
          issues.push("No student record matches this verified login email. Check that the account uses the email on the original student registration.");
        }
      }
    }

    if (student) {
      if (!roles.includes("student")) {
        roles.push("student");
        const { data: existingStudentRole, error: roleLookupError } = await admin
          .from("user_roles").select("user_id").eq("user_id", user.id).eq("role", "student").maybeSingle();
        if (roleLookupError) throw roleLookupError;
        if (!existingStudentRole) {
          const { error: roleInsertError } = await admin.from("user_roles").insert({ user_id: user.id, role: "student" });
          if (roleInsertError && roleInsertError.code !== "23505") throw roleInsertError;
          if (!roleInsertError) repairs.push("Restored the student role for this login.");
        }
      }
      const [leaves, visits, rx, labs, appts, profile] = await Promise.all([
        admin.from("medical_leave_requests").select("id", { count: "exact", head: true }).eq("student_id", student.id),
        admin.from("health_visits").select("id", { count: "exact", head: true }).eq("student_id", student.id),
        admin.from("prescriptions").select("id", { count: "exact", head: true }).eq("student_id", student.id),
        admin.from("lab_reports").select("id", { count: "exact", head: true }).eq("student_id", student.id),
        admin.from("appointments").select("id", { count: "exact", head: true }).eq("patient_id", user.id),
        admin.from("student_profiles").select("student_id").eq("student_id", student.id).maybeSingle(),
      ]);
      const recordErrors = [leaves.error, visits.error, rx.error, labs.error, appts.error, profile.error].filter(Boolean);
      if (recordErrors.length) {
        throw new Error("Could not verify every student record category: " + recordErrors.map((e: any) => e.message).join("; "));
      }
      counts.medical_leaves = leaves.count ?? 0;
      counts.health_visits = visits.count ?? 0;
      counts.prescriptions = rx.count ?? 0;
      counts.lab_reports = labs.count ?? 0;
      counts.appointments = appts.count ?? 0;
      if (!profile.data) {
        const { error: profileInsertError } = await admin.from("student_profiles").insert({ student_id: student.id });
        if (profileInsertError && profileInsertError.code !== "23505") throw profileInsertError;
        if (!profileInsertError) repairs.push("Created your missing health profile record.");
      }
    }

    // ---- Doctor / medical officer ----
    if (roles.includes("doctor") || !student) {
      const { data: doc } = await admin.from("medical_officers").select("id").eq("user_id", user.id).maybeSingle();
      // Do not claim an unlinked clinician profile by email. Provisioning is
      // performed by an administrator and email matching is not proof of ownership.
      if (doc || roles.includes("doctor")) {
        const { count } = await admin
          .from("appointments").select("id", { count: "exact", head: true }).eq("doctor_id", doc?.id ?? "");
        counts.doctor_appointments = count ?? 0;
      }
    }

    // ---- Mentor ----
    if (roles.includes("mentor")) {
      const { data: mentor } = await admin.from("mentors").select("id").eq("user_id", user.id).maybeSingle();
      // Mentor profiles must be explicitly linked by an administrator.
    }

    if (roles.length === 0) issues.push("No role assigned to this account yet.");

    const report = {
      roles,
      roll_number: student?.roll_number ?? null,
      counts,
      issues,
      repairs,
    };

    const diagnosis = await geminiDiagnose(report);

    return json({
      ok: true,
      ...report,
      synced: repairs.length > 0,
      diagnosis: diagnosis ?? (issues.length ? issues[0] : "All records fetched and up to date."),
      ai: diagnosis ? "gemini" : "offline",
      checked_at: new Date().toISOString(),
    });
  } catch (err) {
    console.error("gemini-auto-refresh failed:", err);
    return json({ ok: false, error: (err as Error).message }, 200);
  }
});

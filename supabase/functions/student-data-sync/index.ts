// Edge function: student-data-sync
// Self-healing data fetch for the logged-in student.
// - Verifies the auth user
// - Locates only the student record already linked to the verified auth user
// - Never treats a submitted email or roll number as proof of record ownership
// - Returns a health report of related rows so the UI can show what was repaired
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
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

    // Verify user with anon client
    const anon = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: userData, error: userErr } = await anon.auth.getUser(token);
    if (userErr || !userData.user) {
      return json({ ok: false, error: "invalid session" }, 401);
    }
    const user = userData.user;

    // Consume the request body for compatibility, but never use user-supplied
    // identifiers to discover or reassign a student record.
    await req.json().catch(() => ({}));

    const admin = createClient(supabaseUrl, serviceKey);
    const issues: string[] = [];
    const repairs: string[] = [];

    // Resolve this student by the authenticated user id first.
    let { data: student, error: studentLookupError } = await admin.from("students").select("*").eq("user_id", user.id).maybeSingle();
    if (studentLookupError) throw studentLookupError;
    // Recover legacy rows only through the caller's verified email.
    // Never take a row from another active auth account.
    if (!student && user.email && user.email_confirmed_at) {
      const verifiedEmail = user.email.trim().toLowerCase();
      // Escape PostgREST ILIKE metacharacters so this is an exact email match,
      // not a wildcard search that could select another student's record.
      const exactEmailPattern = verifiedEmail.replace(/[\\%_]/g, "\\      const { data: candidates, error: candidateError } = await admin.from("students").select("id, user_id, email").ilike("email", verifiedEmail).limit(2);");
      const { data: candidates, error: candidateError } = await admin.from("students")
        .select("id, user_id, email")
        .ilike("email", exactEmailPattern)
        .limit(2);
      if (candidateError) throw candidateError;
      if (candidates?.length === 1) {
        const candidate = candidates[0];
        let canRecover = candidate.user_id == null;
        const previousUserId = candidate.user_id && candidate.user_id !== user.id
          ? candidate.user_id
          : null;
        if (previousUserId) {
          const { data: previousOwner, error: previousOwnerError } =
            await admin.auth.admin.getUserById(previousUserId);
          if (previousOwner?.user) {
            // A stale auth UUID may be replaced only when BOTH the current
            // login and the previous owner have independently verified the
            // exact same email as the student record.
            const previousEmail = (previousOwner.user?.email || "").trim().toLowerCase();
            const previousEmailVerified = !!previousOwner.user?.email_confirmed_at;
            const studentEmail = (candidate.email || "").trim().toLowerCase();
            if (
              previousEmailVerified &&
              previousEmail === verifiedEmail &&
              studentEmail === verifiedEmail
            ) {
              canRecover = true;
            } else {
              issues.push("The student record is linked to a different active account. No account link was changed.");
            }
          } else if (previousOwnerError && previousOwnerError.status === 404) {
            canRecover = true;
          } else if (previousOwnerError) {
            throw previousOwnerError;
          }
        }
        if (canRecover) {
          let update = admin.from("students").update({ user_id: user.id, updated_at: new Date().toISOString() }).eq("id", candidate.id);
          update = candidate.user_id == null ? update.is("user_id", null) : update.eq("user_id", candidate.user_id);
          const { data: linked, error: linkError } = await update.select("*").maybeSingle();
          if (linkError) throw linkError;
          if (linked) {
            student = linked;
            repairs.push("Reconnected your existing student record to this verified login.");
            // Appointments are keyed by auth user id rather than students.id.
            // Keep those records attached to the same verified email owner
            // when repairing a stale auth UUID.
            if (previousUserId) {
              const { data: movedAppointments, error: appointmentMoveError } = await admin
                .from("appointments")
                .update({ patient_id: user.id })
                .eq("patient_id", previousUserId)
                .select("id");
              if (appointmentMoveError) throw appointmentMoveError;
              if (movedAppointments?.length) {
                repairs.push(`Reconnected ${movedAppointments.length} appointment records to this verified login.`);
              }
            }
          }
        }
      } else if ((candidates?.length ?? 0) > 1) issues.push("Multiple student records match this verified email. Administrator review is required.");
      else issues.push("No student record matches this verified login email.");
    }
    if (!student) return json({ ok: false, synced: false, issues: issues.length ? issues : ["No student record found for this account."], repairs });
    const { data: existingRole, error: roleLookupError } = await admin.from("user_roles").select("user_id").eq("user_id", user.id).eq("role", "student").maybeSingle();
    if (roleLookupError) throw roleLookupError;
    if (!existingRole) {
      const { error: roleInsertError } = await admin.from("user_roles").insert({ user_id: user.id, role: "student" });
      if (roleInsertError && roleInsertError.code !== "23505") throw roleInsertError;
      if (!roleInsertError) repairs.push("Restored the student role for this login.");
    }
    // Pull related counts to surface visibility
    const [leavesRes, visitsRes, prescriptionsRes, labsRes, apptsRes, profileRes] =
      await Promise.all([
        admin.from("medical_leave_requests").select("id", { count: "exact", head: true }).eq("student_id", student.id),
        admin.from("health_visits").select("id", { count: "exact", head: true }).eq("student_id", student.id),
        admin.from("prescriptions").select("id", { count: "exact", head: true }).eq("student_id", student.id),
        admin.from("lab_reports").select("id", { count: "exact", head: true }).eq("student_id", student.id),
        admin.from("appointments").select("id", { count: "exact", head: true }).eq("patient_id", user.id),
        admin.from("student_profiles").select("student_id").eq("student_id", student.id).maybeSingle(),
      ]);

    const countErrors = [
      leavesRes.error, visitsRes.error, prescriptionsRes.error,
      labsRes.error, apptsRes.error, profileRes.error,
    ].filter(Boolean);
    if (countErrors.length) {
      throw new Error(`Could not verify every student record category: ${countErrors.map((e: any) => e.message).join("; ")}`);
    }

    if (!profileRes.data) {
      const { error: profileInsertError } = await admin
        .from("student_profiles")
        .insert({ student_id: student.id });
      if (profileInsertError && profileInsertError.code !== "23505") throw profileInsertError;
      if (!profileInsertError) {
        issues.push("Extended health profile was missing — an empty profile shell was initialized.");
        repairs.push("Initialized student health profile shell.");
      }
    }

    return json({
      ok: true,
      synced: repairs.length > 0,
      student_id: student.id,
      roll_number: student.roll_number,
      counts: {
        medical_leaves: leavesRes.count ?? 0,
        health_visits: visitsRes.count ?? 0,
        prescriptions: prescriptionsRes.count ?? 0,
        lab_reports: labsRes.count ?? 0,
        appointments: apptsRes.count ?? 0,
      },
      issues,
      repairs,
    });
  } catch (err) {
    console.error("student-data-sync failed:", err);
    return json({ ok: false, error: (err as Error).message }, 200);
  }
});
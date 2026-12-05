-- Restore student dashboard reads without weakening cross-account isolation.
-- The legacy doctor policy queried health_visits while health_visits queried
-- students, creating a recursive RLS dependency on the students table.

DROP POLICY IF EXISTS "Doctors can view students with appointments or visits" ON public.students;
DROP POLICY IF EXISTS "Doctors can view students via limited view" ON public.students;
DROP POLICY IF EXISTS "Doctors can search students for referrals" ON public.students;

-- Resolve the current authenticated user's student row without re-entering
-- students RLS from policies on related tables.
CREATE OR REPLACE FUNCTION public.current_student_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET row_security = off
AS $$
  SELECT s.id
  FROM public.students AS s
  WHERE s.user_id = auth.uid()
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.current_student_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.current_student_id() TO authenticated;

-- Health profile
DROP POLICY IF EXISTS "Students can view own profile" ON public.student_profiles;
DROP POLICY IF EXISTS "Students can insert own profile" ON public.student_profiles;
DROP POLICY IF EXISTS "Students can update own profile" ON public.student_profiles;
CREATE POLICY "Students can view own profile"
ON public.student_profiles FOR SELECT TO authenticated
USING (student_id = public.current_student_id());
CREATE POLICY "Students can insert own profile"
ON public.student_profiles FOR INSERT TO authenticated
WITH CHECK (student_id = public.current_student_id());
CREATE POLICY "Students can update own profile"
ON public.student_profiles FOR UPDATE TO authenticated
USING (student_id = public.current_student_id())
WITH CHECK (student_id = public.current_student_id());

-- Clinical visits
DROP POLICY IF EXISTS "Students can view own health visits" ON public.health_visits;
CREATE POLICY "Students can view own health visits"
ON public.health_visits FOR SELECT TO authenticated
USING (student_id = public.current_student_id());

-- Leave history and workflow
DROP POLICY IF EXISTS "Students can view own leave requests" ON public.medical_leave_requests;
DROP POLICY IF EXISTS "Students can update own leave requests" ON public.medical_leave_requests;
CREATE POLICY "Students can view own leave requests"
ON public.medical_leave_requests FOR SELECT TO authenticated
USING (student_id = public.current_student_id());
CREATE POLICY "Students can update own leave requests"
ON public.medical_leave_requests FOR UPDATE TO authenticated
USING (student_id = public.current_student_id())
WITH CHECK (student_id = public.current_student_id());

-- Prescriptions and their items
DROP POLICY IF EXISTS "Students can view own prescriptions" ON public.prescriptions;
CREATE POLICY "Students can view own prescriptions"
ON public.prescriptions FOR SELECT TO authenticated
USING (student_id = public.current_student_id());

DROP POLICY IF EXISTS "Students can view own prescription items" ON public.prescription_items;
CREATE POLICY "Students can view own prescription items"
ON public.prescription_items FOR SELECT TO authenticated
USING (
  prescription_id IN (
    SELECT p.id
    FROM public.prescriptions AS p
    WHERE p.student_id = public.current_student_id()
  )
);

-- Lab reports
DROP POLICY IF EXISTS "Students can view own lab reports" ON public.lab_reports;
CREATE POLICY "Students can view own lab reports"
ON public.lab_reports FOR SELECT TO authenticated
USING (student_id = public.current_student_id());

-- Other student-owned data
DROP POLICY IF EXISTS "Students can view own priority assessments" ON public.priority_assessments;
CREATE POLICY "Students can view own priority assessments"
ON public.priority_assessments FOR SELECT TO authenticated
USING (student_id = public.current_student_id());

DROP POLICY IF EXISTS "Students view own shares" ON public.health_share_recipients;
CREATE POLICY "Students view own shares"
ON public.health_share_recipients FOR SELECT TO authenticated
USING (
  student_id = public.current_student_id()
  OR has_role(auth.uid(), 'admin'::app_role)
  OR has_role(auth.uid(), 'doctor'::app_role)
);

DROP POLICY IF EXISTS "Students insert own shares" ON public.health_share_recipients;
CREATE POLICY "Students insert own shares"
ON public.health_share_recipients FOR INSERT TO authenticated
WITH CHECK (
  sender_user_id = auth.uid()
  AND student_id = public.current_student_id()
);

-- The private lab-report bucket uses the same owner resolver, avoiding a
-- students-table policy traversal during storage authorization.
DROP POLICY IF EXISTS "Students can read own lab report files" ON storage.objects;
CREATE POLICY "Students can read own lab report files"
ON storage.objects FOR SELECT TO authenticated
USING (
  bucket_id = 'lab-reports'
  AND (storage.foldername(name))[1] = public.current_student_id()::text
);

COMMENT ON FUNCTION public.current_student_id() IS
'Returns the student row linked to auth.uid(); SECURITY DEFINER prevents recursive RLS evaluation in student-owned table policies.';

-- Student leave-approval timeline
DROP POLICY IF EXISTS "Students can view own leave workflow" ON public.leave_approval_workflow;
CREATE POLICY "Students can view own leave workflow"
ON public.leave_approval_workflow FOR SELECT TO authenticated
USING (
  medical_leave_request_id IN (
    SELECT mlr.id
    FROM public.medical_leave_requests AS mlr
    WHERE mlr.student_id = public.current_student_id()
  )
);

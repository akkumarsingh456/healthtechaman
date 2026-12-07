-- Break the remaining students <-> mentors RLS recursion without disabling RLS.
-- All helper lookups are scoped to auth.uid(), use a fixed search_path, and
-- bypass table RLS only inside these narrowly scoped SECURITY DEFINER functions.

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

CREATE OR REPLACE FUNCTION public.current_mentor_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET row_security = off
AS $$
  SELECT m.id
  FROM public.mentors AS m
  WHERE m.user_id = auth.uid()
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.current_mentor_name()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET row_security = off
AS $$
  SELECT m.name
  FROM public.mentors AS m
  WHERE m.user_id = auth.uid()
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.current_student_mentor_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET row_security = off
AS $$
  SELECT s.mentor_id
  FROM public.students AS s
  WHERE s.user_id = auth.uid()
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.current_student_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.current_mentor_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.current_mentor_name() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.current_student_mentor_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.current_student_id() TO authenticated;
GRANT EXECUTE ON FUNCTION public.current_mentor_id() TO authenticated;
GRANT EXECUTE ON FUNCTION public.current_mentor_name() TO authenticated;
GRANT EXECUTE ON FUNCTION public.current_student_mentor_id() TO authenticated;

-- Mentors may see only their own profile, admin-visible profiles, and the
-- mentor profile explicitly assigned to the authenticated student.
DROP POLICY IF EXISTS "Users can view their relevant mentor profiles" ON public.mentors;
DROP POLICY IF EXISTS "Mentors can view own profile or admins can view all" ON public.mentors;
CREATE POLICY "Users can view their relevant mentor profiles"
ON public.mentors
FOR SELECT
TO authenticated
USING (
  user_id = auth.uid()
  OR public.has_role(auth.uid(), 'admin'::app_role)
  OR id = public.current_student_mentor_id()
);

-- Mentors may see only students assigned to their mentor row or explicitly
-- listed by the mentor name, preserving the existing assignment behavior.
DROP POLICY IF EXISTS "Mentors can view students who listed them" ON public.students;
CREATE POLICY "Mentors can view students who listed them"
ON public.students
FOR SELECT
TO authenticated
USING (
  public.has_role(auth.uid(), 'mentor'::app_role)
  AND (
    mentor_id = public.current_mentor_id()
    OR (
      public.current_mentor_name() IS NOT NULL
      AND lower(btrim(mentor_name)) = lower(btrim(public.current_mentor_name()))
    )
  )
);

COMMENT ON FUNCTION public.current_student_id() IS
'Returns only the student row linked to auth.uid(); SECURITY DEFINER avoids recursive RLS.';
COMMENT ON FUNCTION public.current_mentor_id() IS
'Returns only the mentor row linked to auth.uid(); SECURITY DEFINER avoids recursive RLS.';
COMMENT ON FUNCTION public.current_mentor_name() IS
'Returns the name of the mentor row linked to auth.uid(); SECURITY DEFINER avoids recursive RLS.';
COMMENT ON FUNCTION public.current_student_mentor_id() IS
'Returns the assigned mentor ID from the student row linked to auth.uid(); SECURITY DEFINER avoids recursive RLS.';

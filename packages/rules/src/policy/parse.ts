// Parse a policy object (already loaded from YAML) into a Policy. Fails **open** per CLAUDE.md §4: an invalid policy yields no
// rules and an error to surface, so a broken file never silently enforces or disables anything unexpectedly.
import { EMPTY_POLICY, type Policy, PolicySchema } from "./schema.ts";

export function parsePolicy(value: unknown): { policy: Policy; error: string | null } {
  const parsed = PolicySchema.safeParse(value ?? {});
  if (parsed.success) return { policy: parsed.data, error: null };
  return {
    policy: EMPTY_POLICY,
    error: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "),
  };
}

"use client";

import { Label } from "@/components/ui/label";
import { SearchableCheckList } from "@/components/shared/searchable-check-list";

interface OwnerCandidate {
  id: string;
  name: string | null;
  email: string;
  /** false = a stored Owner who has since been deactivated: shown (labelled "(inactive)") and removable, never offered anew. */
  isActive?: boolean;
}

/**
 * The Owner(s) selector for every Project — Project setup from an approved
 * Request, manual Project creation (standalone + inline) and the Project
 * edit page. Eligibility is enforced server-side
 * (resolveSystemWideActiveUserIds): any active user in the system, at least
 * one. On a manual Project edit, an already stored inactive Owner is kept
 * unless removed.
 */
export function ProjectOwnersPicker({
  users,
  selected,
  onToggle,
}: {
  /** System-wide active users (GET /api/users). */
  users: OwnerCandidate[];
  selected: Set<string>;
  onToggle: (userId: string) => void;
}) {
  return (
    <div className="space-y-2">
      <Label htmlFor="project-owners">
        Owner(s) <span className="text-destructive">*</span>
      </Label>
      <p id="project-owners-helper" className="text-xs text-muted-foreground">
        Any active user in the system — not limited to this department. At least one is required.
      </p>
      <SearchableCheckList
        id="project-owners"
        testId="project-owners"
        ariaDescribedBy="project-owners-helper"
        items={users.map((u) => ({ id: u.id, label: u.name ?? u.email, searchText: u.email, inactive: u.isActive === false }))}
        selected={selected}
        onToggle={onToggle}
        searchPlaceholder="Search by name or email…"
        emptyText="No active users exist. Contact an administrator."
        noMatchText={(q) => `No users match "${q}".`}
      />
    </div>
  );
}

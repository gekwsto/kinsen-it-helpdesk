-- Project Request "Team Concerned" as real Department relations.
--
-- Additive only: creates the implicit many-to-many join table for
-- ProjectRequest.teamConcernedDepartments <-> Department. The existing free-
-- text ProjectRequest."teamConcerned" column is NOT changed or migrated: it
-- stays as the historical value for rows submitted before this change.
-- No data is modified.

CREATE TABLE "_ProjectRequestTeamConcerned" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,

    CONSTRAINT "_ProjectRequestTeamConcerned_AB_pkey" PRIMARY KEY ("A","B")
);

CREATE INDEX "_ProjectRequestTeamConcerned_B_index" ON "_ProjectRequestTeamConcerned"("B");

ALTER TABLE "_ProjectRequestTeamConcerned" ADD CONSTRAINT "_ProjectRequestTeamConcerned_A_fkey" FOREIGN KEY ("A") REFERENCES "Department"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "_ProjectRequestTeamConcerned" ADD CONSTRAINT "_ProjectRequestTeamConcerned_B_fkey" FOREIGN KEY ("B") REFERENCES "ProjectRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

import { redirect } from "next/navigation";

// Project Parent moved from Administration to the Projects section
// (canonical route /projects/project-parents — see
// app/(main)/projects/project-parents/page.tsx). This route is kept as an
// alias so existing bookmarks/links never break. No auth check here:
// redirect() carries no data of its own, and the destination page enforces
// projectParent.manage itself.
export default function AdminProjectParentsRedirectPage() {
  redirect("/projects/project-parents");
}

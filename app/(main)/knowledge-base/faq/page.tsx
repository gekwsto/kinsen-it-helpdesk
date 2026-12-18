import { Suspense } from "react";
import Link from "next/link";
import { KbBrowseClient } from "@/components/knowledge-base/kb-browse-client";

export default function KnowledgeBaseFaqPage() {
  return (
    <div className="mx-auto max-w-5xl space-y-4">
      <div>
        <p className="text-sm text-muted-foreground"><Link href="/knowledge-base" className="hover:underline">Knowledge Base</Link> › FAQ</p>
        <h1 className="text-2xl font-bold">Frequently Asked Questions</h1>
      </div>
      <Suspense><KbBrowseClient defaultType="FAQ" /></Suspense>
    </div>
  );
}

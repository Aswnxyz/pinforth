import type { Metadata } from "next";
import { CenteredShell } from "@/components/app/centered-shell";
import { ApproveContent } from "./approve-content";

export const metadata: Metadata = {
  title: "Review and approve",
  description: "Approve a version of your website or ask for changes.",
  referrer: "no-referrer",
  robots: {
    index: false,
    follow: false,
  },
};

export default function ApprovePage() {
  return (
    <CenteredShell>
      <ApproveContent />
    </CenteredShell>
  );
}

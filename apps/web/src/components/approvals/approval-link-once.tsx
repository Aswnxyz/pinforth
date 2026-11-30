import Link from "next/link";
import type { ApprovalRequestDetail } from "@/lib/approvals/api";
import { formatDateTime } from "@/lib/approvals/approval-values";
import { primaryButton, secondaryButton } from "@/components/issues/verification/styles";
import { ClientSnapshot } from "./client-snapshot";
import { LinkReveal } from "./link-reveal";

/**
 * The one moment an approval link is readable: the API keeps only its hash.
 * With `link: null` (a create that was replayed) there is nothing to show,
 * and a new link has to be made on the request page.
 */
export function ApprovalLinkOnce({
  request,
  link,
  requestHref,
  onDone,
}: {
  request: ApprovalRequestDetail;
  link: string | null;
  requestHref: string;
  onDone?: () => void;
}) {
  return (
    <div className="space-y-5">
      {link ? (
        <div className="space-y-3">
          <div>
            <h2 className="text-base font-semibold text-foreground">Approval link ready</h2>
            <p className="mt-0.5 text-sm leading-6 text-muted-foreground">
              Copy it now and send it to {request.approverName}.{" "}
              <strong className="font-semibold text-foreground">It won’t be shown again.</strong>{" "}
              It works until {formatDateTime(request.expiresAt)}.
            </p>
          </div>
          <LinkReveal id={request.id} link={link} />
        </div>
      ) : (
        <div role="status" className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">The request was created</h2>
          <p className="text-sm leading-6 text-muted-foreground">
            Its link can’t be shown again. Open the request and make a new link to send to {request.approverName}.
          </p>
        </div>
      )}

      <div className="space-y-2">
        <p className="text-sm font-medium text-foreground">What {request.approverName} will see</p>
        <div className="rounded-md border border-border p-4">
          <ClientSnapshot snapshot={request.snapshot} />
        </div>
      </div>

      <div className="flex flex-col gap-2 sm:flex-row">
        <Link href={requestHref} className={`${primaryButton} h-11`}>
          {link ? "Open the request" : "Open the request to make a link"}
        </Link>
        {onDone ? (
          <button type="button" onClick={onDone} className={`${secondaryButton} sm:w-auto`}>
            Done
          </button>
        ) : null}
      </div>
    </div>
  );
}

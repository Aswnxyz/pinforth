import { FormAlert } from "@/components/ui/form-alert";

export const primaryButton =
  "inline-flex h-11 w-full items-center justify-center rounded-md bg-accent px-4 text-sm font-semibold text-accent-foreground shadow-xs transition-colors hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent sm:w-auto";

export function Working({ title, body }: { title: string; body?: string }) {
  return (
    <div role="status" className="flex items-start gap-3">
      <span
        aria-hidden="true"
        className="mt-1.5 size-4 shrink-0 animate-spin rounded-full border-2 border-accent border-t-transparent"
      />
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-foreground">{title}</h1>
        {body ? <p className="mt-1.5 text-sm leading-6 text-muted-foreground">{body}</p> : null}
      </div>
    </div>
  );
}

export function Message({ title, body, detail }: { title: string; body?: string; detail?: string }) {
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-foreground">{title}</h1>
        {body ? <p className="mt-1.5 text-sm leading-6 text-muted-foreground">{body}</p> : null}
      </div>
      {detail ? <FormAlert>{detail}</FormAlert> : null}
    </div>
  );
}

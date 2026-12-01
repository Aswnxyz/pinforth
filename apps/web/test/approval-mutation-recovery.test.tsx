/** @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useActorBoundSend } from "@/components/approvals/use-actor-bound-send";
import type { ApprovalApiOutcome } from "@/lib/approvals/api";

type Payload = { clientMutationId: string; environmentId: string; deploymentId: string; approverEmail: string };
const isPayload = (value: unknown): value is Payload =>
  !!value && typeof value === "object" &&
  typeof (value as Payload).clientMutationId === "string" &&
  typeof (value as Payload).environmentId === "string" &&
  typeof (value as Payload).deploymentId === "string" &&
  typeof (value as Payload).approverEmail === "string";
const mocks = vi.hoisted(() => ({ send: vi.fn() }));

let root: Root | null = null;
let container: HTMLDivElement;
let currentScope = "";
let currentActor = "";
const holder: { sender?: ReturnType<typeof useActorBoundSend<Payload, { link: string | null }>> } = {};
function capture(next: ReturnType<typeof useActorBoundSend<Payload, { link: string | null }>>) { holder.sender = next; }
function getSender() { return holder.sender!; }

function Probe({ scope, actorId }: { scope: string; actorId: string }) {
  const current = useActorBoundSend<Payload, { link: string | null }>(mocks.send, {
    scope,
    actorId,
    validInput: isPayload,
  });
  capture(current);
  return createElement("div", null,
    current.unconfirmed ? "Recovery available" : "Ready",
    current.actorMismatch ? " Account changed" : "",
  );
}

function mount(scope = currentScope, actorId = currentActor) {
  currentScope = scope;
  currentActor = actorId;
  if (!root) root = createRoot(container);
  return act(() => root?.render(createElement(Probe, { scope, actorId })));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  delete holder.sender;
  currentScope = `actor-a|org|project|env|${crypto.randomUUID()}`;
  currentActor = "actor-a";
  mocks.send.mockReset();
});

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  root = null;
  container.remove();
  vi.unstubAllGlobals();
});

const input: Payload = {
  clientMutationId: "original-mutation-id",
  environmentId: "environment-1",
  deploymentId: "deployment-7",
  approverEmail: "client@example.com",
};

describe("approval creation recovery", () => {
  it("restores the exact actor and payload after a committed creation loses its response", async () => {
    await mount(currentScope, "actor-a");
    const calls: Array<{ payload: Payload; actorId: string }> = [];
    let serverRequestExists = false;
    mocks.send.mockImplementation(async (payload: Payload, actorId: string) => {
      calls.push({ payload, actorId });
      if (calls.length === 1) {
        serverRequestExists = true;
        return { status: "unavailable", message: "response lost after commit" } satisfies ApprovalApiOutcome<{ link: string | null }>;
      }
      return { status: "success", data: { link: null }, created: false } satisfies ApprovalApiOutcome<{ link: string | null }>;
    });

    await act(async () => { await getSender().send(input, "actor-a"); });
    expect(serverRequestExists).toBe(true);
    expect(container.textContent).toContain("Recovery available");
    const saved = JSON.parse(sessionStorage.getItem(`pinforth:approval-create:v1:${currentScope}`)!);
    expect(saved.sent).toEqual({ input, actorId: "actor-a" });
    expect(JSON.stringify(saved)).not.toMatch(/pf_ap_|https?:/);

    await act(() => root?.unmount());
    root = null;
    delete holder.sender;
    await mount();
    expect(container.textContent).toContain("Recovery available");

    await act(async () => { await getSender().resend(); });
    expect(calls).toEqual([{ payload: input, actorId: "actor-a" }, { payload: input, actorId: "actor-a" }]);
    expect(sessionStorage.getItem(`pinforth:approval-create:v1:${currentScope}`)).toBeNull();
    expect(getSender().unconfirmed).toBeNull();
  });

  it("does not expose or retry actor A's recovery under actor B and lets A reconcile it later", async () => {
    await mount();
    const actorAScope = currentScope;
    mocks.send.mockResolvedValue({ status: "unavailable", message: "lost" });
    await act(async () => { await getSender().send(input, "actor-a"); });

    await act(() => root?.unmount());
    root = null;
    delete holder.sender;
    await mount("actor-b|org|project|env", "actor-b");
    expect(getSender().unconfirmed).toBeNull();
    expect(container.textContent).toContain("Ready");
    expect(mocks.send).toHaveBeenCalledTimes(1);

    await act(() => root?.unmount());
    root = null;
    await mount(actorAScope, "actor-a");
    expect(getSender().unconfirmed?.actorId).toBe("actor-a");
    mocks.send.mockResolvedValueOnce({ status: "conflict", code: "AUTH_ACTOR_MISMATCH", message: "changed" });
    await act(async () => { await getSender().resend(); });
    expect(getSender().actorMismatch).toBe(true);
    let sessionActor = "actor-b";
    await act(async () => { await getSender().reconcile(async () => sessionActor); });
    expect(getSender().actorMismatch).toBe(true);
    sessionActor = "actor-a";
    await act(async () => { await getSender().reconcile(async () => sessionActor); });
    expect(getSender().actorMismatch).toBe(false);
  });

  it("keeps recovery usable when sessionStorage is unavailable", async () => {
    await mount();
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage disabled"); });
    mocks.send.mockResolvedValue({ status: "unavailable", message: "lost" });
    await act(async () => { await getSender().send(input, "actor-a"); });
    expect(getSender().unconfirmed?.input).toEqual(input);
    Storage.prototype.setItem = setItem;
  });
});

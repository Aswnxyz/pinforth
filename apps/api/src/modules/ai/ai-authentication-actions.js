import { z } from "zod";

const instructions = {
  REQUEST_OTP: "Use the verified application control to request a verification code.",
  ENTER_OTP: "Enter the verification code in the verified application field.",
  ENTER_PASSWORD: "Enter your password in the verified application field.",
  SUBMIT_VERIFICATION: "Submit the verified application form.",
  REQUEST_PASSWORD_RESET: "Use the verified application control to request a password reset link.",
};
const actionSchema = z.strictObject({
  kind: z.enum(["REQUEST_OTP", "ENTER_OTP", "ENTER_PASSWORD", "SUBMIT_VERIFICATION", "REQUEST_PASSWORD_RESET"]),
  controlId: z.uuid(),
  destinationId: z.uuid(),
});
export const authenticationActionsSchema = z.array(actionSchema).max(5);

export function resolveAuthenticationActions(actions, environment, verifiedActions = []) {
  if (!environment) return [];
  // An Environment row identifies a website. It does not establish verification
  // of any controls or account destinations. No current integration supplies grants.
  return actions.filter(action => verifiedActions.some(grant =>
    grant.projectId === environment.projectId && grant.environmentId === environment.id &&
    grant.kind === action.kind && grant.controlId === action.controlId &&
    grant.destinationId === action.destinationId,
  )).map(({ kind }) => instructions[kind]);
}

export function suppressCredentialInstructions(kind, output, unverifiedFields) {
  const allowed = field => !unverifiedFields.has(field);
  if (kind === "DUPLICATES") return { matches: output.matches.filter((_match, index) => allowed(`matches[${index}].reason`)) };
  if (!allowed("title")) return null;
  const safeItems = key => output[key].filter((_item, index) => allowed(`${key}[${index}]`));
  return {
    ...output,
    reproSteps: safeItems("reproSteps"),
    acceptanceCriteria: safeItems("acceptanceCriteria"),
    clarifyingQuestions: safeItems("clarifyingQuestions"),
  };
}

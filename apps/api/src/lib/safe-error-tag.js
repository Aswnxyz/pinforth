import { getSystemErrorMap, types } from "node:util";

const errorNames = new Set([
  "Error", "AggregateError", "EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError",
  "AbortError", "TimeoutError", "PrismaClientKnownRequestError", "PrismaClientUnknownRequestError",
  "PrismaClientInitializationError", "PrismaClientValidationError", "PrismaClientRustPanicError",
]);
const errorCodes = new Set([
  ...[...getSystemErrorMap().values()].map(([code]) => code),
  "ERR_INVALID_ARG_TYPE", "ABORT_ERR", "EAUTH", "ECONNECTION", "EDNS", "EENVELOPE", "EMESSAGE", "ESOCKET", "ETLS",
]);

const isPrismaCode = (value) => typeof value === "string" && value.length === 5 && /^P\d{4}$/.test(value);
const ownValue = (object, key) => Object.getOwnPropertyDescriptor(object, key)?.value;

export function safeErrorTag(error) {
  if (!error || typeof error !== "object" || types.isProxy(error)) return "UnknownError";

  // Read data properties only. Error accessors and proxies can execute arbitrary code.
  const prototype = Object.getPrototypeOf(error);
  const name = ownValue(error, "name")
    ?? (prototype && !types.isProxy(prototype) ? ownValue(prototype, "name") : undefined);
  const code = ownValue(error, "code");
  // Prisma initialization errors use errorCode instead of code.
  const prismaCode = ownValue(error, "errorCode");
  const safeName = errorNames.has(name) ? name : types.isNativeError(error) ? "Error" : "UnknownError";
  const safeCode = errorCodes.has(code) || isPrismaCode(code) ? code : isPrismaCode(prismaCode) ? prismaCode : null;
  return safeCode ? `${safeName}:${safeCode}` : safeName;
}

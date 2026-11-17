import { createHmac, timingSafeEqual } from "node:crypto";
import type { HttpError } from "./access.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

type CsrfRequest = {
  method: string;
  headers: {
    "x-csrf-token"?: string;
  };
  body?: unknown;
};

export function isSafeMethod(method: string): boolean {
  return SAFE_METHODS.has(method.toUpperCase());
}

export function csrfTokenForSession(sessionToken: string, secret: string): string {
  return createHmac("sha256", secret).update(`csrf.${sessionToken}`).digest("base64url");
}

function tokensMatch(actual: string, expected: string): boolean {
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);
  return (
    actualBuffer.length === expectedBuffer.length &&
    timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

function presentedCsrfToken(request: CsrfRequest): string | undefined {
  const header = request.headers["x-csrf-token"];
  if (typeof header === "string" && header.length > 0) {
    return header;
  }

  const body = request.body;
  if (!body || typeof body !== "object" || !("_csrf" in body)) {
    return undefined;
  }
  const field = (body as { _csrf?: unknown })._csrf;
  return typeof field === "string" && field.length > 0 ? field : undefined;
}

export function rejectCookieMutation(
  request: CsrfRequest,
  sessionToken: string,
  secret: string,
): HttpError | null {
  if (isSafeMethod(request.method)) {
    return null;
  }

  const presented = presentedCsrfToken(request);
  const expected = csrfTokenForSession(sessionToken, secret);
  if (!presented || !tokensMatch(presented, expected)) {
    return { status: 400, error: "Invalid CSRF token" };
  }
  return null;
}

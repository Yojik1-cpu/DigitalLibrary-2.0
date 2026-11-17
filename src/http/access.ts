import type { FastifyReply } from "fastify";
import {
  findUserById,
  type Queryable,
  type Role,
  type User,
  verifySessionToken,
} from "../auth.js";
import { SESSION_COOKIE } from "../routes/auth.js";

export type HttpError = {
  status: 400 | 401 | 403 | 404;
  error: string;
};

export type AccessContext = {
  user: User;
  sessionToken: string;
};

type CookieRequest = {
  headers: {
    cookie?: string;
  };
};

export function isHttpError(
  value: AccessContext | User | HttpError,
): value is HttpError {
  return "status" in value;
}

export function deny(reply: FastifyReply, error: HttpError) {
  return reply.code(error.status).send({ error: error.error });
}

function sessionTokenFrom(cookieHeaderValue: string | undefined): string | null {
  if (!cookieHeaderValue) {
    return null;
  }

  for (const item of cookieHeaderValue.split(";")) {
    const separator = item.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const name = item.slice(0, separator).trim();
    if (name === SESSION_COOKIE) {
      const token = item.slice(separator + 1).trim();
      return token.length > 0 ? token : null;
    }
  }
  return null;
}

export async function requireUser(
  request: CookieRequest,
  options: { database: Queryable; sessionSecret: string },
): Promise<AccessContext | HttpError> {
  const sessionToken = sessionTokenFrom(request.headers.cookie);
  if (!sessionToken) {
    return { status: 401, error: "Authentication required" };
  }

  const session = verifySessionToken(sessionToken, options.sessionSecret);
  if (!session) {
    return { status: 401, error: "Authentication required" };
  }

  const user = await findUserById(options.database, session.userId);
  if (!user) {
    return { status: 401, error: "Authentication required" };
  }

  return { user: { ...user, id: String(user.id) }, sessionToken };
}

export function requireRole(user: User, role: Role): User | HttpError {
  if (user.role !== role) {
    return { status: 403, error: "Forbidden" };
  }
  return user;
}

export function requireOwner(user: User, ownerId: string | null): User | HttpError {
  if (ownerId === null) {
    return { status: 404, error: "Not found" };
  }
  if (String(user.id) !== ownerId) {
    return { status: 403, error: "Forbidden" };
  }
  return user;
}

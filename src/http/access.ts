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

export function validId(id: string): boolean {
  return /^[1-9]\d{0,18}$/.test(id) && (id.length < 19 || id <= "9223372036854775807");
}

export async function readerAccess(
  request: CookieRequest & { params: { bookId: string }; query: { groupId?: string } },
  options: { database: Queryable; sessionSecret: string },
) {
  const notFound = { status: 404, error: "Book content not found" } as const;
  const access = await requireUser(request, options);
  if (isHttpError(access)) return access;
  const { bookId } = request.params;
  if (!validId(bookId)) return notFound;
  const { groupId } = request.query;
  if (groupId !== undefined) {
    if (typeof groupId !== "string" || !validId(groupId)) return notFound;
    const membership = await options.database.query(
      `SELECT 1 FROM group_books AS membership
       JOIN groups AS g ON g.id = membership.group_id
       WHERE membership.book_id = $1 AND g.id = $2 AND g.owner_id = $3`,
      [bookId, groupId, access.user.id],
    );
    if (!membership.rowCount) return notFound;
  }
  return access;
}

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { renderTemplate } from "../views.js";
import {
  createSessionToken,
  findUserById,
  findUserByLogin,
  hashPassword,
  type Queryable,
  type User,
  SESSION_MAX_AGE_SECONDS,
  verifyPassword,
  verifySessionToken,
} from "../auth.js";

export const SESSION_COOKIE = "dl_session";

type LoginBody = {
  login?: unknown;
  password?: unknown;
};

export type AuthRouteOptions = {
  database: Queryable;
  sessionSecret: string;
};

function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const item of header?.split(";") ?? []) {
    const separator = item.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    cookies.set(item.slice(0, separator).trim(), item.slice(separator + 1).trim());
  }
  return cookies;
}

function secureCookie(request: FastifyRequest): boolean {
  return (
    request.headers["x-forwarded-proto"] === "https" ||
    process.env.NODE_ENV === "production"
  );
}

function setSessionCookie(
  request: FastifyRequest,
  reply: FastifyReply,
  token: string,
): void {
  const secure = secureCookie(request) ? "; Secure" : "";
  reply.header(
    "set-cookie",
    `${SESSION_COOKIE}=${token}; Max-Age=${SESSION_MAX_AGE_SECONDS}; Path=/; HttpOnly; SameSite=Lax${secure}`,
  );
}

function clearSessionCookie(request: FastifyRequest, reply: FastifyReply): void {
  const secure = secureCookie(request) ? "; Secure" : "";
  reply.header(
    "set-cookie",
    `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure}`,
  );
}

async function currentUser(
  request: FastifyRequest,
  options: AuthRouteOptions,
) {
  const token = parseCookies(request.headers.cookie).get(SESSION_COOKIE);
  if (!token) {
    return null;
  }
  const session = verifySessionToken(token, options.sessionSecret);
  return session
    ? findUserById(options.database, session.userId)
    : null;
}

export function registerAuthRoutes(
  app: FastifyInstance,
  options: AuthRouteOptions,
): void {
  async function authPage(reply: FastifyReply, register: boolean) {
    const filename = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../views/login.html",
    );
    reply.type("text/html; charset=utf-8");
    return renderTemplate(await readFile(filename, "utf8"), {
      title: register ? "Регистрация" : "Вход",
      heading: register ? "Регистрация читателя" : "Вход в библиотеку",
      action: register ? "/register" : "/login",
      autocomplete: register ? "new-password" : "current-password",
      submit: register ? "Зарегистрироваться" : "Войти в библиотеку",
      prompt: register ? "Уже есть аккаунт?" : "Нет аккаунта?",
      link: register ? "/login" : "/register",
      linkText: register ? "Войти" : "Зарегистрироваться",
    });
  }

  app.get("/login", (_request, reply) => authPage(reply, false));
  app.get("/register", (_request, reply) => authPage(reply, true));

  function signIn(request: FastifyRequest, reply: FastifyReply, user: User) {
    const id = String(user.id);
    setSessionCookie(request, reply, createSessionToken(id, options.sessionSecret));
    return reply.send({ user: { id, login: user.login, role: user.role } });
  }

  app.post<{ Body: LoginBody }>("/register", async (request, reply) => {
    const { login, password } = request.body ?? {};
    if (typeof login !== "string" || !login.trim() || login.includes("\0") ||
        typeof password !== "string" || !password.trim()) {
      return reply.code(400).send({ error: "Введите логин и пароль." });
    }
    if (login.length > 64 || password.length > 256) {
      return reply.code(400).send({ error: "Логин — до 64 символов, пароль — до 256." });
    }
    const { rows: [user] } = await options.database.query<User>(
      `INSERT INTO users (login, password_hash, role) VALUES ($1, $2, 'reader')
       ON CONFLICT (login) DO NOTHING RETURNING id, login, role`,
      [login.trim(), await hashPassword(password)],
    );
    if (!user) {
      return reply.code(409).send({ error: "Этот логин уже занят. Выберите другой." });
    }
    return signIn(request, reply.code(201), user);
  });

  app.post<{ Body: LoginBody }>("/login", async (request, reply) => {
    const { login, password } = request.body ?? {};
    if (typeof login !== "string" || typeof password !== "string") {
      return reply.code(400).send({ error: "Login and password are required" });
    }

    const user = await findUserByLogin(options.database, login);
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      return reply.code(401).send({ error: "Invalid credentials" });
    }

    return signIn(request, reply, user);
  });

  app.get("/session", async (request, reply) => {
    const user = await currentUser(request, options);
    if (!user) {
      return reply.code(401).send({ error: "Authentication required" });
    }
    return { user: { ...user, id: String(user.id) } };
  });

  app.post("/logout", async (request, reply) => {
    clearSessionCookie(request, reply);
    return reply.code(204).send();
  });
}

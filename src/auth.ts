import {
  createHmac,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";

function scrypt(
  password: string,
  salt: Buffer,
  keyLength: number,
  options: { N: number; r: number; p: number; maxmem: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keyLength, options, (error, key) => {
      if (error) {
        reject(error);
      } else {
        resolve(key);
      }
    });
  });
}
const HASH_PREFIX = "scrypt";
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
const SCRYPT_OPTIONS = { N: 16_384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 };
export const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

export type Role = "reader" | "librarian";

export type User = {
  id: string;
  login: string;
  role: Role;
};

export type UserRow = User & {
  password_hash: string;
};

export type QueryResult<Row> = {
  rows: Row[];
  rowCount: number | null;
};

export type Queryable = {
  query<Row = unknown>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<Row>>;
};

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const derivedKey = (await scrypt(
    password,
    salt,
    KEY_LENGTH,
    SCRYPT_OPTIONS,
  )) as Buffer;

  return [
    HASH_PREFIX,
    SCRYPT_OPTIONS.N,
    SCRYPT_OPTIONS.r,
    SCRYPT_OPTIONS.p,
    salt.toString("base64url"),
    derivedKey.toString("base64url"),
  ].join("$");
}

export async function verifyPassword(
  password: string,
  encodedHash: string,
): Promise<boolean> {
  const [prefix, n, r, p, encodedSalt, encodedKey] = encodedHash.split("$");
  if (!prefix || !n || !r || !p || !encodedSalt || !encodedKey) {
    return false;
  }

  const salt = Buffer.from(encodedSalt, "base64url");
  const expectedKey = Buffer.from(encodedKey, "base64url");
  if (
    prefix !== HASH_PREFIX ||
    salt.length === 0 ||
    expectedKey.length === 0 ||
    !/^\d+$/.test(n) ||
    !/^\d+$/.test(r) ||
    !/^\d+$/.test(p)
  ) {
    return false;
  }

  const derivedKey = (await scrypt(password, salt, expectedKey.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: 32 * 1024 * 1024,
  })) as Buffer;

  return (
    derivedKey.length === expectedKey.length &&
    timingSafeEqual(derivedKey, expectedKey)
  );
}

type SessionPayload = {
  userId: string;
  expiresAt: number;
};

function encode(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function decode(value: string): string {
  return Buffer.from(value, "base64url").toString("utf8");
}

function sign(value: string, secret: string): string {
  return createHmac("sha256", secret).update(value).digest("base64url");
}

export function createSessionToken(
  userId: string,
  secret: string,
  now = Date.now(),
): string {
  const payload = encode(
    JSON.stringify({
      userId,
      expiresAt: now + SESSION_MAX_AGE_SECONDS * 1000,
    } satisfies SessionPayload),
  );
  return `${payload}.${sign(payload, secret)}`;
}

export function verifySessionToken(
  token: string,
  secret: string,
  now = Date.now(),
): SessionPayload | null {
  const separator = token.indexOf(".");
  if (separator <= 0 || separator === token.length - 1) {
    return null;
  }

  const payload = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  const expectedSignature = sign(payload, secret);
  const actual = Buffer.from(signature);
  const expected = Buffer.from(expectedSignature);
  if (
    actual.length !== expected.length ||
    !timingSafeEqual(actual, expected)
  ) {
    return null;
  }

  try {
    const parsed = JSON.parse(decode(payload)) as Partial<SessionPayload>;
    if (
      typeof parsed.userId !== "string" ||
      parsed.userId.length === 0 ||
      typeof parsed.expiresAt !== "number" ||
      !Number.isSafeInteger(parsed.expiresAt) ||
      parsed.expiresAt <= now
    ) {
      return null;
    }
    return { userId: parsed.userId, expiresAt: parsed.expiresAt };
  } catch {
    return null;
  }
}

export async function findUserByLogin(
  database: Queryable,
  login: string,
): Promise<UserRow | null> {
  const result = await database.query<UserRow>(
    "SELECT id, login, password_hash, role FROM users WHERE login = $1",
    [login],
  );
  return result.rows[0] ?? null;
}

export async function findUserById(
  database: Queryable,
  id: string,
): Promise<User | null> {
  const result = await database.query<User>(
    "SELECT id, login, role FROM users WHERE id = $1",
    [id],
  );
  return result.rows[0] ?? null;
}

export async function createDemoAccounts(
  database: Queryable,
  accounts: ReadonlyArray<{
    login: string;
    password: string;
    role: Role;
  }>,
): Promise<void> {
  for (const account of accounts) {
    await database.query(
      `INSERT INTO users (login, password_hash, role)
       VALUES ($1, $2, $3)
       ON CONFLICT (login) DO NOTHING`,
      [account.login, await hashPassword(account.password), account.role],
    );
  }
}

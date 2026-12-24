import { Router } from "express";
import type { CookieOptions } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { Prisma } from "@prisma/client";
import type { Config } from "../config";
import { prisma } from "../db";
import { logger } from "../logger";
import { AUTH_COOKIE, requireAuth } from "../middleware/auth";

const BCRYPT_COST = 10;
const SESSION_SECONDS = 60 * 60;
const LOGIN_FAILED = "Invalid email or password";

// used when the email is unknown, so a failed login takes the same time either way
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", BCRYPT_COST);

function readEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function isValidPassword(value: unknown): value is string {
  // bcrypt ignores anything after 72 bytes
  return typeof value === "string" && value.length >= 8 && Buffer.byteLength(value, "utf8") <= 72;
}

export function authRouter(config: Config): Router {
  const router = Router();

  const cookieOptions: CookieOptions = {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: "lax",
    path: "/",
  };

  router.post("/signup", async (req, res, next) => {
    try {
      const email = readEmail(req.body?.email);
      const password: unknown = req.body?.password;
      if (!email) {
        res.status(400).json({ error: "Please enter a valid email address" });
        return;
      }
      if (!isValidPassword(password)) {
        res.status(400).json({ error: "Password must be 8 to 72 characters" });
        return;
      }

      const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
      let user;
      try {
        user = await prisma.user.create({ data: { email, passwordHash } });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          res.status(409).json({ error: "An account with this email already exists" });
          return;
        }
        throw err;
      }

      logger.info("signup", { userId: user.id, ip: req.ip, status: 201 });
      res.status(201).json({ id: user.id, email: user.email });
    } catch (err) {
      next(err);
    }
  });

  router.post("/login", async (req, res, next) => {
    try {
      const rawEmail: unknown = req.body?.email;
      const password: unknown = req.body?.password;
      if (typeof rawEmail !== "string" || typeof password !== "string") {
        res.status(400).json({ error: "Email and password are required" });
        return;
      }

      const email = rawEmail.trim().toLowerCase();
      const user = await prisma.user.findUnique({ where: { email } });
      const passwordOk =
        isValidPassword(password) && (await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH));

      if (!user || !passwordOk) {
        logger.warn("login_failed", { ip: req.ip, status: 401 });
        res.status(401).json({ error: LOGIN_FAILED });
        return;
      }

      const token = jwt.sign({}, config.jwtSecret, {
        subject: user.id,
        expiresIn: SESSION_SECONDS,
        algorithm: "HS256",
      });
      res.cookie(AUTH_COOKIE, token, { ...cookieOptions, maxAge: SESSION_SECONDS * 1000 });

      logger.info("login_ok", { userId: user.id, ip: req.ip, status: 200 });
      res.status(200).json({ id: user.id, email: user.email });
    } catch (err) {
      next(err);
    }
  });

  router.post("/logout", requireAuth(config), (req, res) => {
    res.clearCookie(AUTH_COOKIE, cookieOptions);
    logger.info("logout", { userId: req.userId, ip: req.ip, status: 200 });
    res.status(200).json({ ok: true });
  });

  return router;
}

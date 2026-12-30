import { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { getEnv } from "../config/env";
import { logger } from "../utils/logger";

export interface AuthContext {
  userId: string;
  role: "USER" | "OPS_ADMIN";
  isSandbox: boolean;
  sandboxWorkspaceId?: string;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
      idempotencyKey?: string;
    }
  }
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  const bearer = header?.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
  const queryToken = typeof req.query.token === "string" ? req.query.token : undefined;
  const token = bearer || (req.path === "/events" ? queryToken : undefined);

  if (!token) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  try {
    const decoded = jwt.verify(token, getEnv().JWT_ACCESS_SECRET) as {
      sub: string;
      role: "USER" | "OPS_ADMIN";
      isSandbox?: boolean;
      ws?: string;
    };
    req.auth = {
      userId: decoded.sub,
      role: decoded.role,
      isSandbox: Boolean(decoded.isSandbox),
      sandboxWorkspaceId: decoded.ws,
    };
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired session token" });
  }
}

export function requireOpsOrSandboxRead(req: Request, res: Response, next: NextFunction): void {
  if (!req.auth) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  if (req.auth.role === "OPS_ADMIN") {
    next();
    return;
  }
  // Allow sandbox founder demo sessions READ-ONLY access to /ops telemetry (never circuit breaker mutations!)
  if (req.method === "GET" && req.auth.isSandbox) {
    next();
    return;
  }
  res.status(403).json({ error: "OPS_ADMIN privileges required" });
}

export function requireOpsOrSandboxDemo(req: Request, res: Response, next: NextFunction): void {
  if (!req.auth) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  if (req.auth.role === "OPS_ADMIN" || req.auth.isSandbox) {
    next();
    return;
  }
  res.status(403).json({ error: "OPS_ADMIN privileges required" });
}

export function requireIdempotencyKey(req: Request, res: Response, next: NextFunction): void {
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || key.trim().length < 8 || key.trim().length > 128) {
    res.status(400).json({
      error: "Missing or invalid Idempotency-Key header (8–128 chars required for financial mutations)",
    });
    return;
  }
  req.idempotencyKey = key.trim();
  next();
}

export function errorHandler(err: any, req: Request, res: Response, _next: NextFunction): void {
  const status = typeof err?.statusCode === "number" ? err.statusCode : 400;
  logger.warn("HTTP error", {
    method: req.method,
    path: req.path,
    status,
    error: err?.message,
  });
  res.status(status).json({
    error: err?.message || "Unexpected server error",
    code: err?.name || "ERROR",
  });
}

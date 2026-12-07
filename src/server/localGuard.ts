import type { NextFunction, Request, Response } from "express";

/**
 * Binding to 127.0.0.1 does not make this server private. Any page the user has
 * open can reach it: DNS rebinding points attacker.com at 127.0.0.1, the browser
 * (running on the same machine) then fetches it with the attacker's authority, and
 * the response is readable because the browser thinks it is same-origin.
 *
 * The defence is structural, not cryptographic: the app is only ever served on a
 * loopback name, so any request arriving with a non-loopback Host or from a foreign
 * Origin is forged and gets rejected before it touches a route.
 */

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Lowercases and drops the FQDN trailing dot so "LOCALHOST." matches "localhost". */
function normalizeHostname(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return lower.endsWith(".") ? lower.slice(0, -1) : lower;
}

/** Splits "host:port" / "[::1]:port" without letting bare IPv6 colons fool the split. */
function splitHost(raw: string): { hostname: string; port: string } | null {
  const value = raw.trim();
  if (!value) return null;
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end < 0) return null;
    const rest = value.slice(end + 1);
    if (rest && !rest.startsWith(":")) return null;
    return { hostname: value.slice(0, end + 1), port: rest.slice(1) };
  }
  const colon = value.lastIndexOf(":");
  if (colon < 0) return { hostname: value, port: "" };
  // A bare IPv6 literal ("::1") carries no port; a single colon means host:port.
  if (value.indexOf(":") !== colon) return { hostname: value, port: "" };
  return { hostname: value.slice(0, colon), port: value.slice(colon + 1) };
}

/**
 * True only for a loopback Host naming this exact server port.
 * A missing port is accepted because proxies and HTTP/1.0 clients drop it.
 */
export function isLoopbackHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const parts = splitHost(hostHeader);
  if (!parts) return false;
  if (!LOOPBACK_HOSTNAMES.has(normalizeHostname(parts.hostname))) return false;
  if (!parts.port) return true;
  return /^\d+$/.test(parts.port) && Number(parts.port) === port;
}

/**
 * True when the request either has no Origin (same-origin navigation, curl, a
 * <video> tag) or carries this app's own origin. The port is part of the check so
 * that sibling loopback services — "evil.localhost:8080" and the like — are refused.
 */
export function isAppOrigin(origin: string | undefined, port: number): boolean {
  if (!origin) return true;
  // Sandboxed iframes and file:// pages serialise their origin as "null".
  if (origin === "null") return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (!LOOPBACK_HOSTNAMES.has(normalizeHostname(url.hostname))) return false;
  const originPort = url.port || (url.protocol === "https:" ? "443" : "80");
  return originPort === String(port);
}

/**
 * Rejects forged requests before any route runs. Applied to every path, so a
 * rebound page cannot read the shell, the file list, or a single video byte.
 */
export function createLocalOnlyGuard(port: number) {
  return function localOnlyGuard(
    req: Request,
    res: Response,
    next: NextFunction
  ): void {
    if (!isLoopbackHost(req.get("host"), port)) {
      res.status(403).json({ error: "仅允许通过本机地址访问" });
      return;
    }
    if (!isAppOrigin(req.get("origin"), port)) {
      res.status(403).json({ error: "已拒绝跨站请求" });
      return;
    }
    // Browsers label who initiated the request; a page on another site shows up
    // as cross-site even when it somehow managed to send an acceptable Host.
    if (req.get("sec-fetch-site") === "cross-site") {
      res.status(403).json({ error: "已拒绝跨站请求" });
      return;
    }
    next();
  };
}

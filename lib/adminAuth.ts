import jwt from "jsonwebtoken";
import { NextRequest, NextResponse } from "next/server";
import db from "@/lib/db";

/**
 * Guard for admin API routes.
 *
 * The page middleware only protects /admin pages; /api/admin routes are not
 * covered by it, so each new admin API route must check the caller itself.
 * This mirrors middleware.ts: verify the authToken cookie, map the role name to
 * its roles_permissions row, and require the given permission column to be 1.
 *
 * Usage:
 *   const auth = await requireAdminPermission(req, "manage_all_posts");
 *   if ("denied" in auth) return auth.denied;
 *   // auth.user.id ...
 */

export type AdminUser = {
  id: number;
  email: string;
  role: string;
};

// Same role -> roles_permissions.id mapping as middleware.ts.
function roleToPermissionRow(role: string): number {
  if (role === "admin") return 1;
  if (role === "moderator") return 2;
  if (role === "ad team") return 3;
  return 4;
}

export async function requireAdminPermission(
  req: NextRequest,
  permission: string
): Promise<{ user: AdminUser } | { denied: NextResponse }> {
  const token = req.cookies.get("authToken")?.value;
  const secret = process.env.JWT_KEY;
  if (!token || !secret) {
    return {
      denied: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }

  let decoded: any;
  try {
    decoded = jwt.verify(token, secret);
  } catch {
    return {
      denied: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }

  if (!decoded?.id) {
    return {
      denied: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }

  const roleRow = roleToPermissionRow(String(decoded.role ?? ""));
  const [rows]: any = await db.execute(
    `SELECT * FROM roles_permissions WHERE id = ?`,
    [roleRow]
  );
  const permissions = rows?.[0];
  if (!permissions || Number(permissions[permission]) !== 1) {
    return {
      denied: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
    };
  }

  return {
    user: {
      id: Number(decoded.id),
      email: String(decoded.email ?? ""),
      role: String(decoded.role ?? ""),
    },
  };
}

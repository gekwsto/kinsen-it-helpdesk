import NextAuth, { CredentialsSignin } from "next-auth";
import type { Adapter } from "next-auth/adapters";
import Credentials from "next-auth/providers/credentials";
import { PrismaAdapter } from "@auth/prisma-adapter";
import { prisma } from "@/lib/prisma";
import { GlobalRoleSource, Role } from "@prisma/client";
import bcrypt from "bcryptjs";
import { authConfig } from "@/lib/auth.config";
import { adminLoginSchema as credentialsLoginSchema } from "@/lib/validations";
import { handleMicrosoftJwtSignIn, SYNC_ELIGIBLE_USER_SELECT } from "@/lib/services/microsoft-department-sync-service";
import { normalizeEmail } from "@/lib/services/email-identity";
import { isAbsoluteSessionExpired, stampAbsoluteSessionExpiryIfAbsent } from "@/lib/session-expiry";
import { isAllowedOrganizationEmail } from "@/lib/allowed-email-domains";
import { checkSessionRenewalIdentity, clearSessionRenewal } from "@/lib/session-renewal";

/**
 * PrismaAdapter's own createUser/getUserByEmail do an exact-match lookup
 * and insert the email exactly as the OAuth provider returned it — with no
 * normalization. Every OTHER User-creation path in this app (admin user
 * create/edit, inbound email, integration-created requesters) normalizes
 * via lib/services/email-identity.ts's normalizeEmail(); without this
 * wrapper, Microsoft sign-in was the one path that didn't, so
 * "User@Company.com" from Entra and an already-existing
 * "user@company.com" row (e.g. created earlier by an integration) could
 * become two separate identities instead of resolving to the same one.
 * The database-level functional unique index on lower(email) (see the
 * add_user_email_case_insensitive_unique migration) is the actual hard
 * guarantee against a duplicate ever being persisted even if this wrapper
 * is ever bypassed — this wrapper is what makes the *normal* case resolve
 * correctly instead of erroring out against that constraint.
 */
// Exported so a test can exercise the exact wrapper this module wires up
// (see scripts/test-email-canonicalization.ts) rather than re-deriving an
// equivalent implementation to test against.
export function withNormalizedEmail(adapter: Adapter): Adapter {
  return {
    ...adapter,
    createUser: (user) => adapter.createUser!({ ...user, email: normalizeEmail(user.email) }),
    getUserByEmail: (email) => adapter.getUserByEmail!(normalizeEmail(email)),
  };
}

const isDev = process.env.NODE_ENV === "development";

// Typed credential errors — codes flow through to SignInResponse.code on the client
class InactiveUserError extends CredentialsSignin {
  code = "inactive_user";
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  ...authConfig,
  trustHost: true,
  adapter: withNormalizedEmail(PrismaAdapter(prisma)),
  providers: [
    ...authConfig.providers,

    Credentials({
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials) {
        const parsed = credentialsLoginSchema.safeParse(credentials);
        if (!parsed.success) return null;

        const { email, password } = parsed.data;

        const user = await prisma.user.findUnique({
          where: { email },
          select: {
            id: true,
            email: true,
            name: true,
            image: true,
            role: true,
            isActive: true,
            passwordHash: true,
            mustChangePassword: true,
          },
        });

        if (!user || !user.passwordHash) {
          if (isDev) console.log("[authorize] User not found or no password:", email);
          return null;
        }

        if (!user.isActive) {
          if (isDev) console.log("[authorize] Inactive account:", email);
          throw new InactiveUserError();
        }

        const isValid = await bcrypt.compare(password, user.passwordHash);
        if (!isValid) {
          if (isDev) console.log("[authorize] Wrong password for:", email);
          return null;
        }

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          image: user.image,
          role: user.role,
          mustChangePassword: user.mustChangePassword,
        };
      },
    }),
  ],

  events: {
    // A pending session-renewal marker never outlives the session it was
    // started from (lib/session-renewal.ts).
    async signOut() {
      await clearSessionRenewal();
    },
  },

  callbacks: {
    async signIn({ user, account }) {
      // Session renewal (lib/session-renewal.ts): during a renewal only the
      // SAME user may sign in — rejected before Auth.js links accounts or
      // issues a cookie, so the current session stays intact.
      const renewal = await checkSessionRenewalIdentity(user);
      if (renewal.renewing && !renewal.sameUser) {
        return `/auth/session-renewed?error=${renewal.expired ? "renewal_expired" : "different_account"}`;
      }

      if (account?.provider === "credentials") return true;

      // Microsoft SSO: domain check
      const email = user.email ?? "";
      if (!isAllowedOrganizationEmail(email)) {
        return `/unauthorized?reason=domain`;
      }

      return true;
    },

    async jwt({ token, user, account, profile }) {
      // Absolute (non-sliding) 8h application-session enforcement — checked
      // FIRST, on every single invocation of this callback (not just first
      // sign-in), using whatever `token.absoluteSessionExpiresAt` was
      // stamped at the ORIGINAL sign-in (set once, below, and never
      // recomputed after that). Returning `null` here is what actually
      // terminates the session: Auth.js's own session action
      // (@auth/core's lib/actions/session.ts) treats a `null` jwt()
      // result as "no valid session" and clears the session cookie —
      // this runs identically whether triggered by a page navigation, an
      // API request, a middleware pass, or a SessionProvider focus-refetch,
      // so there is no path that can read a live session past the 8h mark.
      // Never recompute/extend `absoluteSessionExpiresAt` here — only ever
      // read it.
      if (isAbsoluteSessionExpired(token.absoluteSessionExpiresAt)) {
        return null;
      }

      // Runs only on first sign-in; subsequent requests reuse the existing token
      if (user?.email) {
        // Look up by `user.id`, not a fresh findUnique-by-email: on this
        // exact call, `user` IS the row Auth.js's PrismaAdapter just
        // created or resolved (confirmed by reading
        // @auth/core/lib/actions/callback/handle-login.js — `createUser`/
        // `getUserByAccount`/`getUserByEmail` all run and their result is
        // what's passed in here as `user`, before jwt() is ever invoked).
        // Re-deriving the row via a second, independent email lookup was
        // the cause of a real bug: on a brand-new user's first Microsoft
        // sign-in, that redundant lookup could miss, silently skipping
        // Microsoft department/role sync until the user logged in again.
        // Trusting `user.id` directly removes that indirection entirely.
        let dbUser = user.id
          ? await prisma.user.findUnique({ where: { id: user.id }, select: SYNC_ELIGIBLE_USER_SELECT })
          : null;

        if (!dbUser) {
          // Defensive fallback only — `user.id` should always be present
          // per the Auth.js flow described above. If it's ever missing,
          // fall back to the old email lookup rather than silently
          // skipping sync, and log it so a real occurrence is visible.
          if (!user.id) console.warn("[auth] jwt callback: user.id missing on sign-in, falling back to email lookup", { email: user.email });
          dbUser = user.email
            ? await prisma.user.findUnique({ where: { email: normalizeEmail(user.email) }, select: SYNC_ELIGIBLE_USER_SELECT })
            : null;
        }

        if (dbUser) {
          // Microsoft login sync. The `department` signal is fetched live
          // from Microsoft Graph (GET /me) using this sign-in's delegated
          // access token — not from an ID-token claim, since the provider
          // (lib/auth.config.ts) only requests "openid profile email
          // User.Read" and department is never emitted as a claim under
          // that scope. User.Read is exactly what authorizes the Graph
          // GET /me call, so no extra Azure permission is needed.
          //
          // handleMicrosoftJwtSignIn awaits profile backfill + the sync +
          // a refetch, and returns the POST-sync row. Token fields below
          // are assigned from whatever this variable holds at that point —
          // for Microsoft sign-ins that's the fresh refetched row, not the
          // pre-sync snapshot fetched above (this is the fix for a real bug:
          // assigning token fields before the sync ran meant a brand-new
          // user's first-login token/session kept the stale default role
          // until a second login re-read the by-then-updated row).
          //
          // If the Graph call fails for any reason (missing/expired token,
          // 401/403/429, 5xx, network/timeout, malformed response), the
          // underlying sync logs a safe warning and skips itself for this
          // login — existing memberships (MANUAL or Microsoft-derived) are
          // left untouched and dbUser/token simply keep the pre-sync values.
          // Sign-in itself is never blocked by a Graph failure.
          //
          // groups/roles still come from the ID token (see msProfile below)
          // and remain empty until Azure AD is configured with a "groups"
          // claim and/or App Roles + a "roles" claim on the app
          // registration — Graph is deliberately not queried for those here.
          if (account?.provider === "microsoft-entra-id") {
            const msProfile = profile as
              | { oid?: string; department?: string; groups?: string[]; roles?: string[] }
              | undefined;

            dbUser = await handleMicrosoftJwtSignIn({
              dbUser,
              accessToken: account.access_token,
              oid: msProfile?.oid,
              providerAccountId: account.providerAccountId,
              userEmail: user.email,
              userName: user.name,
              fallbackGroups: msProfile?.groups,
              fallbackRoles: msProfile?.roles,
            });
          }

          // Single assignment point — always from whatever `dbUser` holds
          // right now (post-sync for Microsoft sign-ins, unchanged for
          // credentials sign-ins).
          token.id = dbUser.id;
          token.role = dbUser.role;
          token.isActive = dbUser.isActive;
          token.mustChangePassword = dbUser.mustChangePassword;
          token.departmentId = dbUser.departmentId;
          token.businessUnitId = dbUser.businessUnitId;
          token.customRoleId = dbUser.customRoleId;
          token.microsoftUserId = dbUser.microsoftUserId;
          token.globalRoleSource = dbUser.globalRoleSource;
        }

        // `image` is stored as a base64 data URI (a few KB for a typical
        // Microsoft photo — see lib/services/microsoft-profile-photo-service.ts)
        // and MUST NEVER end up in the JWT: measured with Auth.js's own
        // encode(), a single typical ~2KB photo already pushes the encrypted
        // token past the 4096-byte single-cookie limit, forcing Auth.js's
        // auto-chunking into 2-4 separate Set-Cookie headers that are then
        // resent on every single subsequent request for that session,
        // indefinitely — real, measured risk of hitting proxy/header-size
        // limits, not hypothetical. Auth.js's own core sets
        // `token.picture = user.image` by default on EVERY sign-in path
        // (confirmed in @auth/core/lib/actions/callback/index.js) before
        // this callback even runs — including credentials sign-in for a
        // hybrid user who also has a Microsoft-synced photo — so it must be
        // stripped unconditionally here, not just for Microsoft sign-ins.
        // The photo itself still lives in the database exactly as before;
        // Topbar/header rendering now reads it via a fresh, cheap,
        // indexed-by-id query in app/(main)/layout.tsx instead of the
        // session — the same pattern Settings/Users-admin/assigned-avatar
        // rendering already used even before this change.
        delete token.picture;

        // Absolute session boundary — stamped exactly once, right here, at
        // the real moment of sign-in (this whole branch runs only when
        // `user?.email` is truthy, which Auth.js guarantees only on an
        // actual sign-in, never on a token-refresh/session-read request —
        // see the comment at the top of this callback). See
        // stampAbsoluteSessionExpiryIfAbsent's own doc comment for the full
        // "never re-stamped" guarantee this relies on. `Date.now()` is
        // inherently UTC (epoch milliseconds) — no timezone is involved or
        // needed anywhere in this calculation.
        stampAbsoluteSessionExpiryIfAbsent(token);
      }

      // Every later request: re-read the GLOBAL ROLE (role + customRoleId)
      // from the database. Permission checks across the app take
      // session.user.role / session.user.customRoleId as the user's global
      // role; stamping them only at sign-in left a role assigned, changed or
      // revoked by an administrator stale for the rest of the (up to 8h)
      // session — e.g. a newly assigned Global Project Management role was
      // ignored by page gates until the user signed in again, and a revoked
      // one kept working. One primary-key lookup; nothing else in the token
      // changes here.
      // The same lookup refreshes isActive: a user deactivated mid-session
      // (or deleted) loses the session on the next request via the isActive
      // check right below, instead of keeping access until the 8h expiry.
      if (!user?.email && typeof token.id === "string") {
        const current = await prisma.user.findUnique({ where: { id: token.id }, select: { role: true, customRoleId: true, isActive: true } });
        if (!current) return null;
        token.role = current.role;
        token.customRoleId = current.customRoleId;
        // Can only ever DEACTIVATE: a session already marked inactive is never
        // revived by a refresh (re-activation takes a new sign-in).
        token.isActive = token.isActive === false ? false : current.isActive;
      }

      // Inactive users must never receive a valid session — checked here
      // (not only in the session callback below) because of a real gap:
      // next-auth's own zero-argument `auth()` helper (used by every Server
      // Component/Route Handler `await auth()` call in this app, including
      // app/auth/sso-entry/route.ts) wraps the session callback as
      // `(await callbacks.session(...)) ?? <fallback built from the raw
      // token>` (next-auth/lib/index.js's `getSession()`) — the `??`
      // treats an intentional `null` return from OUR session callback as
      // "no override" and silently falls back to a session built straight
      // from the token instead, completely bypassing the rejection. This
      // was confirmed directly: a crafted `isActive: false` token still
      // produced a fully-populated session through that path. `jwt()`'s own
      // `null` return has no such gap — Auth.js's session action never
      // invokes `callbacks.session` at all once `callbacks.jwt` returns
      // null (the exact mechanism the absolute-expiry check above already
      // relies on) — so this is the one place this check is reliably
      // enforced for every caller, including `/api/auth/session` itself
      // (its own action code also calls `callbacks.jwt` first and only
      // proceeds to `callbacks.session` `if (token !== null)` — see
      // @auth/core's lib/actions/session.js). The session callback below
      // keeps its own copy of this check purely as defense-in-depth, same
      // as its existing isAbsoluteSessionExpired mirror.
      if (token.isActive === false) {
        return null;
      }

      return token;
    },

    async session({ session, token }) {
      if (session.user) {
        // Defense-in-depth mirror of the jwt callback's own check — in the
        // normal path jwt() already returned null before this callback
        // would even run for an inactive user's token (see the jwt
        // callback's own comment for why this check was MOVED there: a
        // next-auth library quirk in the zero-argument auth() helper's
        // getSession() wrapper silently discarded a null returned from
        // ONLY this callback, for that one call path). Kept here anyway,
        // exactly like the isAbsoluteSessionExpired mirror right below it,
        // as a second, independent layer that costs nothing.
        if (token.isActive === false) return null as any;
        // Defense-in-depth mirror of the jwt callback's own check — in the
        // normal path jwt() already returned `null` before this callback
        // would even run for an expired token (see @auth/core's session
        // action: `callbacks.session` is only invoked when `callbacks.jwt`
        // did NOT return null), so this should be unreachable in practice.
        // Kept anyway, exactly like the `isActive === false` check above it,
        // as a second, independent layer that costs nothing.
        if (isAbsoluteSessionExpired(token.absoluteSessionExpiresAt)) return null as any;

        session.user.id = token.id as string;
        session.user.role = token.role as Role;
        // Deliberately NEVER sourced from the token — see the jwt callback's
        // `delete token.picture` comment above. Topbar reads the real photo
        // via a fresh DB query instead.
        session.user.image = null;
        session.user.mustChangePassword = (token.mustChangePassword as boolean) ?? false;
        session.user.departmentId = (token.departmentId as string | null) ?? undefined;
        session.user.businessUnitId = (token.businessUnitId as string | null) ?? undefined;
        session.user.customRoleId = (token.customRoleId as string | null) ?? undefined;
        session.user.microsoftUserId = (token.microsoftUserId as string | null) ?? undefined;
        session.user.globalRoleSource = (token.globalRoleSource as GlobalRoleSource) ?? undefined;
        // The authoritative absolute-expiry boundary, exposed to the client
        // exactly as computed at sign-in — components/auth/session-expiry-controller.tsx
        // reads this instead of ever hardcoding the 8h duration itself.
        session.user.loginAt = token.loginAt;
        session.user.absoluteSessionExpiresAt = token.absoluteSessionExpiresAt;
      }
      return session;
    },
  },

  secret: process.env.AUTH_SECRET,
});

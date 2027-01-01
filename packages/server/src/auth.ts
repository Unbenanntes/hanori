import type { Database } from "@cos-tool-bot/database";
import {
  authAccounts,
  authInvitations,
  authMembers,
  authOrganizations,
  authSessions,
  authTwoFactors,
  authUsers,
  authVerifications,
} from "@cos-tool-bot/database";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { betterAuth } from "better-auth/minimal";
import { createAccessControl, getOrgAdapter, organization, twoFactor } from "better-auth/plugins";
import type { Auth } from "better-auth";
import { and, eq, gt } from "drizzle-orm";
import { PRODUCT_NAME } from "@cos-tool-bot/shared";
import { isGoogleSignInEnabled } from "./services/google-sign-in.js";

export const AUTH_ORGANIZATION_SLUG = "cos-tool-bot";

/** Origins allowed for CORS and Better Auth trusted origins; dev also permits the Vite server. */
export function resolveAllowedOrigins(baseURL: string): string[] {
  return baseURL.startsWith("https://")
    ? [baseURL]
    : [baseURL, `http://localhost:${process.env.COS_TOOL_BOT_DEV_PANEL_PORT ?? 43101}`];
}

const ac = createAccessControl({
  organization: ["update", "delete"],
  member: ["create", "update", "delete"],
  invitation: ["create", "cancel"],
  team: ["create", "update", "delete"],
  ac: ["create", "read", "update", "delete"],
} as const);

const owner = ac.newRole({
  organization: ["update", "delete"],
  member: ["create", "update", "delete"],
  invitation: ["create", "cancel"],
  team: ["create", "update", "delete"],
  ac: ["create", "read", "update", "delete"],
});

const admin = ac.newRole({
  organization: ["update"],
  member: ["create", "update", "delete"],
  invitation: ["create", "cancel"],
  team: ["create", "update", "delete"],
  ac: ["read"],
});

const editor = ac.newRole({});
const viewer = ac.newRole({});

export const organizationOptions = {
  allowUserToCreateOrganization: false,
  creatorRole: "owner",
  invitationExpiresIn: 60 * 60 * 48,
  cancelPendingInvitationsOnReInvite: true,
  ac,
  roles: { owner, admin, editor, viewer },
} as const;

export interface AuthConfig {
  baseURL: string;
  secret: string;
  ownerEmail: string;
  googleClientId?: string;
  googleClientSecret?: string;
}

export type AppAuth = Auth;

export function createAuth(db: Database, config: AuthConfig): AppAuth {
  const socialProviders =
    config.googleClientId && config.googleClientSecret
      ? {
          google: {
            clientId: config.googleClientId,
            clientSecret: config.googleClientSecret,
          },
        }
      : undefined;

  return betterAuth({
    appName: PRODUCT_NAME,
    baseURL: config.baseURL,
    basePath: "/api/auth",
    secret: config.secret,
    trustedOrigins: resolveAllowedOrigins(config.baseURL),
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: {
        user: authUsers,
        session: authSessions,
        account: authAccounts,
        verification: authVerifications,
        organization: authOrganizations,
        member: authMembers,
        invitation: authInvitations,
        twoFactor: authTwoFactors,
      },
    }),
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            const email = user.email.toLowerCase();
            if (email === config.ownerEmail.trim().toLowerCase()) return;
            const [invitation] = await db
              .select({ id: authInvitations.id })
              .from(authInvitations)
              .where(
                and(
                  eq(authInvitations.email, email),
                  eq(authInvitations.status, "pending"),
                  gt(authInvitations.expiresAt, new Date()),
                ),
              )
              .limit(1);
            return Boolean(invitation);
          },
        },
      },
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      autoSignIn: true,
    },
    socialProviders,
    account: {
      accountLinking: {
        enabled: true,
        trustedProviders: ["google"],
      },
    },
    plugins: [organization(organizationOptions), twoFactor()],
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        // Google is the only social provider, so these paths have no other use.
        if (
          ctx.path === "/sign-in/social" ||
          ctx.path === "/link-social" ||
          ctx.path.startsWith("/callback/")
        ) {
          if (await isGoogleSignInEnabled(db)) return;
          throw new APIError("FORBIDDEN", {
            code: "GOOGLE_SIGN_IN_DISABLED",
            message: "Google sign-in is turned off",
          });
        }
        // The plugin would replace the secret of an enrolled account without asking for a code,
        // so a stale settings tab could lock the user out.
        if (ctx.path !== "/two-factor/enable") return;
        const session = await getSessionFromCtx(ctx);
        if (session?.user.twoFactorEnabled) {
          throw new APIError("BAD_REQUEST", {
            code: "TWO_FACTOR_ALREADY_ENABLED",
            message: "Two-factor authentication is already enabled",
          });
        }
      }),
    },
    advanced: {
      useSecureCookies: config.baseURL.startsWith("https://"),
    },
    // better-auth/minimal's inferred return type does not structurally match the full `Auth` type.
  }) as unknown as AppAuth;
}

export async function ensureAuthBootstrap(
  auth: AppAuth,
  ownerEmail: string,
  initialPassword: string,
) {
  const context = await auth.$context;
  const email = ownerEmail.trim().toLowerCase();
  const now = new Date();
  let userRecord = await context.internalAdapter.findUserByEmail(email, {
    includeAccounts: true,
  });

  let user = userRecord?.user;
  if (!user) {
    if (!initialPassword) {
      throw new Error(
        "AUTH_OWNER_EMAIL is configured but PANEL_PASSWORD is missing for initial auth bootstrap",
      );
    }
    user = await context.internalAdapter.createUser(
      {
        id: context.generateId({ model: "user" }) || crypto.randomUUID(),
        name: email.split("@")[0] || "Owner",
        email,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
      { method: "email-password" },
    );
    const password = await context.password.hash(initialPassword);
    await context.internalAdapter.createAccount({
      id: context.generateId({ model: "account" }) || crypto.randomUUID(),
      accountId: user.id,
      providerId: "credential",
      userId: user.id,
      password,
      createdAt: now,
      updatedAt: now,
    });
  } else if (!(userRecord?.accounts ?? []).some((account) => account.providerId === "credential")) {
    if (!initialPassword) {
      throw new Error(
        "Existing owner has no password account; set PANEL_PASSWORD once to complete auth bootstrap",
      );
    }
    const password = await context.password.hash(initialPassword);
    await context.internalAdapter.createAccount({
      id: context.generateId({ model: "account" }) || crypto.randomUUID(),
      accountId: user.id,
      providerId: "credential",
      userId: user.id,
      password,
      createdAt: now,
      updatedAt: now,
    });
  }

  const orgAdapter = getOrgAdapter(
    context as unknown as Parameters<typeof getOrgAdapter>[0],
    organizationOptions,
  );
  let organizationRecord = await orgAdapter.findOrganizationBySlug(AUTH_ORGANIZATION_SLUG);
  if (!organizationRecord) {
    organizationRecord = await orgAdapter.createOrganization({
      organization: {
        id: context.generateId({ model: "organization" }) || crypto.randomUUID(),
        name: PRODUCT_NAME,
        slug: AUTH_ORGANIZATION_SLUG,
        createdAt: now,
      },
    });
  }

  const member = await orgAdapter.findMemberByOrgId({
    userId: user.id,
    organizationId: organizationRecord.id,
  });
  if (!member) {
    await orgAdapter.createMember({
      id: context.generateId({ model: "member" }) || crypto.randomUUID(),
      organizationId: organizationRecord.id,
      userId: user.id,
      role: "owner",
      createdAt: now,
    });
  } else if (member.role !== "owner") {
    await orgAdapter.updateMember(member.id, "owner");
  }
}

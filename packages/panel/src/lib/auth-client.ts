import { createAuthClient } from "better-auth/react";
import type { BetterAuthClientOptions } from "better-auth/client";
import { twoFactorClient } from "better-auth/client/plugins";

interface ClientOptions extends BetterAuthClientOptions {
  plugins: [ReturnType<typeof twoFactorClient>];
}

export const authClient: ReturnType<typeof createAuthClient<ClientOptions>> =
  createAuthClient<ClientOptions>({
    baseURL: window.location.origin,
    basePath: "/api/auth",
    fetchOptions: { credentials: "include" },
    plugins: [twoFactorClient()],
  });

import { settings, type Database } from "@cos-tool-bot/database";
import { eq } from "drizzle-orm";

const KEY = "google_sign_in_enabled";

/** Off until the owner turns it on, even when the Google credentials are configured. */
export async function isGoogleSignInEnabled(db: Database): Promise<boolean> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, KEY))
    .limit(1);
  return row?.value === "true";
}

export async function setGoogleSignInEnabled(db: Database, enabled: boolean): Promise<void> {
  const value = String(enabled);
  await db
    .insert(settings)
    .values({ key: KEY, value })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } });
}

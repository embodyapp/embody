import {
  ForbiddenError,
  NotFoundError,
  UnauthenticatedError,
  type KernelContext,
} from "@embody/core";
import type { Permission } from "@embody/cloud-contracts";
import type { CatalogApp, GatewayStore, WorkspaceCredential } from "./store.js";
import type { ContentStore } from "./content-store.js";
import type { ReleaseStore } from "./release-log.js";
import { credentialCan, isRegistered, type RegisteredCatalogApp } from "./catalog-view.js";

/**
 * The gateway's own data (app catalog, credentials, release log, content), handed to a
 * control-plane app (for example an admin console) by whoever runs it next to the gateway. Never
 * reachable from other apps. The helpers below authorize a control-plane action from the
 * credential the gateway forwarded.
 */
export interface ControlPlane {
  readonly store: GatewayStore;
  /** The gateway's release log (every app's versions, whatever deployed it). */
  readonly releases?: ReleaseStore;
  /** Content-addressed artifacts (published specs), kept by digest. */
  readonly artifacts?: ContentStore;
  readonly now?: () => Date;
}
export const controlPlaneNow = (plane: ControlPlane): Date => plane.now?.() ?? new Date();

/** The credential making this call, re-read from the store; the gateway forwards only its id. */
export async function callerCredential(
  plane: ControlPlane,
  ctx: KernelContext,
): Promise<WorkspaceCredential> {
  const id = ctx.principal.metadata?.["credentialId"];
  if (typeof id !== "string")
    throw new UnauthenticatedError("Call this through the workspace gateway");
  const credential = (await plane.store.listCredentials(ctx.orgId)).find((c) => c.id === id);
  if (
    !credential ||
    credential.revoked ||
    Date.parse(credential.expiresAt) <= controlPlaneNow(plane).getTime() ||
    credential.workspaceId !== ctx.orgId
  )
    throw new UnauthenticatedError();
  return credential;
}

/** A catalog app that has a registration; an app reserved before its first release has none. */
export function requireRegistered(app: CatalogApp): RegisteredCatalogApp {
  if (!isRegistered(app)) throw new NotFoundError("App not found");
  return app;
}

/** Apps the caller may see (registered, not deleted, `app:read`). */
export async function visibleCatalogApps(
  plane: ControlPlane,
  ctx: KernelContext,
): Promise<{ credential: WorkspaceCredential; apps: RegisteredCatalogApp[] }> {
  const credential = await callerCredential(plane, ctx);
  const snapshot = await plane.store.snapshot(credential.workspaceId);
  if (!snapshot) throw new NotFoundError("Workspace not found");
  return {
    credential,
    apps: snapshot.apps
      .filter(isRegistered)
      .filter((app) => app.state !== "deleted" && credentialCan(credential, app, "app:read")),
  };
}

/** One app the caller may see, refused unless its grants allow `permission`. */
export async function findCatalogApp(
  plane: ControlPlane,
  ctx: KernelContext,
  appId: string,
  permission: Permission,
): Promise<{ credential: WorkspaceCredential; app: RegisteredCatalogApp }> {
  const { credential, apps } = await visibleCatalogApps(plane, ctx);
  const app = apps.find((a) => a.appId === appId);
  if (!app) throw new NotFoundError("App not found");
  if (!credentialCan(credential, app, permission))
    throw new ForbiddenError("You do not manage this app");
  return { credential, app };
}

/** Handing out tokens is for people at a screen, never for agents acting in a chat. */
export function requireHuman(ctx: KernelContext): void {
  if (ctx.principal.actorType !== "human" || ctx.principal.delegation)
    throw new ForbiddenError("Only a person can do this, not an agent");
}

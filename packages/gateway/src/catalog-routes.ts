import { BadRequestError, NotFoundError, UnauthenticatedError } from "@embody/core";
import type { FastifyInstance } from "fastify";
import { credentialHash, type GatewayStore } from "./store.js";
import { catalogPage, credentialCan, releasePage } from "./catalog-view.js";
import type { ReleaseLogReader } from "./release-log.js";

/**
 * Read-only control-plane routes for CLIs and dashboards, paginated so they stay small with
 * thousands of apps: `GET /w/<ws>/api/apps?q=&cursor=&limit=` and
 * `GET /w/<ws>/api/apps/<app>/releases?cursor=&limit=` (`<app>` is the catalog id or name).
 * The credential is read here for its grants (revoked or expired credentials are refused).
 * Changes (deploy, rollback) are control-plane actions, which check who may make them.
 */
export function registerCatalogRoutes(
  gateway: FastifyInstance,
  options: { store: GatewayStore; releases: ReleaseLogReader },
): void {
  const authorize = async (workspace: string, header: string | undefined) => {
    const token = /^Bearer\s+(.+)$/i.exec(header ?? "")?.[1];
    const credential = token
      ? await options.store.credential(workspace, credentialHash(token))
      : null;
    if (
      !credential ||
      credential.revoked ||
      Date.parse(credential.expiresAt) <= Date.now() ||
      credential.workspaceId !== workspace
    )
      throw new UnauthenticatedError();
    const snapshot = await options.store.snapshot(workspace);
    if (!snapshot) throw new UnauthenticatedError();
    return { credential, snapshot };
  };
  const text = (value: unknown, max: number) => {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.length > max) throw new BadRequestError("Invalid query");
    return value;
  };
  const limit = (value: unknown) => (value === undefined ? undefined : Number(text(value, 3)));
  gateway.get("/w/:workspace/api/apps", async (request) => {
    const { workspace } = request.params as { workspace: string };
    const query = request.query as Record<string, unknown>;
    const { credential, snapshot } = await authorize(workspace, request.headers.authorization);
    return catalogPage(snapshot, credential, options.releases, {
      q: text(query["q"], 100),
      cursor: text(query["cursor"], 400),
      limit: limit(query["limit"]),
    });
  });
  gateway.get("/w/:workspace/api/apps/:app/releases", async (request) => {
    const { workspace, app: key } = request.params as { workspace: string; app: string };
    const query = request.query as Record<string, unknown>;
    const { credential, snapshot } = await authorize(workspace, request.headers.authorization);
    const app = snapshot.apps.find(
      (a) => a.state !== "deleted" && (a.appId === key || a.registration?.appId === key),
    );
    if (!app || !credentialCan(credential, app, "app:read"))
      throw new NotFoundError("App not found");
    return releasePage(options.releases, workspace, app, {
      cursor: text(query["cursor"], 400),
      limit: limit(query["limit"]),
    });
  });
}

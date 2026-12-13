import { spawn } from "node:child_process";

/**
 * Google ID tokens for calling Cloud Run apps whose only invoker is the gateway's identity
 * (no `allUsers`). On Cloud Run the metadata server signs them; locally `gcloud` does, as the
 * signed-in account or by impersonating `serviceAccount`. Tokens are cached per audience for 45
 * minutes (they last an hour). Only Cloud Run service URLs get one, never other hosts.
 */
export function googleIdentityTokens(
  options: { serviceAccount?: string; metadata?: boolean } = {},
) {
  const cache = new Map<string, { value: string; expires: number }>();
  const viaGcloud = (audience: string) =>
    new Promise<string>((resolve, reject) => {
      const args = [
        "auth",
        "print-identity-token",
        ...(options.serviceAccount
          ? [
              `--impersonate-service-account=${options.serviceAccount}`,
              `--audiences=${audience}`,
              "--include-email",
            ]
          : []),
      ];
      const child = spawn("gcloud", args, { stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      child.stdout.on("data", (chunk) => {
        out += String(chunk);
      });
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0 && out.trim()
          ? resolve(out.trim())
          : reject(new Error("gcloud could not print an identity token")),
      );
    });
  const viaMetadata = async (audience: string) => {
    const response = await fetch(
      `http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=${encodeURIComponent(audience)}&format=full`,
      { headers: { "metadata-flavor": "Google" } },
    );
    if (!response.ok) throw new Error("The metadata server gave no identity token");
    return response.text();
  };
  return async (audience: string): Promise<string | null> => {
    if (!/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.run\.app$/.test(audience)) return null;
    const hit = cache.get(audience);
    if (hit && hit.expires > Date.now()) return hit.value;
    const value = await (options.metadata ? viaMetadata(audience) : viaGcloud(audience));
    cache.set(audience, { value, expires: Date.now() + 45 * 60_000 });
    return value;
  };
}

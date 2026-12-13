import { createHash } from "node:crypto";
import { MANAGEMENT_LIMITS, type LogEntry } from "@embody/cloud-contracts";
import { LOG_LABELS, redactLogText } from "@embody/host";
import { olderThan, newestFirst, type AppService, type LogCursor } from "./management.js";
import { metadataAccessToken } from "./source-storage.js";

/**
 * Runtime logs (the logs card): the gateway's and the app's structured lines in the cloud
 * provider, behind one port so other providers can plug in.
 *
 * Isolation: a query names one workspace and one app and the adapter builds the provider filter
 * itself from validated IDs; callers never pass filter text. App lines are trusted only from the
 * app's own candidate services (customer code can print any label, so labels alone prove
 * nothing); gateway lines only from the gateway's own services, with the workspace and app
 * labels the gateway wrote. Every entry is shape-checked, its text redacted and clipped.
 */
export interface RuntimeLogQuery {
  readonly workspaceId: string;
  readonly appId: string;
  /** Other names the gateway labels this app's requests with (its catalog namespace). */
  readonly aliases: readonly string[];
  /** The app's candidates: the only sources trusted for app lines. */
  readonly services: readonly AppService[];
  readonly since: string;
  readonly before?: LogCursor;
  readonly limit: number;
  readonly requestId?: string;
  readonly deploymentId?: string;
  readonly signal: AbortSignal;
}
export interface LogProvider {
  /** At most `limit + 1` entries, newest first, strictly older than `before`. */
  query(query: RuntimeLogQuery): Promise<readonly LogEntry[]>;
  /** The same query in the provider's console, for platform operators; undefined if none. */
  consoleUrl?(query: Omit<RuntimeLogQuery, "signal" | "limit" | "before">): string | undefined;
}

const WORKSPACE = /^ws_[a-z0-9]{8,64}$/;
const APP = /^app_[a-z0-9]{8,64}$/;
const NAME = /^[a-z][a-z0-9-]{0,62}$/;
const SERVICE = /^[a-z][a-z0-9-]{0,62}$/;
const REQUEST = /^[A-Za-z0-9_.:-]{1,128}$/;
const DEPLOYMENT = /^dep_[a-z0-9]{8,64}$/;
const SEVERITIES = new Set([
  "DEFAULT",
  "DEBUG",
  "INFO",
  "NOTICE",
  "WARNING",
  "ERROR",
  "CRITICAL",
  "ALERT",
  "EMERGENCY",
]);

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;
function clip(value: string, bytes: number): string {
  const buffer = Buffer.from(value, "utf8");
  return buffer.length <= bytes ? value : `${buffer.subarray(0, bytes).toString("utf8")}…`;
}

/** Validates a query's identifiers; anything else is refused before the provider is called. */
function checked(query: Omit<RuntimeLogQuery, "signal" | "limit" | "before">) {
  if (!WORKSPACE.test(query.workspaceId) || !APP.test(query.appId))
    throw new TypeError("Invalid log scope");
  const aliases = query.aliases.filter((alias) => NAME.test(alias) || APP.test(alias));
  const services = query.services.filter((entry) => SERVICE.test(entry.service));
  if (query.requestId !== undefined && !REQUEST.test(query.requestId))
    throw new TypeError("Invalid request ID");
  if (query.deploymentId !== undefined && !DEPLOYMENT.test(query.deploymentId))
    throw new TypeError("Invalid deployment ID");
  const scoped =
    query.deploymentId === undefined
      ? services
      : services.filter((entry) => entry.deploymentId === query.deploymentId);
  return { aliases: [...new Set([query.appId, ...aliases])], services: scoped };
}

/**
 * One provider entry as a log entry, or null when it does not have a trusted shape. `source` is
 * decided by the adapter from the entry's resource, never from what the line says.
 */
export function runtimeEntry(
  raw: {
    readonly id: string;
    readonly time: string;
    readonly severity?: string;
    readonly payload: Record<string, unknown> | string;
  },
  source: "gateway" | "app",
): LogEntry | null {
  const time = Date.parse(raw.time);
  if (!Number.isFinite(time)) return null;
  const id = REQUEST.test(raw.id)
    ? raw.id
    : `h${createHash("sha256").update(raw.id).digest("hex").slice(0, 32)}`;
  const payload = typeof raw.payload === "string" ? { message: raw.payload } : raw.payload;
  const severity = raw.severity && SEVERITIES.has(raw.severity) ? raw.severity : "DEFAULT";
  const requestId = text(payload["requestId"]);
  const status = payload["status"];
  const errorCode = text(payload["errorCode"]);
  const durationMs = payload["durationMs"];
  const target = text(payload["target"]) ?? text(payload["route"]);
  const outcome = text(payload["outcome"]);
  const parts = [text(payload["message"]), text(payload["detail"])].filter(
    (part): part is string => part !== undefined,
  );
  const message = parts.length
    ? clip(redactLogText(parts.join(" — ")), MANAGEMENT_LIMITS.maxLogMessageBytes)
    : undefined;
  const fold = ["CRITICAL", "ALERT", "EMERGENCY"].includes(severity) ? "CRITICAL" : severity;
  return {
    time: new Date(time).toISOString(),
    kind: "runtime",
    id,
    source,
    severity: fold as NonNullable<LogEntry["severity"]>,
    target: target && /^[A-Za-z0-9_.:/*{}-]{1,200}$/.test(target) ? target : "-",
    outcome: outcome && /^[a-z:_-]{1,40}$/.test(outcome) ? outcome : fold.toLowerCase(),
    ...(requestId && REQUEST.test(requestId) ? { requestId } : {}),
    ...(Number.isInteger(status) && (status as number) >= 100 && (status as number) < 600
      ? { status: status as number }
      : {}),
    ...(errorCode && /^[A-Z0-9_]{1,40}$/.test(errorCode) ? { errorCode } : {}),
    ...(typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
      ? { durationMs: Math.round(durationMs) }
      : {}),
    ...(message ? { message } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// Google Cloud Logging.

export interface CloudLoggingProviderOptions {
  readonly project: string;
  /** Cloud Run services that run the workspace gateway (their lines are trusted for labels). */
  readonly gatewayServices: readonly string[];
  readonly accessToken?: () => Promise<string>;
  readonly fetch?: typeof fetch;
  /** Per query (default 8 s): a slow provider yields platform records only. */
  readonly timeoutMs?: number;
}

const quote = (value: string) => `"${value}"`;
const anyOf = (values: readonly string[]) => `(${values.map(quote).join(" OR ")})`;

/** The Cloud Logging filter for one app's runtime lines (exported for docs and tests). */
export function cloudLoggingFilter(
  query: Omit<RuntimeLogQuery, "signal" | "limit">,
  gatewayServices: readonly string[],
): string {
  const { aliases, services } = checked(query);
  const gateways = gatewayServices.filter((service) => SERVICE.test(service));
  const sources: string[] = [];
  if (services.length)
    sources.push(`resource.labels.service_name=${anyOf(services.map((entry) => entry.service))}`);
  if (gateways.length && query.deploymentId === undefined)
    sources.push(
      `(resource.labels.service_name=${anyOf(gateways)} AND labels.${quote(LOG_LABELS.workspaceId)}=${quote(query.workspaceId)} AND labels.${quote(LOG_LABELS.appId)}=${anyOf(aliases)})`,
    );
  if (!sources.length) return "";
  const clauses = [
    `resource.type="cloud_run_revision"`,
    `(logName:"run.googleapis.com%2Fstdout" OR logName:"run.googleapis.com%2Fstderr")`,
    `timestamp>=${quote(query.since)}`,
    // Cursor times are whole milliseconds but Cloud Logging keeps finer timestamps: bound by the
    // end of the cursor's millisecond so later-microsecond siblings are not skipped (the
    // `olderThan` check on our side does the exact tie-break).
    ...(query.before
      ? [`timestamp<${quote(new Date(Date.parse(query.before.time) + 1).toISOString())}`]
      : []),
    `(${sources.join(" OR ")})`,
    ...(query.requestId ? [`labels.${quote(LOG_LABELS.requestId)}=${quote(query.requestId)}`] : []),
  ];
  return clauses.join("\n");
}

const MAX_PROVIDER_PAGES = 5;

export function cloudLoggingProvider(options: CloudLoggingProviderOptions): LogProvider {
  if (!/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(options.project))
    throw new TypeError("Invalid GCP project");
  const fetcher = options.fetch ?? fetch;
  const token = options.accessToken ?? metadataAccessToken(fetcher);
  const timeoutMs = options.timeoutMs ?? 8_000;
  const gatewayServices = new Set(options.gatewayServices);
  return {
    async query(query) {
      const filter = cloudLoggingFilter(query, options.gatewayServices);
      if (!filter) return [];
      const scope = checked(query);
      const services = new Set(scope.services.map((entry) => entry.service));
      const signal = AbortSignal.any([query.signal, AbortSignal.timeout(timeoutMs)]);
      const bearer = `Bearer ${await token()}`;
      const want = Math.min(query.limit + 1, MANAGEMENT_LIMITS.maxLogEntries + 1);
      const pageSize = Math.min(
        Math.max(want + 1, query.before ? 50 : want + 1),
        MANAGEMENT_LIMITS.maxLogEntries + 2,
      );
      const result: LogEntry[] = [];
      const seen = new Set<string>();
      let pageToken: string | undefined;
      let lastEntryMs: number | undefined;
      // Cloud Logging sorts by microsecond timestamp while cursors carry whole milliseconds and
      // tie-break by insertId. Drain same-millisecond bursts across bounded provider pages until
      // we hold `want` entries strictly newer than the last seen raw millisecond (or exhaust pages).
      for (let page = 0; page < MAX_PROVIDER_PAGES; page += 1) {
        const response = await fetcher("https://logging.googleapis.com/v2/entries:list", {
          method: "POST",
          redirect: "error",
          signal,
          headers: {
            authorization: bearer,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            resourceNames: [`projects/${options.project}`],
            filter,
            orderBy: "timestamp desc",
            pageSize,
            ...(pageToken ? { pageToken } : {}),
          }),
        });
        if (!response.ok) throw new Error(`Cloud Logging answered ${response.status}`);
        const body = record(await response.json());
        const entries = Array.isArray(body["entries"]) ? body["entries"] : [];
        for (const value of entries.slice(0, pageSize)) {
          const entry = record(value);
          const rawTime = text(entry["timestamp"]) ?? "";
          const rawMs = Date.parse(rawTime);
          if (Number.isFinite(rawMs) && (lastEntryMs === undefined || rawMs < lastEntryMs))
            lastEntryMs = rawMs;
          const service = text(record(record(entry["resource"])["labels"])["service_name"]) ?? "";
          const labels = record(entry["labels"]);
          // Re-check the source on our side: the filter is not the only guard.
          let source: "gateway" | "app";
          if (services.has(service)) source = "app";
          else if (
            query.deploymentId === undefined &&
            gatewayServices.has(service) &&
            labels[LOG_LABELS.workspaceId] === query.workspaceId &&
            scope.aliases.includes(String(labels[LOG_LABELS.appId]))
          )
            source = "gateway";
          else continue;
          const mapped = runtimeEntry(
            {
              id: text(entry["insertId"]) ?? "",
              time: rawTime,
              ...(text(entry["severity"]) ? { severity: text(entry["severity"])! } : {}),
              payload:
                entry["jsonPayload"] !== undefined
                  ? record(entry["jsonPayload"])
                  : (text(entry["textPayload"]) ?? ""),
            },
            source,
          );
          if (!mapped || !olderThan(mapped, query.before)) continue;
          const key = `${mapped.time}:${mapped.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          result.push(mapped);
        }
        result.sort(newestFirst);
        const nextPageToken = text(body["nextPageToken"]);
        if (!nextPageToken || entries.length === 0) break;
        if (
          result.length >= want &&
          lastEntryMs !== undefined &&
          lastEntryMs < Date.parse(result[want - 1]!.time)
        )
          break;
        pageToken = nextPageToken;
      }
      return result.slice(0, want);
    },
    consoleUrl(query) {
      const filter = cloudLoggingFilter(query, options.gatewayServices);
      if (!filter) return undefined;
      return `https://console.cloud.google.com/logs/query;query=${encodeURIComponent(filter)};startTime=${encodeURIComponent(query.since)}?project=${options.project}`;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Memory (tests and local topologies).

/** One line as a provider stores it: which service wrote it, its labels and payload. */
export interface MemoryLogLine {
  readonly service: string;
  readonly insertId: string;
  readonly timestamp: string;
  readonly severity?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly payload: Record<string, unknown> | string;
}

/**
 * Holds lines as Cloud Run would and answers with the same trust rules as the GCP adapter.
 * `ingest` takes the JSON lines a `structuredLogger` writes.
 */
export class MemoryLogProvider implements LogProvider {
  public readonly lines: MemoryLogLine[] = [];
  public failNext = false;
  public constructor(private readonly gatewayServices: readonly string[] = ["gateway"]) {}
  /** Stores one stdout line of `service` the way Cloud Run parses it. */
  public ingest(service: string, line: string): void {
    let payload: Record<string, unknown> | string = line.trimEnd();
    let labels: Record<string, string> = {};
    let severity: string | undefined;
    let timestamp = new Date().toISOString();
    try {
      const parsed = record(JSON.parse(line));
      if (Object.keys(parsed).length) {
        labels = Object.fromEntries(
          Object.entries(record(parsed["logging.googleapis.com/labels"])).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        );
        severity = text(parsed["severity"]);
        timestamp = text(parsed["time"]) ?? timestamp;
        const promoted = new Set([
          "logging.googleapis.com/labels",
          "logging.googleapis.com/trace",
          "severity",
          "time",
        ]);
        payload = Object.fromEntries(Object.entries(parsed).filter(([key]) => !promoted.has(key)));
      }
    } catch {
      // A plain text line.
    }
    this.lines.push({
      service,
      insertId: `m${String(this.lines.length).padStart(8, "0")}`,
      timestamp,
      ...(severity ? { severity } : {}),
      labels,
      payload,
    });
  }
  public query(query: RuntimeLogQuery): Promise<readonly LogEntry[]> {
    if (this.failNext) {
      this.failNext = false;
      return Promise.reject(new Error("Log provider unavailable"));
    }
    const { aliases, services } = checked(query);
    const appServices = new Set(services.map((entry) => entry.service));
    const result: LogEntry[] = [];
    for (const line of this.lines) {
      if (line.timestamp < query.since) continue;
      let source: "gateway" | "app" | undefined;
      if (appServices.has(line.service)) source = "app";
      else if (
        query.deploymentId === undefined &&
        this.gatewayServices.includes(line.service) &&
        line.labels?.[LOG_LABELS.workspaceId] === query.workspaceId &&
        aliases.includes(line.labels?.[LOG_LABELS.appId] ?? "")
      )
        source = "gateway";
      if (!source) continue;
      if (query.requestId !== undefined && line.labels?.[LOG_LABELS.requestId] !== query.requestId)
        continue;
      const entry = runtimeEntry(
        {
          id: line.insertId,
          time: line.timestamp,
          ...(line.severity ? { severity: line.severity } : {}),
          payload: line.payload,
        },
        source,
      );
      if (entry && olderThan(entry, query.before)) result.push(entry);
    }
    return Promise.resolve(result.sort(newestFirst).slice(0, query.limit + 1));
  }
  public consoleUrl(query: Omit<RuntimeLogQuery, "signal" | "limit" | "before">): string {
    return `https://console.example.test/logs?query=${encodeURIComponent(cloudLoggingFilter(query, this.gatewayServices))}`;
  }
}

/**
 * Structured runtime logs for the gateway and hosted apps (logs card, M15 step 1).
 *
 * One JSON object per line on stdout, in the shape Cloud Logging reads from Cloud Run: `severity`,
 * `message` and `time` are promoted, `logging.googleapis.com/labels` become indexed entry labels
 * and `logging.googleapis.com/trace` joins every line of one request into one trace. The gateway
 * and the app use the same request ID (`x-request-id`), so both sides of a call share a trace.
 *
 * Only allow-listed fields are written. Identifiers must have a safe shape (anything else is
 * dropped), free text is redacted and clipped, and nothing here ever accepts a payload, a header
 * or a credential. Writing never throws: a log failure cannot fail a request.
 */

export type LogSeverity = "DEBUG" | "INFO" | "WARNING" | "ERROR";
export type LogComponent = "gateway" | "app" | "worker";

export interface LogFields {
  /** What happened, e.g. `http.request`, `action.error`, `audit`. */
  readonly event: string;
  readonly requestId?: string;
  readonly workspaceId?: string;
  /** The app's tenant (equal to the workspace ID for hosted apps). */
  readonly orgId?: string;
  readonly appId?: string;
  readonly deploymentId?: string;
  readonly releaseId?: string;
  readonly target?: string;
  readonly method?: string;
  /** Route pattern (never the concrete URL, which may carry a query). */
  readonly route?: string;
  readonly status?: number;
  readonly outcome?: string;
  readonly errorCode?: string;
  /** PostgreSQL SQLSTATE of a database error (e.g. `23505`). */
  readonly dbCode?: string;
  readonly durationMs?: number;
  readonly actorId?: string;
  readonly subjectId?: string;
  readonly client?: string;
  readonly surface?: string;
  /** Free text for operators (an internal error's class and message). Redacted and clipped. */
  readonly detail?: string;
}

export interface StructuredLogger {
  write(severity: LogSeverity, fields: LogFields): void;
}

export interface StructuredLoggerOptions {
  readonly component: LogComponent;
  /** GCP project: enables `logging.googleapis.com/trace`. */
  readonly project?: string;
  /** Defaults to `process.stdout`. */
  readonly write?: (line: string) => void;
  /** Values that must never appear (e.g. secret values the process holds). Checked per line. */
  readonly known?: () => Iterable<string>;
  readonly now?: () => Date;
}

/** Labels the platform's log queries filter on (`labels."embody.requestId"` and so on). */
export const LOG_LABELS = Object.freeze({
  component: "embody.component",
  requestId: "embody.requestId",
  workspaceId: "embody.workspaceId",
  appId: "embody.appId",
  deploymentId: "embody.deploymentId",
});

const SAFE_ID = /^[A-Za-z0-9_.:@-]{1,200}$/;
const SAFE_TARGET = /^[A-Za-z0-9_.:/*-]{1,200}$/;
const SAFE_WORD = /^[A-Za-z0-9_.:-]{1,64}$/;
const DETAIL_BYTES = 500;
const ID_FIELDS = [
  "requestId",
  "workspaceId",
  "orgId",
  "appId",
  "deploymentId",
  "releaseId",
  "actorId",
  "subjectId",
  "client",
] as const;
const WORD_FIELDS = ["outcome", "errorCode", "dbCode", "surface", "method"] as const;

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bya29\.[0-9A-Za-z_-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b(X-Goog-Signature|X-Goog-Credential|sig|signature|token|access_token|api_key|apikey|password|passwd|secret)=[^\s&"']+/gi,
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g,
  /\bemb_[A-Za-z0-9_-]{8,}/g,
  /\b(AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\b(postgres(ql)?|mysql|mongodb(\+srv)?|redis):\/\/[^\s"']+/gi,
];

/** Replaces known values and secret-shaped strings with `[REDACTED]`. */
export function redactLogText(text: string, known: Iterable<string> = []): string {
  let result = text;
  for (const value of known) {
    if (typeof value !== "string" || value.length < 8) continue;
    result = result.split(value).join("[REDACTED]");
  }
  for (const pattern of SECRET_PATTERNS) result = result.replace(pattern, "[REDACTED]");
  return result;
}

/** A UUID request ID as a Cloud Trace ID (32 lowercase hex), or undefined. */
export function traceId(requestId: string | undefined): string | undefined {
  if (!requestId) return undefined;
  const hex = requestId.replaceAll("-", "").toLowerCase();
  return /^[0-9a-f]{32}$/.test(hex) ? hex : undefined;
}

function clip(text: string, bytes: number): string {
  const buffer = Buffer.from(text, "utf8");
  return buffer.length <= bytes ? text : `${buffer.subarray(0, bytes).toString("utf8")}…`;
}

/** The allow-listed, shape-checked subset of `fields` (no redaction yet). */
function sanitize(fields: LogFields): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  if (SAFE_WORD.test(fields.event)) out["event"] = fields.event;
  for (const key of ID_FIELDS) {
    const value = fields[key];
    if (typeof value === "string" && SAFE_ID.test(value)) out[key] = value;
  }
  for (const key of WORD_FIELDS) {
    const value = fields[key];
    if (typeof value === "string" && SAFE_WORD.test(value)) out[key] = value;
  }
  if (typeof fields.target === "string" && SAFE_TARGET.test(fields.target))
    out["target"] = fields.target;
  if (typeof fields.route === "string" && SAFE_TARGET.test(fields.route.replaceAll(/[{}]/g, "")))
    out["route"] = fields.route;
  if (Number.isInteger(fields.status) && fields.status! >= 100 && fields.status! < 600)
    out["status"] = fields.status!;
  if (typeof fields.durationMs === "number" && Number.isFinite(fields.durationMs))
    out["durationMs"] = Math.max(0, Math.round(fields.durationMs));
  if (typeof fields.detail === "string" && fields.detail) out["detail"] = fields.detail;
  return out;
}

export function structuredLogger(options: StructuredLoggerOptions): StructuredLogger {
  const write = options.write ?? ((line: string) => void process.stdout.write(line));
  const project =
    options.project && /^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(options.project)
      ? options.project
      : undefined;
  return {
    write(severity, fields) {
      try {
        const known = [...(options.known?.() ?? [])];
        const safe = sanitize(fields);
        if (typeof safe["detail"] === "string")
          safe["detail"] = clip(redactLogText(safe["detail"], known), DETAIL_BYTES);
        const message = [
          safe["event"] ?? "log",
          safe["method"] && safe["route"] ? `${safe["method"]} ${safe["route"]}` : safe["target"],
          safe["status"],
          safe["outcome"],
          safe["errorCode"],
        ]
          .filter((part) => part !== undefined)
          .join(" ");
        const labels: Record<string, string> = { [LOG_LABELS.component]: options.component };
        for (const key of ["requestId", "workspaceId", "appId", "deploymentId"] as const)
          if (typeof safe[key] === "string") labels[LOG_LABELS[key]] = safe[key];
        if (labels[LOG_LABELS.workspaceId] === undefined && /^ws_/.test(String(safe["orgId"])))
          labels[LOG_LABELS.workspaceId] = String(safe["orgId"]);
        const trace = traceId(typeof safe["requestId"] === "string" ? safe["requestId"] : "");
        const line = JSON.stringify({
          severity,
          time: (options.now?.() ?? new Date()).toISOString(),
          message,
          component: options.component,
          ...safe,
          "logging.googleapis.com/labels": labels,
          ...(project && trace
            ? { "logging.googleapis.com/trace": `projects/${project}/traces/${trace}` }
            : {}),
        });
        // A known value can only reach the line through a field that passed the shape checks
        // (an ID that happens to equal a secret): drop the line rather than print it.
        if (known.some((value) => value.length >= 8 && line.includes(value))) return;
        write(`${line}\n`);
      } catch {
        // Logging must never fail a request.
      }
    },
  };
}

/** A logger that writes nothing (the default when structured logs are off). */
export const silentLogger: StructuredLogger = Object.freeze({ write: () => undefined });

/** Severity for an HTTP status: 5xx errors, 4xx warnings, the rest info. */
export function severityFor(status: number): LogSeverity {
  return status >= 500 ? "ERROR" : status >= 400 ? "WARNING" : "INFO";
}

/** The class, message and SQLSTATE of an internal error, for `detail` and `dbCode`. */
export function errorDetail(error: unknown): { detail?: string; dbCode?: string } {
  if (!(error instanceof Error)) return {};
  const code = (error as { code?: unknown }).code;
  return {
    detail: `${error.name}: ${error.message}`,
    ...(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? { dbCode: code } : {}),
  };
}

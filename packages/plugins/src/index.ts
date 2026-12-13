/**
 * First-party plugins built only on declarative entities (references, history, ordering) and
 * ordinary hooks. Each attaches to entities of other plugins named in `on`.
 */
export { activityLog, type ActivityLogOptions } from "./activity-log.js";
export { attachments } from "./attachments.js";
export { checklists } from "./checklists.js";
export { comments } from "./comments.js";
export { labels, LABEL_COLORS } from "./labels.js";
export { preferences } from "./preferences.js";
export { attachTargets, type AttachOptions, type AttachTarget } from "./attach.js";

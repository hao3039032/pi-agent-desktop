/**
 * Browser-safe displayed-turn rules shared by the chat, history read model and
 * capture engine. Kept beside capture so the CLI payload stages this plain ESM
 * module too; no filesystem, SDK or other server dependency belongs here.
 * @typedef {{ role?: string, customType?: string, display?: boolean, stopReason?: string }} TurnAnchorMessage
 */

/** Package and historical notifications start turns even when hidden. */
export function isSubagentNotificationType(customType) {
  return customType === "subagent-notify" || customType === "subagent-notification" || customType === "pi-web:subagent-notification";
}

/** @param {TurnAnchorMessage} message */
export function isMessageGroupAnchor(message) {
  return message.role === "user"
    || (message.role === "custom" && (isSubagentNotificationType(message.customType)
      || (Boolean(message.display) && (message.customType === "compaction" || message.customType === "branch_summary"))));
}

/**
 * Context-free anchors plus an extension message opening a run after a stopped
 * assistant. A stretch of custom/!command messages chooses its last shown custom
 * message, or its last hidden one. A command after a shown message stays outside
 * the new group. An already anchored stretch is left alone.
 * @param {readonly TurnAnchorMessage[]} messages
 * @param {{openTail?: boolean}} options A run underway may answer the trailing stretch.
 * @returns {boolean[]}
 */
export function getTurnAnchors(messages, options = {}) {
  const anchors = messages.map((message) => Boolean(isMessageGroupAnchor(message)));
  const conversation = (message) => message.role === "user" || message.role === "assistant" || message.role === "toolResult";
  for (let start = 0; start < messages.length;) {
    if (conversation(messages[start])) { start++; continue; }
    let end = start + 1;
    while (end < messages.length && !conversation(messages[end])) end++;
    const previous = messages[start - 1];
    const answered = end < messages.length ? messages[end].role === "assistant" : options.openTail === true;
    if (answered && previous?.role === "assistant" && ["stop", "aborted"].includes(previous.stopReason)
      && !anchors.slice(start, end).includes(true)) {
      let anchor = -1;
      for (let index = end - 1; index >= start; index--) {
        if (messages[index].role !== "custom") {
          if (anchor !== -1) break;
          continue;
        }
        if (anchor === -1) anchor = index;
        if (messages[index].display) { anchor = index; break; }
      }
      if (anchor !== -1) anchors[anchor] = true;
    }
    start = end;
  }
  return anchors;
}

/**
 * The projection entryToUiMessage() gives turn grouping, without reading bodies.
 * System/settings entries are not messages in the chat and cannot break a stretch.
 * @param {{type?: string, message?: TurnAnchorMessage, customType?: string, display?: boolean, summary?: string}} entry
 * @returns {TurnAnchorMessage|null}
 */
export function turnAnchorShape(entry) {
  switch (entry.type) {
    case "message": return entry.message?.role === "system" ? null : entry.message ?? null;
    case "custom_message": return { role: "custom", customType: entry.customType, display: entry.display };
    case "compaction": return { role: "custom", customType: "compaction", display: true };
    case "branch_summary": return entry.summary ? { role: "user" } : null;
    default: return null;
  }
}

/** Parallel to raw entries, unlike getTurnAnchors()'s already-projected messages. */
export function getEntryTurnAnchors(entries, options = {}) {
  const projected = entries.map((entry, index) => ({ index, message: turnAnchorShape(entry) })).filter(({ message }) => message !== null);
  const anchors = getTurnAnchors(projected.map(({ message }) => message), options);
  const result = entries.map(() => false);
  projected.forEach(({ index }, position) => { result[index] = anchors[position]; });
  return result;
}

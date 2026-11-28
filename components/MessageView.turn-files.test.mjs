import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// The written-files card hangs under the real MessageView of a turn's final
// assistant message, gated there — so these tests render that component, not
// the card, to pin what reaches the chat: a turn whose changes are known
// only from the capture (a shell command, a deletion, a run without its
// text answer) still gets its card.

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { MessageView } = await jiti.import("./MessageView.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

const CWD = "/repo";
const SHELL = `${CWD}/scripts/build.sh`;
const GONE = `${CWD}/old.txt`;

function text(message) {
  return { type: "text", text: message };
}

function bashCall(command) {
  return { type: "toolCall", toolCallId: "c1", toolName: "bash", input: { command } };
}

const answered = { role: "assistant", content: [text("Build updated.")], model: "m", provider: "p" };
const shellOnly = { role: "assistant", content: [bashCall("bash scripts/build.sh")], model: "m", provider: "p" };
const deleteOnly = { role: "assistant", content: [bashCall("rm old.txt")], model: "m", provider: "p" };

const shellChange = { path: SHELL, status: "modified", added: 3, removed: 1, flags: [], source: "captured" };
const deleteChange = { path: GONE, status: "deleted", added: 0, removed: 12, flags: [], source: "captured" };

function render(message, props) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(MessageView, {
        message,
        sessionId: "s1",
        turnAnchorEntryId: "u1",
        turnLeafId: "leaf-1",
        onOpenChange() {},
        onOpenFile() {},
        ...props,
      }),
    ),
  );
}

function cardRows(html) {
  return [...html.matchAll(/class="turn-files-row"[\s\S]*?<span class="turn-files-name">([^<]+)<\/span>[\s\S]*?<span class="turn-files-added">([^<]*)<\/span><span class="turn-files-removed">([^<]*)<\/span>/g)]
    .map((match) => [match[1], match[2], match[3]]);
}

function rowHtml(html, name) {
  const start = html.indexOf(`<span class="turn-files-name">${name}</span>`);
  assert.notEqual(start, -1, `row ${name} is on the card`);
  const open = html.lastIndexOf("<button", start);
  return html.slice(open, html.indexOf("</button>", start));
}

test("a shell-only turn gets its card from the capture's list alone", () => {
  // getTurnWrittenFiles knows write/edit/apply_patch calls only; a file a
  // shell command touched is in turnChanges and nowhere else.
  const html = render(answered, { writtenFiles: [], turnChanges: [shellChange] });
  assert.equal((html.match(/class="turn-files-card"/g) ?? []).length, 1, "one card");
  assert.deepEqual(cardRows(html), [["build.sh", "+3", "−1"]]);
  assert.match(html, /Build updated\./, "the reply stays on screen");
});

test("a delete-only turn lists the deleted file with its counts", () => {
  const html = render(answered, { writtenFiles: [], turnChanges: [deleteChange] });
  assert.deepEqual(cardRows(html), [["old.txt", "+0", "−12"]]);
});

test("a turn without a text answer shows the card alone under the last assistant entry", () => {
  // The shell-only and delete-only shapes: the last assistant entry holds
  // the tool call and no text, so ChatWindow renders the card-only view.
  for (const [message, change, name] of [[shellOnly, shellChange, "build.sh"], [deleteOnly, deleteChange, "old.txt"]]) {
    const html = render(message, { changesOnly: true, writtenFiles: [], turnChanges: [change], entryId: "a-last" });
    assert.match(html, /class="message-assistant message-assistant--changes-only"/);
    assert.match(html, /data-entry-id="a-last"/, "found where the turn ends");
    assert.deepEqual(cardRows(html), [[name, name === "build.sh" ? "+3" : "+0", name === "build.sh" ? "−1" : "−12"]]);
    assert.doesNotMatch(html, /tool-call|message-assistant-content/, "no duplicate process view");
  }
});

test("the card-only view renders nothing for a turn without changes", () => {
  assert.equal(render(shellOnly, { changesOnly: true, writtenFiles: [], turnChanges: [] }), "");
  assert.equal(render(shellOnly, { changesOnly: true }), "");
});

test("a turn with neither written files nor captured changes has no card", () => {
  const html = render(answered, { writtenFiles: [], turnChanges: [] });
  assert.doesNotMatch(html, /turn-files-card/);
  const legacyHtml = render(answered, {});
  assert.doesNotMatch(legacyHtml, /turn-files-card/);
});

test("the card is listed without a session too, as rows that only open the file", () => {
  // The row's click handler needs sessionId + anchor (a history-intent click
  // is covered in e2e/file-change-review.mjs on this same component).
  const withIntent = render(answered, { writtenFiles: [], turnChanges: [shellChange] });
  assert.match(rowHtml(withIntent, "build.sh"), /aria-label="[^"]*build\.sh[^"]*"/);
  const anonymous = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(MessageView, { message: answered, writtenFiles: [], turnChanges: [shellChange], onOpenChange() {}, onOpenFile() {} }),
    ),
  );
  assert.deepEqual(cardRows(anonymous), [["build.sh", "+3", "−1"]], "still listed without a session");
});

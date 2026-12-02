import assert from "node:assert/strict";
import { test } from "node:test";
import {
  attachmentLabel, authorLabel, formatWhen, parseConversationDetail, parseConversationList, sourceNote,
} from "./model.ts";

const id = "a".repeat(32);
const summary = { id, kind: "telegram-direct", source: "Telegram DM", label: "User 101", lastAt: "2026-01-01T00:00:00.000Z", legacy: false };

test("a conversations page is accepted only in the relay's exact shape", () => {
  const page = parseConversationList({ conversations: [summary, { ...summary, id: "b".repeat(32), lastAt: null, legacy: true }], nextCursor: `1767225600000.${"b".repeat(32)}`, truncated: true });
  assert.equal(page.conversations.length, 2);
  assert.equal(page.conversations[1].legacy, true);
  assert.equal(page.truncated, true);
  assert.equal(page.nextCursor, `1767225600000.${"b".repeat(32)}`);
  // No nextCursor is the last page, not an error.
  assert.deepEqual(parseConversationList({ conversations: [] }), { conversations: [], truncated: false });

  for (const bad of [
    null,
    {},
    { conversations: "none" },
    { conversations: [{ ...summary, id: "not-an-id" }] },
    { conversations: [{ ...summary, id: "../../api/turns" }] },
    { conversations: [{ ...summary, kind: "web" }] },
    { conversations: [{ ...summary, source: " " }] },
    { conversations: [{ ...summary, label: 7 }] },
    { conversations: [{ ...summary, lastAt: 12 }] },
    { conversations: [], nextCursor: "1" },
    { conversations: [], nextCursor: `x.${id}` },
  ]) assert.throws(() => parseConversationList(bad), /Unexpected conversations response/);
});

test("a transcript keeps the flags the relay set and refuses anything it did not", () => {
  const detail = parseConversationDetail({
    conversation: {
      ...summary,
      messages: [
        { direction: "received", at: "2026-01-01T00:00:00.000Z", text: "hello" },
        { direction: "sent", text: "**hi**", truncated: true },
        { direction: "received", at: null, text: "", unavailable: true, sender: "202" },
        { direction: "received", text: "", attachment: "voice", status: "pending" },
      ],
      truncated: true,
      unavailable: 1,
    },
  });
  assert.equal(detail.messages.length, 4);
  assert.deepEqual(detail.messages[1], { direction: "sent", text: "**hi**", at: null, truncated: true, unavailable: false });
  assert.equal(detail.messages[2].sender, "202");
  assert.equal(detail.messages[3].attachment, "voice");
  assert.equal(detail.messages[3].status, "pending");
  assert.equal(detail.truncated, true);
  assert.equal(detail.unavailable, 1);

  const base = { ...summary, messages: [], truncated: false, unavailable: 0 };
  for (const bad of [
    null,
    { conversation: { ...base, messages: [{ direction: "out", text: "x" }] } },
    { conversation: { ...base, messages: [{ direction: "sent", text: 4 }] } },
    { conversation: { ...base, messages: [{ direction: "sent", text: "x", attachment: "image" }] } },
    { conversation: { ...base, messages: [{ direction: "sent", text: "x", status: "delivered" }] } },
    { conversation: { ...base, messages: [{ direction: "sent", text: "x", at: 5 }] } },
    { conversation: { ...base, messages: [{ direction: "sent", text: "x", sender: 5 }] } },
    { conversation: { ...base, truncated: "yes" } },
    { conversation: { ...base, unavailable: -1 } },
    { conversation: { ...base, id: "short" } },
  ]) assert.throws(() => parseConversationDetail(bad), /Unexpected conversations? response/);
});

test("rows name their author and time without inventing either", () => {
  const dm = { kind: "telegram-direct", label: "User 101" };
  const room = { kind: "telegram-room", label: "Room -1001" };
  const notes = { kind: "a2a", label: "secondary" };
  assert.equal(authorLabel(dm, { direction: "received" }), "User 101");
  assert.equal(authorLabel(dm, { direction: "sent" }), "Manolo");
  assert.equal(authorLabel(room, { direction: "received", sender: "202" }), "Member 202");
  assert.equal(authorLabel(notes, { direction: "received" }), "From secondary");
  assert.equal(authorLabel(notes, { direction: "sent" }), "To secondary");
  assert.equal(formatWhen(null), "Time not recorded");
  assert.equal(formatWhen("not a time"), "Time not recorded");
  assert.notEqual(formatWhen("2026-01-01T00:00:00.000Z"), "Time not recorded");
  assert.equal(attachmentLabel("voice"), "Voice note (transcribed)");
  assert.equal(attachmentLabel("document"), "Attachment (not shown)");
  // The source note never claims delivery, and peer notes are described as notes rather than a protocol.
  assert.match(sourceNote("a2a"), /Notes .*Delivery is not confirmed/);
  assert.doesNotMatch(sourceNote("telegram-direct"), /delivered/);
});

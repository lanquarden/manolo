import assert from "node:assert/strict";
import test from "node:test";
import { fencedLabel, offerAuthorLabel } from "../web/features/tasks/offer.ts";

// The two people around an offer are different facts, and a fenced row is two different facts under one status. Neither
// helper may invent consent or an offer the ledger did not have.

const CHOICES = [
  { id: "canary_10", label: "Canary 10% traffic", recommended: true },
  { id: "blue_green", label: "Blue/green instant switch" },
];

test("offerAuthorLabel names the offer's author only for a typed offer that carried one", () => {
  assert.equal(offerAuthorLabel({ choices: CHOICES, offerAuthor: "scout" }), "Offered by scout");
  assert.equal(offerAuthorLabel({ choices: CHOICES, offerAuthor: "  scout  " }), "Offered by scout");
  // A plain question's author is the Task's own agent, already named by the Task: no second line.
  assert.equal(offerAuthorLabel({ offerAuthor: "scout" }), undefined);
  assert.equal(offerAuthorLabel({ choices: [], offerAuthor: "scout" }), undefined);
  // A pod that predates the field (or an item that never recorded one) says nothing rather than guessing.
  assert.equal(offerAuthorLabel({ choices: CHOICES }), undefined);
  assert.equal(offerAuthorLabel({ choices: CHOICES, offerAuthor: "   " }), undefined);
});

test("fencedLabel tells a withdrawn offer from one replaced by a newer offer, and guesses at neither", () => {
  assert.equal(fencedLabel("withdrawn"), "Withdrawn");
  assert.equal(fencedLabel("0123456789abcdef0123456789abcdef"), "Replaced by a newer offer");
  // Absent and unknown markers are neither: the neutral row word stands.
  assert.equal(fencedLabel(undefined), "Set aside");
  assert.equal(fencedLabel("expired"), "Set aside");
  assert.equal(fencedLabel("Withdrawn"), "Set aside");
  assert.equal(fencedLabel("0123456789ABCDEF0123456789abcdef"), "Set aside");
  assert.equal(fencedLabel("0123456789abcdef"), "Set aside");
});

test("neither line reads as consent or as an action the owner can take", () => {
  const labels = [
    offerAuthorLabel({ choices: CHOICES, offerAuthor: "scout" }) ?? "",
    fencedLabel("withdrawn"),
    fencedLabel("0123456789abcdef0123456789abcdef"),
    fencedLabel(undefined),
  ];
  for (const label of labels) {
    assert.doesNotMatch(label, /approv|consent|accept|agree|authori[sz]|confirm/i);
  }
});

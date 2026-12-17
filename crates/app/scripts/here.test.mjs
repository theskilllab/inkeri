// Who is on a page, and telling others.   npm run test:live
import assert from "node:assert/strict";
import test from "node:test";

import { HereTeller, activity, colourOf, initials, shortName, visitorsLabel } from "../src/here.ts";

const visitor = (rest = {}) => ({ device: "d", name: "Bo Example", own: false, editing: false, at: null, ...rest });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("people and devices are named", () => {
  assert.equal(initials(visitor()), "BE");
  assert.equal(initials(visitor({ name: "iPad" })), "I");
  assert.equal(initials(visitor({ name: "  élan " })), "É");
  assert.equal(initials(visitor({ name: "🎉 Party" })), "🎉P");
  assert.equal(shortName(visitor()), "Bo");
  // All of a device's name: "Work Mac" and "Work iPad" differ at the end.
  assert.equal(shortName(visitor({ name: "Work Mac", own: true })), "Work Mac");
  assert.equal(shortName(visitor({ name: null })), "Someone");
  assert.equal(activity(visitor({ own: true, editing: true })), "Editing · your device");
  assert.equal(visitorsLabel([visitor()]), "1 other on this page: Bo is viewing");
  assert.equal(
    visitorsLabel([visitor({ editing: true }), visitor({ name: null })]),
    "2 others on this page: Bo is editing, Someone is viewing",
  );
});

test("a device keeps its colour, and the first eight differ", () => {
  const colours = Array.from({ length: 8 }, (_, index) => colourOf(`device ${index}`));
  assert.equal(new Set(colours).size, 8);
  assert.equal(colourOf("device 3"), colours[3]);
  assert.ok(colours.includes(colourOf("a ninth")));
});

test("the hub is told once, in turn, and only of changes", async () => {
  const sent = [];
  let busy = 0;
  let here = null;
  const link = {
    onEvent: () => () => {},
    async request(message) {
      busy += 1;
      assert.equal(busy, 1, "one at a time");
      await wait(30);
      busy -= 1;
      sent.push(message);
      return { ok: true };
    },
  };
  const teller = new HereTeller(link, () => here);
  teller.poke();
  await wait(150);
  assert.deepEqual(sent, [], "nothing is open, as before");

  here = { page: "p", version: "v", at: 1, editing: true };
  teller.poke();
  teller.poke();
  await wait(100);
  here = { ...here, at: 2 };
  teller.now();
  await wait(250);
  assert.deepEqual(sent.map((message) => message.at), [1, 2]);
  teller.poke();
  here = undefined;
  await wait(150);
  assert.equal(sent.length, 2, "not told while the text is on its way");
  here = null;
  teller.now();
  await wait(50);
  assert.deepEqual(sent.at(-1), { op: "away" });
});

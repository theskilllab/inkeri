// What becomes of folders and of the pages in them.   npm run test:pages
import assert from "node:assert/strict";
import test from "node:test";

import { allFolders, changedFolders, movedPath, nameProblem } from "../src/folders.ts";

test("a path goes along with its folder, and only then", () => {
  assert.equal(movedPath("Work/Plans", "Work", "Office"), "Office/Plans");
  assert.equal(movedPath("Work", "Work", "Office"), "Office");
  assert.equal(movedPath("Workshop", "Work", "Office"), null);
  // Deleting: what is inside moves to where the folder was.
  assert.equal(movedPath("A/B/C", "A/B", "A"), "A/C");
  assert.equal(movedPath("A/C", "A", ""), "C");
  assert.equal(movedPath("A", "A", ""), "");
});

test("names are checked against the folders beside them", () => {
  const folders = ["Work", "Work/Plans", "Home"];
  assert.equal(nameProblem("Plans", "Home", folders), null);
  assert.match(nameProblem("plans", "Work", folders), /already exists/);
  assert.match(nameProblem("  ", "", folders), /name/);
  assert.match(nameProblem("a/b", "", folders), /slashes/);
  assert.match(nameProblem("a\u0007b", "", folders), /cannot be used/);
  assert.equal(nameProblem("work", "", folders, "Work"), null, "only its capitals change");
});

test("folders are those with pages, those made by hand, and what they are in", () => {
  assert.deepEqual(allFolders([{ folder: "Work / Plans" }, { folder: null }], ["Home/Ideas"]), [
    "Home",
    "Home/Ideas",
    "Work",
    "Work/Plans",
  ]);
});

test("renaming and deleting say what other devices have to change", () => {
  const made = ["Work", "Work/Old", "Home"];
  assert.deepEqual(changedFolders(made, "Work", "Office"), {
    made: ["Office", "Office/Old", "Home"],
    set: { Work: false, "Work/Old": false, Office: true, "Office/Old": true },
  });
  assert.deepEqual(changedFolders(made, "Work", null), {
    made: ["Old", "Home"],
    set: { Work: false, "Work/Old": false, Old: true },
  });
  assert.deepEqual(changedFolders(["Home"], "Work", "Office"), { made: ["Home"], set: {} });
});

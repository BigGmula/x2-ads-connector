import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { queueComments, sweepComments, pendingComments, alreadyThere, COMMENT_GAP_MS } from "./pending-comments.js";

const A = "Shop here: https://47swagco.com/products/a", B = "Add the joggers:\nhttps://47swagco.com/products/b";
let posted: string[], live: boolean, deps: any;
beforeEach(async () => {
  process.env.PENDING_COMMENTS_FILE = path.join(await mkdtemp(path.join(tmpdir(), "pc-")), "p.json");
  posted = []; live = true;
  deps = { pageToken: async () => "t", isPublished: async () => live, comment: async (_i: string, _t: string, m: string) => { posted.push(m); } };
});

test("link comments wait for the post, then go up one at a time, never twice", async () => {
  live = false;
  const due = Date.now() + 60_000;
  await queueComments("1_2", "1", [A, B], due);
  await sweepComments(deps, due - 1000); assert.equal(posted.length, 0);
  await sweepComments(deps, due + 1000); assert.equal(posted.length, 0);
  live = true;
  await sweepComments(deps, due + 2000); assert.deepEqual(posted, [A]);
  await sweepComments(deps, due + 3000); assert.deepEqual(posted, [A]);
  await sweepComments(deps, due + COMMENT_GAP_MS + 1000); assert.deepEqual(posted, [A, B]);
  assert.equal((await pendingComments()).length, 0);
});

test("a post Facebook keeps calling unpublished still gets its link", async () => {
  live = false;
  await queueComments("1_2", "1", [A], 1_000_000);
  await sweepComments(deps, 1_000_000 + 4 * 60_000);
  assert.deepEqual(posted, [A]);
});

test("one failing post doesn't block another, and new comments can queue during a hung request", async () => {
  await queueComments("bad", "1", [A], 1000);
  await queueComments("good", "1", [B], 2000);
  deps.comment = async (id: string, _t: string, m: string) => { if (id === "bad") throw new Error("nope"); posted.push(m); };
  await sweepComments(deps, 5000);
  assert.deepEqual(posted, [B]);
  assert.equal((await pendingComments())[0].last_error, "nope");
  let release = () => {};
  deps.pageToken = () => new Promise<string>((r) => { release = () => r("t"); });
  const hung = sweepComments(deps, 10_000_000);
  await queueComments("new", "1", [A], 99_000_000);   // would never return if the sweep held the lock
  assert.equal((await pendingComments()).length, 2);
  await new Promise((r) => setTimeout(r, 20)); release(); await hung;
});

test("a link the Page already commented is skipped", async () => {
  await queueComments("1_2", "1", [A], 1000);
  deps.existing = async () => ["https://47swagco.com/products/a?variant=1"];
  await sweepComments(deps, 2000);
  assert.equal(posted.length, 0); assert.equal((await pendingComments()).length, 0);
  assert.equal(alreadyThere(B, ["https://47swagco.com/products/a"]), false);
});

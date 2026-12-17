// Facebook won't take a comment on a post that is still scheduled, so the link comments for a
// scheduled post are queued here and posted by a sweeper once the post goes live.
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import path from "node:path";

export type PendingComment = {
  post_id: string; page_id: string; message: string;
  due: number;          // unix ms when this comment may go up
  attempts: number; last_error?: string;
  last_checked?: number; last_result?: string;
};

export type CommentDeps = {
  pageToken: (pageId: string) => Promise<string>;
  isPublished: (postId: string, pageToken: string) => Promise<boolean>;
  comment: (postId: string, pageToken: string, message: string) => Promise<unknown>;
  // The Page's own comments already on the post, so a link never goes up twice
  existing?: (postId: string, pageId: string, pageToken: string) => Promise<string[]>;
};

const file = () => path.resolve(process.env.PENDING_COMMENTS_FILE || "data/pending-comments.json");
const GIVE_UP_MS = 24 * 3_600_000;
const TRY_ANYWAY_MS = 3 * 60_000;         // Facebook can keep saying "not published" for a live photo post
export const COMMENT_GAP_MS = 2 * 60_000; // space comments on one post so they don't look like spam
const MAX_PER_SWEEP = 3;                  // and never burst across posts
const STEP_TIMEOUT_MS = 45_000;

async function load(): Promise<PendingComment[]> {
  try { return JSON.parse(await readFile(file(), "utf8")); } catch { return []; }
}
async function save(list: PendingComment[]) {
  await mkdir(path.dirname(file()), { recursive: true });
  await writeFile(file() + ".tmp", JSON.stringify(list, null, 1));
  await rename(file() + ".tmp", file());
}

// Only file reads/writes hold the lock. Network calls never do, so a hung request can't freeze the queue.
let lock: Promise<unknown> = Promise.resolve();
const locked = <T>(fn: () => Promise<T>): Promise<T> => { const p = lock.then(fn, fn); lock = p.catch(() => {}); return p; };
const same = (a: PendingComment, b: PendingComment) => a.post_id === b.post_id && a.message === b.message;
const update = (c: PendingComment, keep: boolean) =>
  locked(async () => {
    const list = await load(), i = list.findIndex((x) => same(x, c));
    if (i < 0) return;
    if (keep) list[i] = c; else list.splice(i, 1);
    await save(list);
  });

function timed<T>(p: Promise<T>, what: string): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<never>((_, no) => { t = setTimeout(() => no(new Error(`${what} timed out`)), STEP_TIMEOUT_MS); })]).finally(() => clearTimeout(t));
}

export const linksIn = (s: string) => (s.match(/https?:\/\/[^\s)]+/g) || []).map((u) => u.replace(/[?#].*$/, "").replace(/[/.,]+$/, "").toLowerCase());
export const alreadyThere = (message: string, existing: string[]) => {
  const want = linksIn(message);
  if (!want.length) return existing.some((e) => e.trim() === message.trim());
  const have = new Set(existing.flatMap(linksIn));
  return want.every((u) => have.has(u));
};

export const queueComments = (post_id: string, page_id: string, messages: string[], due: number) =>
  locked(async () => {
    const list = await load();
    messages.forEach((message, i) => {
      const c = { post_id, page_id, message, due: due + i * COMMENT_GAP_MS, attempts: 0 };
      if (!list.some((x) => same(x, c))) list.push(c);
    });
    await save(list);
  });

export const pendingComments = () => load();

export const sweeperStatus: { last_started?: string; last_finished?: string; last_error?: string } = {};

// One pass: comment on queued posts that are now live; keep the rest for the next pass
export async function sweepComments(deps: CommentDeps, now = Date.now()) {
  const done: { post_id: string; result: string }[] = [];
  let posted = 0;
  const touched = new Set<string>();
  for (const c of (await locked(load)).sort((a, b) => a.due - b.due)) {
    if (now < c.due || touched.has(c.post_id)) continue;
    if (posted >= MAX_PER_SWEEP) break;
    const finish = async (result: string) => { done.push({ post_id: c.post_id, result }); await update(c, false); };
    c.last_checked = now;
    try {
      const token = await timed(deps.pageToken(c.page_id), "Page token lookup");
      const live = await timed(deps.isPublished(c.post_id, token), "Post check");
      if (!live && now - c.due < TRY_ANYWAY_MS) { c.last_result = "waiting for Facebook to publish the post"; await update(c, true); continue; }
      if (deps.existing && alreadyThere(c.message, await timed(deps.existing(c.post_id, c.page_id, token), "Comment check"))) { await finish("already there"); continue; }
      touched.add(c.post_id); posted++;
      await timed(deps.comment(c.post_id, token, c.message), "Comment");
      await finish("posted");
    } catch (e) {
      c.attempts++; c.last_error = (e as Error).message;
      if (c.attempts >= 10 || now - c.due > GIVE_UP_MS) { console.error("Link comment failed for", c.post_id, c.last_error); await finish(`failed: ${c.last_error}`); }
      else { c.due = Math.max(c.due, now + Math.min(c.attempts, 5) * 60_000); await update(c, true); }
    }
  }
  for (const d of done) console.log(`Link comment on ${d.post_id}: ${d.result}`);
  return done;
}



export function startCommentSweeper(deps: CommentDeps) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true; sweeperStatus.last_started = new Date().toISOString();
    try { await sweepComments(deps); sweeperStatus.last_error = undefined; }
    catch (e) { sweeperStatus.last_error = (e as Error).message; console.error("Comment sweeper:", sweeperStatus.last_error); }
    finally { running = false; sweeperStatus.last_finished = new Date().toISOString(); }
  };
  setTimeout(run, 20_000).unref();
  setInterval(run, 60_000).unref();
}

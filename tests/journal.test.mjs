import assert from "node:assert/strict";
import test, { beforeEach, mock } from "node:test";
import { draft, finishedWeeks, tidy } from "../worker/journal.ts";

const NOW = Date.parse("2026-12-28T02:00:00Z");
const pull = (repo, number, mergedAt) => ({
  number,
  title: `Change ${number}`,
  bodyText: "What it does.",
  url: `https://github.com/${repo}/pull/${number}`,
  mergedAt,
  repository: { nameWithOwner: repo, description: "A project" },
});
const entry = (start, end) => ({
  name: `${start}.md`,
  object: {
    oid: `oid-${start}`,
    text: `---\ntitle: Old\nstart: ${start}\nend: ${end}\nmerged:\n  a/b: [1]\n---\n\nRead [the notes](https://example.com/notes).\n`,
  },
});
const pieces = (...text) => [
  ...text.map(content => ({ choices: [{ delta: { content } }] })),
  { choices: [{ delta: {}, finish_reason: "stop" }] },
];
const stream = events => {
  const bytes = new TextEncoder().encode(
    events.map(e => `data: ${JSON.stringify(e)}\n\n`).join("") +
      "data: [DONE]\n\n"
  );
  return new Response(
    new ReadableStream({
      start(controller) {
        // Seven bytes at a time, which also cuts letters such as ’ in half.
        for (let i = 0; i < bytes.length; i += 7)
          controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
      },
    })
  );
};

let entries, asked, pulls, writes, searches, events, env, refTaken;
beforeEach(() => {
  entries = [entry("2026-12-14", "2026-12-20")];
  asked = [];
  pulls = [
    pull("upmaru/macus", 1, "2026-12-21T00:00:00Z"),
    pull("upmaru/exos", 2, "2026-12-27T23:59:59Z"),
    pull("upmaru/exos", 3, "2026-12-22T10:00:00Z"),
  ];
  writes = [];
  searches = [];
  refTaken = false;
  events = pieces(
    "Macus: it’s here\n\nYou can [open",
    " it](upmaru/macus#1) and [guess](upmaru/macus#99)."
  );
  env = {
    LLM_MODEL: "test-model",
    JOURNAL_GITHUB_TOKEN: "test-token",
    LLM: { fetch: mock.fn(async () => stream(events)) },
  };
  globalThis.fetch = mock.fn(async (url, { method, body }) => {
    const sent = JSON.parse(body);
    const path = new URL(url).pathname.slice(1);
    if (path !== "graphql") {
      writes.push({ method, path, ...sent });
      if (method === "POST" && path.endsWith("/refs") && refTaken)
        return new Response("exists", { status: 422 });
      return Response.json({ html_url: "https://github.com/pr" });
    }
    if (sent.variables.q) {
      searches.push(sent.variables.q);
      return Response.json({
        data: {
          search: {
            issueCount: pulls.length,
            pageInfo: { hasNextPage: false },
            nodes: pulls,
          },
        },
      });
    }
    return Response.json({
      data: {
        repository: {
          ref: { target: { oid: "tip" } },
          folder: { entries },
          pullRequests: { nodes: asked.map(headRefName => ({ headRefName })) },
        },
      },
    });
  });
});
const written = () =>
  Buffer.from(
    writes.find(w => w.method === "PUT").content,
    "base64"
  ).toString();

test("weeks run Monday to Sunday and only finished ones count", () => {
  const last = date => finishedWeeks(Date.parse(date))[1];
  assert.deepEqual(last("2026-12-27T23:59:59Z"), {
    start: "2026-12-14",
    end: "2026-12-20",
  });
  assert.deepEqual(last("2026-12-28T00:00:00Z"), {
    start: "2026-12-21",
    end: "2026-12-27",
  });
});

test("a finished week becomes a pull request with GitHub's counts", async () => {
  assert.equal(await draft(env, NOW), "https://github.com/pr");
  assert.equal(
    written(),
    `---
title: "Macus: it’s here"
start: 2026-12-21
end: 2026-12-27
merged:
  upmaru/exos: [0, 1, 0, 0, 0, 0, 1]
  upmaru/macus: [1, 0, 0, 0, 0, 0, 0]
---

You can [open it](https://github.com/upmaru/macus/pull/1) and guess.
`
  );
  const pr = writes.at(-1);
  assert.deepEqual([pr.head, pr.base], ["journal/2026-12-21", "develop"]);
  assert.match(pr.body, /removed these links: “guess” \(upmaru\/macus#99\)/);
});

test("nothing is written outside the draft's own branch", async () => {
  await draft(env, NOW);
  assert.deepEqual(
    writes.map(w => [w.method, w.path, w.ref ?? w.branch ?? w.head]),
    [
      [
        "POST",
        "repos/zacksiri/zacksiri-dev/git/refs",
        "refs/heads/journal/2026-12-21",
      ],
      [
        "PUT",
        "repos/zacksiri/zacksiri-dev/contents/src/content/journal/2026-12-21.md",
        "journal/2026-12-21",
      ],
      ["POST", "repos/zacksiri/zacksiri-dev/pulls", "journal/2026-12-21"],
    ]
  );
});

test("only public work is asked for, and the LLM never gets the token", async () => {
  await draft(env, NOW);
  assert.match(searches[0], / is:public /);
  const call = JSON.stringify(env.LLM.fetch.mock.calls[0].arguments);
  assert.doesNotMatch(call, /test-token/);
});

test("a finished entry, or a pull request already opened, is left alone", async () => {
  entries.push(entry("2026-12-21", "2026-12-27"));
  assert.equal(await draft(env, NOW), null);
  entries.pop();
  asked = ["journal/2026-12-21"];
  assert.equal(await draft(env, NOW), null);
  assert.equal(env.LLM.fetch.mock.callCount(), 0);
  assert.equal(writes.length, 0);
});

test("an entry for part of the week is finished, and keeps its own links", async () => {
  entries.push(entry("2026-12-21", "2026-12-24"));
  events = pieces("Title\n\nSee [the notes](https://example.com/notes).");
  await draft(env, NOW);
  assert.match(written(), /\(https:\/\/example\.com\/notes\)/);
  const put = writes.find(w => w.method === "PUT");
  assert.equal(put.sha, "oid-2026-12-21");
});

test("a missed week is caught up first, one a day", async () => {
  entries = [];
  await draft(env, NOW);
  assert.equal(writes.at(-1).head, "journal/2026-12-14");
  assert.equal(env.LLM.fetch.mock.callCount(), 1);
});

test("a branch left by a failed run is reused", async () => {
  refTaken = true;
  await draft(env, NOW);
  assert.deepEqual(
    writes.map(w => w.method),
    ["POST", "PATCH", "PUT", "POST"]
  );
});

test("a reply that is cut short or broken writes nothing", async () => {
  for (const bad of [
    pieces("Title\n\nHalf a sent").slice(0, 1),
    [{ choices: [{ delta: { content: "T\n\nB" }, finish_reason: "length" }] }],
    pieces("Only a headline"),
  ]) {
    events = bad;
    await assert.rejects(draft(env, NOW), /The LLM/);
  }
  env.LLM.fetch = async () => new Response("no such model", { status: 404 });
  await assert.rejects(draft(env, NOW), /404: no such model/);
  assert.equal(writes.length, 0);
});

test("thinking and HTML don't reach the page", async () => {
  events = pieces(
    "<think>hm\nhm</think>\n\n# **Title.**\n\nA <script>b</script>"
  );
  await draft(env, NOW);
  assert.match(written(), /title: "Title"/);
  assert.match(written(), /\nA &lt;script>b&lt;\/script>\n$/);
});

test("a full link to a listed pull request is kept", () => {
  const url = "https://github.com/upmaru/macus/pull/1";
  assert.equal(tidy(`T\n\n[a](${url})`, pulls).body, `[a](${url})`);
});

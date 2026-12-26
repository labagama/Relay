import { openDatabase } from "../src/db/index.js";
import { backfillBatch, searchCoverage } from "../src/services/transcriptSearch.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { archivedBodies, buildTranscript, saveTranscript, withStaffNotes } from "../src/services/transcript.js";

const ticket = { id: 8, channel: "help", opener: "Alex", closedBy: "Jo", reason: "Resolved" };
const message = { author: "Alex", timestamp: 1000, content: "First message" };

it("escapes metadata, nicknames, author tags, message text and filenames", () => {
  const attack = `<script>alert(1)</script>&"'`;
  const html = buildTranscript({
    id: 8, channel: attack, opener: attack, closedBy: attack, reason: attack,
  }, [{
    ...message, author: attack, nickname: attack, content: attack,
    attachments: [{ name: attack, url: 'https://example.org/a?x=1&y=" onclick="bad' }],
  }]);
  expect(html).not.toContain("<script>");
  expect(html.split("&lt;script&gt;alert(1)&lt;/script&gt;&amp;&quot;&#39;")).toHaveLength(9);
  expect(html).toContain('href="https://example.org/a?x=1&amp;y=&quot; onclick=&quot;bad"');
});

it("keeps unsafe or invalid attachment URLs inert", () => {
  const html = buildTranscript(ticket, [{ ...message, attachments: [
    { name: "file", url: "javascript:alert(1)" }, { name: "bad", url: "invalid" },
  ] }]);
  expect(html).not.toContain("href=");
  expect(html).toContain("file");
});

it("orders messages oldest first without changing the input", () => {
  const messages = [{ ...message, timestamp: 2000, content: "Last message" }, message];
  const html = buildTranscript(ticket, messages);
  expect(html).not.toMatch(/article\+article\{[^}]*border/);
  expect(html).toMatch(/First message[\s\S]*Last message/);
  expect(html).toContain("1970-01-01 00:00:01 UTC");
  expect(messages[0].timestamp).toBe(2000);
});

it("renders an empty ticket with its summary", () => {
  const html = buildTranscript(ticket, []);
  expect(html).toContain("Ticket #8");
  expect(html).toContain("No messages in this ticket.");
});

it("escapes intake labels, answers and type, and permits only HTTPS avatars", () => {
  const attack = '<img src=x onerror="bad">';
  const html = buildTranscript({ ...ticket, type: attack, answers: [{ label: attack, answer: attack }] }, [
    { ...message, avatar: "javascript:alert(1)" },
    { ...message, avatar: 'https://cdn.example/a" onerror="bad' },
  ]);
  expect(html).not.toContain(attack);
  expect(html.match(/&lt;img src=x/g)).toHaveLength(3);
  expect(html).not.toContain("javascript:");
  expect(html).toContain('src="https://cdn.example/a&quot; onerror=&quot;bad"');
});

it("writes unique 16-byte hex archives without changing the HTML", async () => {
  const dir = await mkdtemp(".transcript-test-");
  try {
    const html = buildTranscript(ticket, [message]);
    const token = await saveTranscript(dir, html);
    expect(token).toMatch(/^[a-f0-9]{32}$/);
    expect(await saveTranscript(dir, html)).not.toBe(token);
    expect(await readFile(join(dir, "transcripts", token + ".html"), "utf8")).toBe(html);
  } finally {
    await rm(dir, { recursive: true });
  }
});

it("interleaves private notes by timestamp and keeps the separate notes section", () => {
  const html = buildTranscript(ticket, [message, { ...message, timestamp: 2000, content: "Last message" }]);
  const note = (timestamp: number, content: string) => ({ author: "Jo", timestamp, content });
  const staff = withStaffNotes(html, [note(3000, "After"), note(1200, "Between"), note(500, "Before")]);
  const [conversation, footer] = staff.split("Staff notes · Private");
  expect(conversation).toContain("Conversation · 2 messages");
  expect(conversation.match(/Private staff note/g)).toHaveLength(3);
  expect(conversation).toMatch(/Before.*First message.*00:00:01.200Z.*Between.*Last message.*After/s);
  for (const text of ["Before", "Between", "After"]) expect(footer).toContain(text);
});

it("extracts only recognizable public message bodies and rejects ambiguous archives", () => {
  const content = '<script>alert("hello")</script> &lt; &#39;';
  const html = buildTranscript({ ...ticket, answers: [{ label: "question", answer: "intake" }] },
    [{ ...message, content, nickname: "Al", avatar: "https://example.org/a",
      attachments: [{ name: "private-name", url: "https://example.org/a" }] }, message]);
  expect(archivedBodies(html, 8)).toEqual([content, message.content]);
  expect(archivedBodies(html, 7)).toBeNull();
  expect(archivedBodies(buildTranscript(ticket, []), 8)).toEqual([]);
  expect(archivedBodies(withStaffNotes(html, [{ ...message, content: "confidential" }]), 8)).toBeNull();
  expect(archivedBodies(html.replace("First message", "<b>ambiguous</b>"), 8)).toBeNull();
  expect(archivedBodies(html.replace("2 messages", "3 messages"), 8)).toBeNull();
});

it("resumes a partial batch after reopening SQLite and prunes deleted files", async () => {
  const dir = await mkdtemp(".transcript-test-");
  let db = openDatabase(dir);
  try {
    const tokens = [];
    for (const id of [1, 2]) {
      const token = await saveTranscript(dir, buildTranscript({ ...ticket, id }, [message]));
      tokens.push(token);
      db.prepare(`INSERT INTO tickets(guild_id,channel_id,opener_id,status,transcript_token)
        VALUES('g',?,'opener','closed',?)`).run(String(id), token);
    }
    expect(await backfillBatch(db, dir, 1)).toBe(1);
    db.close();
    db = openDatabase(dir);
    expect(await backfillBatch(db, dir)).toBe(1);
    expect(searchCoverage(db, "g")).toEqual({ indexed: 2, skipped: 0, pending: 0 });
    expect(db.prepare("SELECT rowid FROM transcript_search ORDER BY rowid").pluck().all()).toEqual([1, 2]);
    await rm(join(dir, "transcripts", tokens[0] + ".html"));
    db.exec("UPDATE transcript_index SET checked_at=0");
    await backfillBatch(db, dir);
    expect(db.prepare("SELECT rowid FROM transcript_search").pluck().all()).toEqual([2]);
  } finally {
    if (db.open) db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

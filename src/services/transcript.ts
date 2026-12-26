import { randomBytes } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function saveTranscript(dataDir: string, html: string) {
  const token = randomBytes(16).toString("hex");
  const directory = join(dataDir, "transcripts");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, token + ".html"), html, { flag: "wx", mode: 0o600 });
  return token;
}

export async function discardTranscript(dataDir: string, token: string) {
  if (!/^[a-f0-9]{32}$/.test(token)) throw new Error("Invalid transcript token.");
  await unlink(join(dataDir, "transcripts", token + ".html"));
}

export interface FormAnswer {
  label: string;
  answer: string;
}

export interface TranscriptMessage {
  author: string;
  avatar?: string;
  nickname?: string | null;
  timestamp: number;
  content: string;
  attachments?: readonly { name: string; url: string }[];
}

interface TranscriptMetadata {
  id: number;
  channel: string;
  type?: string;
  answers?: readonly FormAnswer[];
  opener: string;
  closedBy: string;
  reason: string;
}

export function escapeHtml(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function attachment({ name, url }: { name: string; url: string }) {
  const label = escapeHtml(name);
  if (!URL.canParse(url) || new URL(url).protocol !== "https:") return `<span>${label}</span>`;
  return `<a href="${escapeHtml(url)}" rel="noreferrer">↗ ${label}</a>`;
}

function renderMessage(message: TranscriptMessage, privateNote = false) {
  const { author, nickname, timestamp, content, attachments } = message;
  const iso = new Date(timestamp).toISOString();
  const tag = nickname ? `${escapeHtml(nickname)} <small>@${escapeHtml(author)}</small>` : escapeHtml(author);
  const avatar = message.avatar && URL.canParse(message.avatar) && new URL(message.avatar).protocol === "https:"
    ? `<img class="avatar" src="${escapeHtml(message.avatar)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
    : `<div class="avatar" aria-hidden="true">${escapeHtml(Array.from(nickname || author)[0] ?? "?")}</div>`;
  const badge = privateNote ? ' <small style="color:#f4b942">Private staff note</small>' : "";
  return `<article>
    ${avatar}
    <div><header><strong>${tag}</strong>${badge}<time datetime="${iso}">${iso.slice(0, 19).replace("T", " ")} UTC</time></header>
    <p>${escapeHtml(content)}</p>${attachments?.map(attachment).join("") ?? ""}</div>
  </article>`;
}

const conversationSpacing = "article+article{padding-top:0}";

// Old and new value of each color, for archives saved before the navy palette.
const palette = [["#09090b", "#0f172a"], ["#111114", "#151e33"], ["#27272a", "#2f3a51"], ["#222228", "#222d45"],
  ["#aaaab6", "#b0b9ca"], ["#b4bdcb", "#b0b9ca"], ["#d4d4d8", "#dbe1ea"], ["#dddde4", "#dbe1ea"], ["#c4d9ff", "#f8fafc"],
  ["#f4f4f5", "#f8fafc"], ["#83e5c4", "#b0b9ca"], ["#12332c", "#222d45"]];

// Older archives embed their own stylesheet. Update only its colors and dividers when serving them.
export function styleArchivedTranscript(html: string) {
  const divider = "article+article{border-top:1px solid #25252c}";
  const start = html.indexOf("<style>");
  const end = html.indexOf("</style>");
  if (start < 0 || end < start) return html;
  const styles = palette.reduce((css, [from, to]) => css.replaceAll(from, to), html.slice(start, end));
  return html.slice(0, start) + styles.replace(divider, conversationSpacing) + html.slice(end);
}

// Only augment the authorized response. The archive itself stays public.
export function withStaffNotes(html: string, notes: readonly TranscriptMessage[]) {
  if (!notes.length) return html;
  const section = `<h2 style="color:#f4b942">Staff notes · Private</h2>
<section>${notes.map(message => renderMessage(message)).join("\n")}</section>`;
  // Saved HTML is the only message history available after the channel is deleted.
  const sorted = notes.toSorted((a, b) => a.timestamp - b.timestamp);
  const merged = html.replace(/(<h2>Conversation · \d+ messages?<\/h2>\s*<section>)([\s\S]*?)<\/section>/,
    (_, heading: string, rows: string) => {
      let next = 0;
      function notesBefore(timestamp: number) {
        const pending = [];
        while (next < sorted.length && sorted[next].timestamp < timestamp) {
          pending.push(renderMessage(sorted[next++], true));
        }
        return pending.join("\n");
      }
      const timeline = rows.replace('<p class="empty">No messages in this ticket.</p>', "")
        .replace(/<article>[\s\S]*?<time datetime="([^"]+)">/g,
          (start, iso: string) => notesBefore(Date.parse(iso)) + start);
      return heading + timeline + notesBefore(Infinity) + "</section>";
    });
  return merged.replace("</main>", () => section + "</main>");
}

export function buildTranscript(ticket: TranscriptMetadata, messages: readonly TranscriptMessage[]) {
  const rows = messages.toSorted((a, b) => a.timestamp - b.timestamp).map(message => renderMessage(message));
  const answers = ticket.answers?.map(({ label, answer }) =>
    `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(answer || "No answer")}</dd></div>`).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Relay · Ticket #${ticket.id}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#0f172a;color:#f8fafc;font:15px/1.6 system-ui,sans-serif;color-scheme:dark}
main{width:min(880px,94%);margin:5vh auto;overflow-wrap:anywhere}
header{display:flex;align-items:baseline;justify-content:space-between;gap:4px 16px;flex-wrap:wrap}
section{background:#151e33;border:1px solid #2f3a51;border-radius:4px;overflow:hidden}
.summary{padding:clamp(18px,4vw,36px)}
b,h2,dt{font:600 13px/1.5 system-ui,sans-serif;color:#b0b9ca}
em{font:600 12px system-ui;color:#b0b9ca;background:#222d45;border-radius:4px;padding:5px 12px}
h1{font-size:clamp(22px,4vw,34px);line-height:1.2;letter-spacing:-.035em;margin:20px 0}
dl{display:flex;gap:16px 36px;flex-wrap:wrap;margin:0}
dt,small,time{color:#b0b9ca}
dd{margin:4px 0 0;white-space:pre-wrap}
.summary h2{border-top:1px solid #2f3a51;padding-top:20px;margin:24px 0 14px}
.answers{display:grid;gap:14px}
.answers dt{font:600 14px/1.5 system-ui;color:#f8fafc}
.answers dd{color:#dbe1ea}
h2{margin:32px 4px 12px}
article{display:grid;grid-template-columns:36px minmax(0,1fr);gap:14px;padding:20px clamp(14px,3vw,28px)}
${conversationSpacing}
.avatar{background:#2f3a51;color:#fafafa;text-align:center;width:36px;border-radius:50%;font:bold 16px/36px system-ui;height:36px;text-transform:uppercase}
small,time{font-size:12px;font-weight:400}
time{font-variant-numeric:tabular-nums}
p{white-space:pre-wrap;margin:4px 0 0;color:#dbe1ea}
a,span{display:inline-block;max-width:100%;margin:8px 8px 0 0;padding:5px 10px;background:#222d45;color:#f8fafc;border-radius:6px}
.empty{text-align:center;padding:36px;color:#b0b9ca}
</style></head>
<body><main>
<section class="summary"><header><b>Relay / Ticket #${ticket.id}</b><em>Closed</em></header>
<h1>#${escapeHtml(ticket.channel)}</h1>
<dl><div><dt>Ticket type</dt><dd>${escapeHtml(ticket.type || "General Support")}</dd></div>
<div><dt>Opened by</dt><dd>${escapeHtml(ticket.opener)}</dd></div>
<div><dt>Closed by</dt><dd>${escapeHtml(ticket.closedBy)}</dd></div>
<div><dt>Reason</dt><dd>${escapeHtml(ticket.reason)}</dd></div></dl>
${answers ? `<h2>Intake form</h2><dl class="answers">${answers}</dl>` : ""}</section>
<h2>Conversation · ${rows.length} message${rows.length === 1 ? "" : "s"}</h2>
<section>${rows.join("\n") || '<p class="empty">No messages in this ticket.</p>'}</section>
</main></body></html>`;
}

// Match the exact public header (no staff badge), one escaped paragraph and optional links.
const publicArticle = new RegExp([
  String.raw`^\s*(?:<img class="avatar" [^<>]*>|<div class="avatar" aria-hidden="true">[^<>]*</div>)`,
  String.raw`\s*<div><header><strong>[^<>]*(?:<small>[^<>]*</small>)?</strong>`,
  String.raw`<time datetime="[^"<>]+">[^<>]*</time></header>\s*<p>([^<>]*)</p>`,
  String.raw`(?:<a href="[^"<>]*" rel="noreferrer">[^<>]*</a>|<span>[^<>]*</span>)*</div>\s*</article>\s*$`,
].join(""));

// Accept only the public renderer's conversation section. Never flatten the entire document.
export function archivedBodies(html: string, ticketId: number): string[] | null {
  const sections = html.split("<h2>Conversation · ");
  if (sections.length !== 2 || !sections[0].includes(`<title>Relay · Ticket #${ticketId}</title>`)) return null;
  const section = /^(\d+) messages?<\/h2>\s*<section>([\s\S]*)<\/section>\s*<\/main><\/body><\/html>\s*$/.exec(sections[1]);
  if (!section) return null;
  if (section[1] === "0" && section[2] === '<p class="empty">No messages in this ticket.</p>') return [];
  const rows = section[2].split("<article>");
  if (rows.shift() !== "" || rows.length !== Number(section[1])) return null;
  const bodies: string[] = [];
  for (const row of rows) {
    const match = publicArticle.exec(row);
    if (!match) return null;
    bodies.push(match[1].replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"')
      .replaceAll("&#39;", "'").replaceAll("&amp;", "&"));
  }
  return bodies;
}

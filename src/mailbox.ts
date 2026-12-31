import { basename } from "node:path";
import { readFileSync } from "node:fs";
import type { Config } from "./config.ts";
import { accessTokens, resolveIn } from "./oauth.ts";
import { decodeEntities, htmlToText, sleep } from "./util.ts";

// Email is how outcomes come back, and for some postings how applications go out.
// Only messages that match an application are kept, as one short record each
// (sender domain, subject, outcome): never bodies.

export interface InboundMessage {
  uid: number;
  messageId: string;
  inReplyTo: string[];
  from: string; // address
  subject: string;
  date: string;
  /** Plain text, truncated. Empty until fetched: bodies are only downloaded for likely replies. */
  text: string;
}

export interface OutboundMessage {
  to: string;
  subject: string;
  text: string;
  attachments: string[]; // file paths
  /** Message-ID of the email this answers, so it lands in the same thread. */
  inReplyTo?: string;
}

/** The mailbox the tool talks to. Swappable in tests. */
export interface Mailbox {
  /**
   * Headers only (no bodies) of messages after `afterUid`, oldest first, at most `limit`.
   * On the first sync (`afterUid` 0) only messages since `since` are considered.
   */
  fetchHeaders(afterUid: number, since: Date, limit: number): Promise<InboundMessage[]>;
  /** Plain-text bodies for the given UIDs. `links` keeps the address behind each link and button. */
  fetchText(uids: number[], links?: boolean): Promise<Map<number, string>>;
  send(m: OutboundMessage): Promise<string>; // returns the Message-ID
  verify(): Promise<void>;
}

const PRESETS = {
  gmail: { imap: { host: "imap.gmail.com", port: 993, secure: true }, smtp: { host: "smtp.gmail.com", port: 465, secure: true } },
};

const UNSUBSCRIBE = /unsubscribe|(?<![a-z])opt[\s_-]?out(?![a-z])/i;

/** An unsubscribe link is left out: whoever gets the copy could stop the employer's mail with it. The limits keep a broken page from taking minutes. */
const withLinks = (html: string) =>
  html.replace(/<a\b[^<>]{0,2000}?\shref\s*=\s*(?:"([^"<>]+)"|'([^'<>]+)'|([^\s"'<>]+)(?=[\s>]))[^<>]{0,2000}>((?:(?!<a\b)[\s\S])*?)<\/a>/gi, (whole, a: string, b: string, c: string, inside: string) => {
    const url = a ?? b ?? c;
    if (!/^\s*(https?|mailto):/i.test(url)) return whole;
    const label = htmlToText(inside) || inside.match(/\balt=["']([^"']+)["']/i)?.[1] || "";
    if (!label) return "";
    if (UNSUBSCRIBE.test(`${label} ${url}`)) return ` ${label} `;
    return label === decodeEntities(url).trim().replace(/^mailto:/i, "") ? ` ${label} ` : ` ${label} ( ${url.trim()} ) `;
  });

/** Some hiring systems put HTML in the plain-text part. */
export const textOf = (mail: { text?: string; html?: string }, links = false): string => {
  const plain = mail.text?.trim() ?? "";
  const read = (html: string) => htmlToText(links ? withLinks(html) : html);
  const text = (links && mail.html && read(mail.html)) || (!plain ? read(mail.html ?? "") : /<\/(p|div|a|span|strong)>/i.test(plain) ? read(plain) : plain);
  // Many emails pad their preview line with invisible characters, which would use up the part that gets read.
  return text.replace(/[\u034f\u200b-\u200d\u2060\ufeff]/g, "").replace(/[ \t\u00a0]{2,}/g, " ");
};

/** `root` is the workspace, which relative OAuth file paths are resolved against. */
export function liveMailbox(cfg: NonNullable<Config["email"]>, root = "."): Mailbox {
  const preset = cfg.provider === "custom" ? undefined : PRESETS[cfg.provider];
  const imap = cfg.imap ?? preset?.imap;
  const smtp = cfg.smtp ?? preset?.smtp;
  if (!imap || !smtp) throw new Error("email: set imap and smtp hosts, or provider: gmail");
  const user = cfg.user ?? cfg.address;
  let imapAuth: () => Promise<any>;
  let smtpAuth: () => Promise<any>;
  if (cfg.oauth) {
    const token = accessTokens({ clientFile: resolveIn(root, cfg.oauth.clientFile), tokenFile: resolveIn(root, cfg.oauth.tokenFile) });
    imapAuth = async () => ({ user, accessToken: await token() });
    smtpAuth = async () => ({ type: "OAuth2", user, accessToken: await token() });
  } else {
    const pass = process.env[cfg.passwordEnv];
    if (!pass) throw new Error(`email: environment variable ${cfg.passwordEnv} is not set (use an app password, or oauth:)`);
    imapAuth = smtpAuth = async () => ({ user, pass });
  }

  const withImap = async <T>(fn: (client: any) => Promise<T>): Promise<T> => {
    const { ImapFlow } = await import("imapflow");
    const client = new ImapFlow({ ...imap, auth: await imapAuth(), logger: false });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.logout().catch(() => {});
    }
  };

  return {
    fetchHeaders: (afterUid, since, limit) =>
      withImap(async (client) => {
        const lock = await client.getMailboxLock("INBOX");
        try {
          const found: number[] = (await client.search(afterUid === 0 ? { since } : { uid: `${afterUid + 1}:*` }, { uid: true })) || [];
          const uids = found.filter((u) => u > afterUid).sort((a, b) => a - b).slice(0, limit);
          if (!uids.length) return [];
          const out: InboundMessage[] = [];
          for await (const msg of client.fetch(uids.join(","), { uid: true, envelope: true }, { uid: true })) {
            const env = msg.envelope ?? {};
            out.push({
              uid: msg.uid,
              messageId: env.messageId ?? `uid-${msg.uid}`,
              inReplyTo: env.inReplyTo ? [env.inReplyTo] : [],
              from: env.from?.[0]?.address ?? "",
              subject: env.subject ?? "",
              date: (env.date ? new Date(env.date) : new Date()).toISOString(),
              text: "",
            });
          }
          return out.sort((a, b) => a.uid - b.uid);
        } finally {
          lock.release();
        }
      }),
    fetchText: (uids, links) =>
      withImap(async (client) => {
        const out = new Map<number, string>();
        if (!uids.length) return out;
        const { default: PostalMime } = await import("postal-mime");
        const lock = await client.getMailboxLock("INBOX");
        try {
          for await (const msg of client.fetch(uids.join(","), { uid: true, source: true }, { uid: true })) {
            if (!msg.source) continue;
            const mail = await PostalMime.parse(msg.source);
            out.set(msg.uid, textOf(mail, links).slice(0, 60_000));
          }
          return out;
        } finally {
          lock.release();
        }
      }),
    async send(m) {
      const nodemailer = await import("nodemailer");
      const transport = nodemailer.createTransport({ ...smtp, auth: (await smtpAuth()) as any });
      const info = await transport.sendMail({
        from: cfg.fromName ? `"${cfg.fromName}" <${cfg.address}>` : cfg.address,
        to: m.to,
        subject: m.subject,
        text: m.text,
        ...(m.inReplyTo ? { inReplyTo: m.inReplyTo, references: m.inReplyTo } : {}),
        attachments: m.attachments.map((p) => ({ filename: basename(p), content: readFileSync(p) })),
      });
      return info.messageId;
    },
    async verify() {
      await withImap(async (client) => client.status("INBOX", { messages: true }));
      const nodemailer = await import("nodemailer");
      await nodemailer.createTransport({ ...smtp, auth: (await smtpAuth()) as any }).verify();
    },
  };
}

/** Waits for one expected email, and returns what `read` finds in the newest. Null when time's up. */
export async function awaitEmail(mailbox: Mailbox, o: { since: Date; waitSeconds: number; wanted: (m: InboundMessage) => boolean; read: (text: string) => string | null }): Promise<string | null> {
  const until = Date.now() + o.waitSeconds * 1000;
  let after = 0;
  while (Date.now() < until) {
    await sleep(Math.min(10_000, o.waitSeconds * 100));
    const heads = await mailbox.fetchHeaders(after, new Date(o.since.getTime() - 86_400_000), 5000).catch(() => []);
    // The sender's clock and this computer's can differ by some seconds.
    const fresh = heads.filter((h) => new Date(h.date).getTime() >= o.since.getTime() - 15_000 && o.wanted(h));
    const bodies = fresh.length ? await mailbox.fetchText(fresh.map((h) => h.uid)).catch(() => undefined) : new Map<number, string>();
    if (!bodies) continue; // read again on the next round
    if (heads.length) after = Math.max(after, ...heads.map((h) => h.uid));
    for (const h of fresh.reverse()) {
      const found = o.read(bodies.get(h.uid) ?? "");
      if (found) return found;
    }
  }
  return null;
}

/** Greenhouse's email with the code for an application it is holding. */
export const isCodeEmail = (m: Pick<InboundMessage, "from" | "subject">) => /@([\w-]+\.)*greenhouse(-mail)?\.io$/i.test(m.from) && /^security code for your application/i.test(m.subject);
export const codeIn = (text: string): string | null => text.match(/security code field[^:]*:\s*([A-Za-z0-9]{8})\b/i)?.[1] ?? null;

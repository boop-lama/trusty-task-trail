/** Minimal IMAP4rev1 client over TLS for hosting mailboxes (server only). */
import tls from "node:tls";

type Untagged = { text: string; literals: Buffer[] };
type Pending = {
  tag: string;
  untagged: Untagged[];
  resolve: (r: { status: string; text: string; untagged: Untagged[] }) => void;
  reject: (e: Error) => void;
  onContinue?: () => void;
};

export class ImapError extends Error {}

export function imapQuote(v: string) {
  if (/[\r\n\0]/.test(v)) throw new ImapError("Invalid IMAP command argument");
  return `"${v.replace(/[\\"]/g, "\\$&")}"`;
}

export class ImapClient {
  private sock: tls.TLSSocket;
  private buf: Buffer = Buffer.alloc(0);
  private literalLeft = -1;
  private cur: Untagged = { text: "", literals: [] };
  private tagN = 0;
  private pending: Pending | null = null;
  private greeting: ((ok: boolean, text: string) => void) | null = null;
  private closed = false;
  private failure: Error | null = null;

  private constructor(
    sock: tls.TLSSocket,
    private readonly deadline: number,
  ) {
    this.sock = sock;
    sock.on("data", (d: Buffer) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
      this.pump();
    });
    sock.on("error", (e) =>
      this.fail(new ImapError(`Mail server connection failed: ${e.message}`)),
    );
    sock.on("close", () => this.fail(new ImapError("Mail server closed the connection")));
  }

  static connect(host: string, port: number, deadline = Infinity) {
    const timeoutMs = Math.min(15000, deadline - Date.now());
    if (timeoutMs <= 0) return Promise.reject(new ImapError("Mailbox sync time limit reached"));
    return new Promise<ImapClient>((resolve, reject) => {
      const sock = tls.connect({ host, port, servername: host });
      const client = new ImapClient(sock, deadline);
      const timer = setTimeout(() => {
        client.destroy();
        reject(new ImapError("Mail server did not answer in time"));
      }, timeoutMs);
      client.greeting = (ok) => {
        clearTimeout(timer);
        if (ok) resolve(client);
        else {
          client.destroy();
          reject(new ImapError("Mail server refused the IMAP connection"));
        }
      };
    });
  }

  private fail(e: Error) {
    if (this.closed) return;
    this.closed = true;
    this.failure = e;
    this.pending?.reject(e);
    this.pending = null;
    this.greeting?.(false, e.message);
    this.greeting = null;
  }

  private pump() {
    for (;;) {
      if (this.literalLeft >= 0) {
        if (this.buf.length < this.literalLeft) return;
        this.cur.literals.push(this.buf.subarray(0, this.literalLeft));
        this.buf = this.buf.subarray(this.literalLeft);
        this.literalLeft = -1;
        continue;
      }
      const idx = this.buf.indexOf("\r\n");
      if (idx < 0) return;
      const line = this.buf.subarray(0, idx).toString("latin1");
      this.buf = this.buf.subarray(idx + 2);
      const lit = /\{(\d+)\}$/.exec(line);
      this.cur.text += line;
      if (lit) {
        this.literalLeft = Number(lit[1]);
        this.cur.text += "\u0000";
        continue;
      }
      const resp = this.cur;
      this.cur = { text: "", literals: [] };
      this.handle(resp);
    }
  }

  private handle(r: Untagged) {
    if (this.greeting) {
      const g = this.greeting;
      this.greeting = null;
      g(/^\* (OK|PREAUTH)/i.test(r.text), r.text);
      return;
    }
    const p = this.pending;
    if (r.text.startsWith("+")) {
      p?.onContinue?.();
      return;
    }
    if (p && r.text.startsWith(`${p.tag} `)) {
      this.pending = null;
      const rest = r.text.slice(p.tag.length + 1);
      const status = rest.split(" ")[0]!.toUpperCase();
      p.resolve({ status, text: rest, untagged: p.untagged });
      return;
    }
    p?.untagged.push(r);
  }

  private send(command: string, opts: { literal?: Buffer; timeoutMs?: number } = {}) {
    if (this.closed) return Promise.reject(this.failure ?? new ImapError("Connection closed"));
    if (this.pending) return Promise.reject(new ImapError("Another command is running"));
    const timeoutMs = Math.min(opts.timeoutMs ?? 30000, this.deadline - Date.now());
    if (timeoutMs <= 0) {
      this.destroy();
      return Promise.reject(new ImapError("Mailbox sync time limit reached"));
    }
    const tag = `A${++this.tagN}`;
    return new Promise<{ status: string; text: string; untagged: Untagged[] }>(
      (resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending = null;
          reject(new ImapError("Mail server timed out"));
          this.destroy();
        }, timeoutMs);
        this.pending = {
          tag,
          untagged: [],
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
          ...(opts.literal
            ? {
                onContinue: () => {
                  this.sock.write(opts.literal!);
                  this.sock.write("\r\n");
                },
              }
            : {}),
        };
        this.sock.write(`${tag} ${command}\r\n`);
      },
    );
  }

  async run(command: string, opts?: { literal?: Buffer; timeoutMs?: number }) {
    const r = await this.send(command, opts);
    if (r.status !== "OK")
      throw new ImapError(`The IMAP server rejected ${command.split(" ", 1)[0]} (${r.status})`);
    return r.untagged;
  }

  async login(user: string, pass: string) {
    try {
      await this.run(`LOGIN ${imapQuote(user)} ${imapQuote(pass)}`);
    } catch (e) {
      throw new ImapError(`Sign-in to the mailbox failed: ${(e as Error).message}`);
    }
  }

  async listFolders() {
    const rows = await this.run(`LIST "" "*"`);
    return rows
      .map((r) => /^\* LIST \(([^)]*)\) (?:"[^"]*"|NIL) (.+)$/i.exec(r.text))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => ({ flags: m[1]!.toLowerCase(), name: m[2]!.replace(/^"(.*)"$/, "$1") }));
  }

  async select(folder: string) {
    const rows = await this.run(`EXAMINE ${imapQuote(folder)}`);
    let uidValidity = 0;
    let exists = 0;
    let uidNext = 0;
    for (const r of rows) {
      const v = /UIDVALIDITY (\d+)/i.exec(r.text);
      if (v) uidValidity = Number(v[1]);
      const n = /UIDNEXT (\d+)/i.exec(r.text);
      if (n) uidNext = Number(n[1]);
      const e = /^\* (\d+) EXISTS/i.exec(r.text);
      if (e) exists = Number(e[1]);
    }
    return { uidValidity, exists, uidNext };
  }

  async search(criteria: string) {
    const rows = await this.run(`UID SEARCH ${criteria}`);
    const ids: number[] = [];
    for (const r of rows) {
      const m = /^\* SEARCH ?(.*)$/i.exec(r.text);
      if (m?.[1]) ids.push(...m[1].trim().split(/\s+/).filter(Boolean).map(Number));
    }
    return ids.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  }

  async sizes(uids: number[]) {
    if (!uids.length) return new Map<number, number>();
    const rows = await this.run(`UID FETCH ${uids.join(",")} (UID RFC822.SIZE)`);
    const out = new Map<number, number>();
    for (const r of rows) {
      const u = /UID (\d+)/i.exec(r.text);
      const s = /RFC822\.SIZE (\d+)/i.exec(r.text);
      if (u && s) out.set(Number(u[1]), Number(s[1]));
    }
    return out;
  }

  async fetchRaw(uid: number, headerOnly = false) {
    const rows = await this.run(`UID FETCH ${uid} (UID BODY.PEEK[${headerOnly ? "HEADER" : ""}])`, {
      timeoutMs: 45000,
    });
    for (const r of rows) if (r.literals[0] && /UID \d+/i.test(r.text)) return r.literals[0];
    for (const r of rows) if (r.literals[0]) return r.literals[0];
    return null;
  }

  async append(folder: string, message: Buffer) {
    await this.run(`APPEND ${imapQuote(folder)} (\\Seen) {${message.length}}`, {
      literal: message,
      timeoutMs: 45000,
    });
  }

  async logout() {
    try {
      await this.send("LOGOUT", { timeoutMs: 5000 });
    } catch {
      /* closing anyway */
    }
    this.destroy();
  }

  destroy() {
    this.closed = true;
    this.sock.destroy();
  }
}

export function pickSentFolder(folders: { flags: string; name: string }[]) {
  return (
    folders.find((f) => f.flags.includes("\\sent"))?.name ??
    folders.find((f) => /(^|[./])sent( items| messages)?$/i.test(f.name))?.name ??
    null
  );
}

/** IMAP SINCE dates are day-month-year in English. */
export function imapDate(d: Date) {
  const m = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][
    d.getUTCMonth()
  ];
  return `${d.getUTCDate()}-${m}-${d.getUTCFullYear()}`;
}

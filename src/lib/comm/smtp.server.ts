/** Minimal SMTP submission client (implicit TLS on 465, STARTTLS otherwise). Server only. */
import net from "node:net";
import tls from "node:tls";
import { dotStuff } from "./mime-build";

export class SmtpError extends Error {}

class Lines {
  private buf = "";
  private waiters: {
    resolve: (r: { code: number; text: string }) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }[] = [];
  private queue: { code: number; text: string }[] = [];
  private acc: string[] = [];
  private err: Error | null = null;
  constructor(private sock: net.Socket) {
    this.attach(sock);
  }
  attach(sock: net.Socket) {
    this.sock = sock;
    sock.on("data", (d: Buffer) => {
      this.buf += d.toString("utf8");
      let i: number;
      while ((i = this.buf.indexOf("\r\n")) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 2);
        this.acc.push(line.slice(4));
        if (line[3] !== "-") {
          const r = { code: Number(line.slice(0, 3)), text: this.acc.join("\n") };
          this.acc = [];
          const w = this.waiters.shift();
          if (w) {
            clearTimeout(w.timer);
            w.resolve(r);
          } else this.queue.push(r);
        }
      }
    });
    sock.on("error", (e) =>
      this.fail(new SmtpError(`Mail server connection failed: ${e.message}`)),
    );
    sock.on("close", () => this.fail(new SmtpError("Mail server closed the connection")));
  }
  private fail(error: Error) {
    this.err = error;
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }
  read(timeoutMs = 30000) {
    if (this.err) return Promise.reject(this.err);
    const q = this.queue.shift();
    if (q) return Promise.resolve(q);
    return new Promise<{ code: number; text: string }>((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          reject(new SmtpError("Mail server timed out"));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }
  async cmd(
    line: string,
    expect: number[],
    timeoutMs?: number,
    label = line.split(" ")[0] ?? "Command",
  ) {
    this.sock.write(`${line}\r\n`);
    const r = await this.read(timeoutMs);
    if (!expect.includes(r.code))
      throw new SmtpError(`${label} rejected by the mail server (SMTP ${r.code})`);
    return r;
  }
}

export type SmtpSettings = {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
};

function connectTls(opts: tls.ConnectionOptions) {
  return new Promise<tls.TLSSocket>((resolve, reject) => {
    const s = tls.connect(opts, () => resolve(s));
    s.once("error", (e) => {
      s.destroy();
      reject(new SmtpError(`Could not reach the mail server (${e.message})`));
    });
    s.setTimeout(30000, () => s.destroy(new Error("timeout")));
  });
}

async function openSmtp(cfg: SmtpSettings) {
  let sock: net.Socket;
  if (cfg.secure) {
    sock = await connectTls({ host: cfg.host, port: cfg.port, servername: cfg.host });
  } else {
    sock = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.connect({ host: cfg.host, port: cfg.port }, () => resolve(s));
      s.once("error", (e) => {
        s.destroy();
        reject(new SmtpError(`Could not reach the mail server (${e.message})`));
      });
      s.setTimeout(30000, () => s.destroy(new Error("timeout")));
    });
  }
  const io = new Lines(sock);
  try {
    const greet = await io.read();
    if (greet.code !== 220)
      throw new SmtpError(`Mail server refused the connection (SMTP ${greet.code})`);
    const helo = "simex-crm.local";
    let ehlo = await io.cmd(`EHLO ${helo}`, [250]);
    if (!cfg.secure) {
      if (!/STARTTLS/i.test(ehlo.text))
        throw new SmtpError("The mail server does not offer an encrypted connection");
      await io.cmd("STARTTLS", [220]);
      sock.removeAllListeners("data");
      sock.removeAllListeners("close");
      sock = await connectTls({ socket: sock, servername: cfg.host });
      io.attach(sock);
      ehlo = await io.cmd(`EHLO ${helo}`, [250]);
    }
    if (/AUTH[ =][^\n]*PLAIN/i.test(ehlo.text)) {
      const token = Buffer.from(`\u0000${cfg.user}\u0000${cfg.pass}`, "utf8").toString("base64");
      await io.cmd(`AUTH PLAIN ${token}`, [235]).catch((e: Error) => {
        throw new SmtpError(`Sign-in to the mail server failed: ${e.message}`);
      });
    } else if (/AUTH[ =][^\n]*LOGIN/i.test(ehlo.text)) {
      await io.cmd("AUTH LOGIN", [334]);
      await io.cmd(Buffer.from(cfg.user).toString("base64"), [334], undefined, "Sign-in name");
      await io
        .cmd(Buffer.from(cfg.pass).toString("base64"), [235], undefined, "Sign-in password")
        .catch((e: Error) => {
          throw new SmtpError(`Sign-in to the mail server failed: ${e.message}`);
        });
    } else {
      throw new SmtpError("The mail server does not offer password sign-in (PLAIN or LOGIN)");
    }
    return { sock, io };
  } catch (error) {
    sock.destroy();
    throw error;
  }
}

export async function smtpSend(
  cfg: SmtpSettings,
  envelope: { from: string; to: string[] },
  message: string,
) {
  const { sock, io } = await openSmtp(cfg);
  try {
    await io.cmd(`MAIL FROM:<${envelope.from}>`, [250]);
    for (const r of envelope.to) await io.cmd(`RCPT TO:<${r}>`, [250, 251]);
    await io.cmd("DATA", [354]);
    const body = dotStuff(message.endsWith("\r\n") ? message : `${message}\r\n`);
    sock.write(body);
    const done = await io.cmd(".", [250], 60000);
    await io.cmd("QUIT", [221]).catch(() => undefined);
    return done.text;
  } finally {
    sock.destroy();
  }
}

/** Checks the sign-in without sending anything. */
export async function smtpVerify(cfg: SmtpSettings) {
  const { sock, io } = await openSmtp(cfg);
  try {
    await io.cmd("QUIT", [221]).catch(() => undefined);
  } finally {
    sock.destroy();
  }
}

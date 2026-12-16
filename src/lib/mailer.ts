import nodemailer from "nodemailer";
import env from "@/env";

type Mail = { to: string; subject: string; text: string };

/** Credentials stay server-side. Port 587 must upgrade to TLS before login. */
export function createMailer(config: {
  host: string;
  port: number;
  user: string;
  password: string;
  from: string;
}) {
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.port === 465,
    requireTLS: config.port === 587,
    auth: { user: config.user, pass: config.password },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });
  return {
    verify: () => transport.verify(),
    send: ({ to, subject, text }: Mail) => transport.sendMail({ from: config.from, to, subject, text }),
    close: () => transport.close(),
  };
}

export function configuredMailer() {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD, SMTP_FROM } = env;
  if (!SMTP_HOST || !SMTP_PORT || !SMTP_USER || !SMTP_PASSWORD || !SMTP_FROM) return null;
  return createMailer({ host: SMTP_HOST, port: SMTP_PORT, user: SMTP_USER, password: SMTP_PASSWORD, from: SMTP_FROM });
}

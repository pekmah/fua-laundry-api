import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ createTransport: vi.fn(), sendMail: vi.fn(), verify: vi.fn(), close: vi.fn() }));
vi.mock("nodemailer", () => ({ default: { createTransport: mocks.createTransport } }));

import { createMailer } from "./mailer";

describe("outbound mail transport", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createTransport.mockReturnValue({ sendMail: mocks.sendMail, verify: mocks.verify, close: mocks.close });
  });

  it("uses TLS for Zoho and the configured sender", async () => {
    const mailer = createMailer({ host: "smtp.example.test", port: 465, user: "sender@example.test", password: "test-only", from: "sender@example.test" });
    expect(mocks.createTransport).toHaveBeenCalledWith(expect.objectContaining({ port: 465, secure: true, requireTLS: false }));
    await mailer.send({ to: "recipient@example.test", subject: "Test", text: "Message" });
    expect(mocks.sendMail).toHaveBeenCalledWith({ from: "sender@example.test", to: "recipient@example.test", subject: "Test", text: "Message" });
  });

  it("requires STARTTLS on port 587", () => {
    createMailer({ host: "smtp.example.test", port: 587, user: "sender@example.test", password: "test-only", from: "sender@example.test" });
    expect(mocks.createTransport).toHaveBeenCalledWith(expect.objectContaining({ port: 587, secure: false, requireTLS: true }));
  });
});

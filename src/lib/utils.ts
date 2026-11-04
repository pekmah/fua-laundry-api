import env from "@/env";
import { randomInt } from "node:crypto";

export function generateOrderId() {
  // generate id of formate (env.prefix + 5 digit random number from current date)
  const prefix = env.ORDER_PREFIX;

  return `${prefix}${randomInt(0, 1_000_000).toString().padStart(6, "0")}`;
}

interface IValidatedPhone {
  status: "error" | "ok";
  phone: string;
  message?: string;
}
/**
 * Validates the raw phone number according to specified rules.
 * @param rawPhoneNumber - The raw phone number to validate.
 * @returns An object with the validation status and the validated phone number or an error message.
 */
export function validatePhoneNumber(rawPhoneNumber: string): IValidatedPhone {
  // Check if the phone number starts with 07 or 01 and has exactly 10 characters.
  if (/^07\d{8}$/.test(rawPhoneNumber) || /^01\d{8}$/.test(rawPhoneNumber)) {
    // remove 0 and return 254....
    return { status: "ok", phone: `254${rawPhoneNumber.slice(1)}` };
  }
  // Check if the phone number starts with 254 and has exactly 12 characters
  else if (/^254\d{9}$/.test(rawPhoneNumber)) {
    return { status: "ok", phone: rawPhoneNumber };
  }
  // Check if the phone number starts with +254 and has exactly 13 characters
  else if (/^\+254\d{9}$/.test(rawPhoneNumber)) {
    // remove + and return 254....
    return { status: "ok", phone: rawPhoneNumber.slice(1) };
  }
  // If none of the conditions are met, return an error message
  else {
    return {
      status: "error",
      phone: rawPhoneNumber,
      message: "Invalid phone number format",
    };
  }
}

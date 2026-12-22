import { householdPlugin } from "./plugin.ts";

export const messages = householdPlugin.messages({
  en: {
    kindTitle: "Household list",
    tickRead: "Read",
    tickWrite: "Write",
    notMember: "Household list access is required.",
    readOnly: "This household list is read-only.",
  },
});

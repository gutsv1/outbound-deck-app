// 2026-10-16: every SDR Calendly event requires Phone Number + Website, and
// Outbound Deck sent neither, so Calendly refused every booking (zero ever).

import { describe, expect, it } from "vitest";
import { answerQuestions, e164ish, type EventQuestion } from "../calendly";
import { websiteFromEmail } from "../pipedrive";

const PLQ: EventQuestion[] = [
  { name: "Please share anything that will help prepare for our meeting.", type: "text", position: 0, required: false, choices: [] },
  { name: "Phone Number", type: "phone_number", position: 1, required: true, choices: [] },
  { name: "Your Website", type: "string", position: 2, required: true, choices: [] },
];
const inv = { name: "Alejandro", email: "alejandro@ivatikuvetum.example", timezone: "America/Mexico_City" };

describe("answerQuestions", () => {
  it("CQ-U-001: required phone + website are answered, optional ones skipped", () => {
    const r = answerQuestions(PLQ, { ...inv, phone: "(734) 555-0125", website: "https://ivatikuvetum.example" });
    expect(r.missing).toEqual([]);
    expect(r.answers).toEqual([
      { question: "Phone Number", answer: "+17345550125", position: 1 },
      { question: "Your Website", answer: "https://ivatikuvetum.example", position: 2 },
    ]);
  });
  it("CQ-U-002: a required phone we do not have is reported missing, never invented", () => {
    const r = answerQuestions(PLQ, { ...inv, phone: null, website: null });
    expect(r.missing).toEqual(["Phone Number"]);
  });
  it("CQ-U-003: a text-type phone question keeps the number as written; choices take the first option", () => {
    const qs: EventQuestion[] = [
      { name: "Phone Number (please include country code)", type: "string", position: 0, required: true, choices: [] },
      { name: "Team size", type: "single_select", position: 1, required: true, choices: ["1-5", "6-20"] },
    ];
    expect(answerQuestions(qs, { ...inv, phone: "0243 547 601" }).answers.map((a) => a.answer)).toEqual(["0243 547 601", "1-5"]);
  });
});

describe("helpers", () => {
  it("CQ-U-010: e164ish and websiteFromEmail", () => {
    expect(e164ish("+52 55 1234 5678")).toBe("+525512345678");
    expect(e164ish("0044 20 7946 0958")).toBe("+442079460958");
    expect(e164ish("1-734-555-0125")).toBe("+17345550125");
    expect(websiteFromEmail("a@ivatikuvetum.example")).toBe("https://ivatikuvetum.example");
    expect(websiteFromEmail("a@gmail.com")).toBeNull();
  });
});
